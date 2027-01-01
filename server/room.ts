import crypto from "node:crypto";
import config from "./config.ts";
import { Server, Socket } from "socket.io";
import { getUser, validateUserToken } from "./utils/firebase.ts";
import { redis, redisCount, redisCountDistinct } from "./utils/redis.ts";
import { getIsSubscriberByUid } from "./utils/stripe.ts";
import { type AssignedVM } from "./vm/base.ts";
import { getStartOfDay } from "./utils/time.ts";
import { postgres, updateObject, upsertObject } from "./utils/postgres.ts";
import {
  fetchYoutubeVideo,
  getYoutubeVideoID,
  isYouTube,
} from "./utils/youtube.ts";
import { type QueryResult } from "pg";
import { Docker } from "./vm/docker.ts";
import { createHlsStream, deleteHlsStream } from "./utils/hlsRelay.ts";
import { getVBrowserProxyPath } from "./utils/vbrowserGateway.ts";

// Stateless pool instance to use for VMs if full management isn't needed
let stateless: Docker | undefined = undefined;
if (!config.VM_MANAGER_CONFIG) {
  stateless = new Docker({
    provider: "Docker",
    isLarge: false,
    region: "US",
    limitSize: 0,
    minSize: 0,
    hostname: config.DOCKER_VM_HOST,
  });
}

// Max number of vBrowsers a single user can have assigned at once
const MAX_VBROWSERS_PER_USER = 2;
const DISCONNECT_CLEANUP_GRACE_MS = 15_000;

const CLIENT_ID_SECRET =
  config.CLIENT_ID_SECRET || crypto.randomBytes(32).toString("hex");

function deriveParticipantId(clientToken: string, roomId: string): string {
  const hash = crypto
    .createHmac("sha256", CLIENT_ID_SECRET)
    .update(`participant:${roomId}:${clientToken}`)
    .digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function deriveClientHash(clientToken: string): string {
  return crypto
    .createHmac("sha256", CLIENT_ID_SECRET)
    .update(`analytics:${clientToken}`)
    .digest("hex")
    .slice(0, 32);
}

interface Participant {
  id: string;
  socket: Socket;
  name?: string;
  picture?: string;
  ts?: number;
  isVideoChat?: boolean;
  isMuted?: boolean;
  isVideoMuted?: boolean;
}

// Extend the interface
declare module "socket.io" {
  interface Socket {
    clientId: string;
    clientHash: string;
    uid: string;
    isSub: boolean;
  }
}

export class Room {
  // Serialized state
  public video: string | null = "";
  public videoTS = 0;
  public subtitle = "";
  public playbackRate = 1;
  public paused = false;
  public loop = false;
  private chat: ChatMessage[] = [];
  private profileCache = new Map<string, { name?: string; picture?: string }>();
  public vBrowser: AssignedVM | undefined = undefined;
  public creator: string | undefined = undefined; // email of the user who created the room (just used for stats)
  public lock: string | undefined = undefined; // uid of the user who locked the room
  public playlist: PlaylistVideo[] = [];

  // Non-serialized state
  public roomId: string;
  private participants = new Map<string, Participant>();
  private disconnectTimers = new Map<string, NodeJS.Timeout>();
  private lastTsMap = Date.now();
  private io: Server;
  private tsInterval: NodeJS.Timeout | undefined = undefined;
  public isChatDisabled: boolean | undefined = undefined;
  public lastUpdateTime: Date = new Date();
  private preventTSUpdate = false;
  private hlsStreamId: string | undefined = undefined;
  // Not really a queue since there's no ordering, we just retry as long as this is set
  // If we want a real queue then we need external processing of the jobs and a way to update the room from outside
  public vBrowserQueue:
    | {
        roomId: string;
        queueTime: Date;
        isLarge: boolean;
        region: string;
        uid: string;
        clientId: string;
        clientHash: string;
      }
    | undefined = undefined;

  public get roster(): User[] {
    return Array.from(this.participants.values(), (p) => ({
      id: p.id,
      isVideoChat: p.isVideoChat,
      isMuted: p.isMuted,
      isVideoMuted: p.isVideoMuted,
    }));
  }

  constructor(
    io: Server,
    roomId: string,
    roomData?: string | null | undefined,
  ) {
    this.roomId = roomId;
    this.io = io;

    if (roomData) {
      this.deserialize(roomData);
    }

    this.tsInterval = setInterval(async () => {
      if (this.video) {
        this.lastTsMap = Date.now();
        io.of(roomId).emit("REC:tsMap", this.getTsMap());
      }
    }, 1000);

    io.of(roomId).use(async (socket, next) => {
      try {
        const clientToken = socket.handshake.auth?.clientToken;
        if (
          typeof clientToken !== "string" ||
          clientToken.length < 16 ||
          clientToken.length > 200
        ) {
          next(new Error("Missing or invalid clientToken"));
          return;
        }
        const participantId = deriveParticipantId(clientToken, this.roomId);
        const clientHash = deriveClientHash(clientToken);

        if (postgres) {
          const result = await postgres.query(
            `SELECT password, owner, "isSubRoom" FROM room where "roomId" = $1`,
            [this.roomId],
          );
          const password = socket.handshake.query?.password;
          // Check if user has the password
          const roomPassword = result.rows[0]?.password;
          if (roomPassword && password !== roomPassword) {
            next(new Error("password"));
            return;
          }
          // Check if room is at capacity
          const isSubRoom = result.rows[0]?.isSubRoom;
          const roomCapacity = isSubRoom
            ? config.ROOM_CAPACITY_SUB
            : config.ROOM_CAPACITY;
          // A client that's already in the room (e.g. reconnecting after a network drop
          // before the old socket timed out) doesn't take an additional slot
          const isReconnect = this.participants.has(participantId);
          if (
            roomCapacity &&
            !isReconnect &&
            this.participants.size >= roomCapacity
          ) {
            next(new Error("This room is full"));
            return;
          }
        }

        socket.clientId = participantId;
        socket.clientHash = clientHash;
        socket.uid = "";
        socket.isSub = false;

        next();
      } catch (e) {
        // e.g. the DB is unavailable, refuse the connection instead of leaving it hanging
        console.warn("socket auth failed for room %s:", this.roomId, e);
        next(new Error("Internal error"));
      }
    });
    io.of(roomId).on("connection", async (socket: Socket) => {
      const participantId = socket.clientId;
      if (!participantId) {
        return;
      }

      // Cancel any pending disconnect cleanup for this participant
      const pendingTimer = this.disconnectTimers.get(participantId);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        this.disconnectTimers.delete(participantId);
      }

      // Register or replace the participant's active socket.
      // Swap socket BEFORE disconnecting the old one so onDisconnect ignores the stale socket
      // and preserves roster / video-chat state without a flicker.
      const existing = this.participants.get(participantId);
      if (existing) {
        const oldSocket = existing.socket;
        existing.socket = socket;
        if (oldSocket.id !== socket.id) {
          oldSocket.disconnect();
        }
      } else {
        const cached = this.profileCache.get(participantId);
        this.participants.set(participantId, {
          id: participantId,
          socket,
          name: cached?.name,
          picture: cached?.picture,
        });
      }

      redisCount("connectStarts");
      redisCountDistinct("connectStartsDistinct", socket.clientHash);

      socket.emit("REC:clientId", participantId);
      socket.emit("REC:host", this.getHostState());
      socket.emit("REC:nameMap", this.getNameMap());
      socket.emit("REC:pictureMap", this.getPictureMap());
      socket.emit("REC:tsMap", this.getTsMap());
      socket.emit("REC:lock", this.lock);
      socket.emit("chatinit", this.chat);
      socket.emit("playlist", this.playlist);
      this.getRoomState(socket);
      io.of(roomId).emit("roster", this.getRosterForApp());

      // Check if this socket matches this.lock UID
      const validateLock = () => {
        return !this.lock || socket.uid === this.lock;
      };

      // Check if this socket matches the room owner UID
      const validateOwner = async () => {
        const result = await postgres?.query(
          'SELECT owner FROM room where "roomId" = $1',
          [this.roomId],
        );
        const owner = result?.rows[0]?.owner;
        return !owner || socket.uid === owner;
      };

      // Handlers run on untrusted input. Contain any throw/rejection so one bad
      // message can't crash the whole process (and every room with it).
      const on = (event: string, handler: (...args: any[]) => unknown) => {
        socket.on(event, async (...args: any[]) => {
          try {
            await handler(...args);
          } catch (e) {
            console.warn("[%s] handler failed:", event, e);
          }
        });
      };

      on("CMD:name", (data: unknown) =>
        this.changeUserName(socket, String(data)),
      );
      on("CMD:picture", (data: unknown) =>
        this.changeUserPicture(socket, String(data)),
      );
      on("CMD:uid", async (raw: unknown) => {
        let data = raw as { uid: string; token: string };
        // Called when the user logs in, sets the socket's auth state
        if (!data || !data.uid || !data.token) {
          return;
        }
        const decoded = await validateUserToken(data.uid, data.token);
        if (decoded?.uid) {
          // This socket is now confirmed to be this UID
          socket.uid = decoded?.uid;
        }
        const isSubscriber = await getIsSubscriberByUid(decoded?.uid);
        if (isSubscriber) {
          socket.isSub = true;
        }
      });
      on("CMD:host", (data: unknown) => {
        validateLock() && this.startHosting(socket, String(data));
      });
      on("CMD:play", () => {
        validateLock() && this.playVideo(socket);
      });
      on("CMD:pause", () => {
        validateLock() && this.pauseVideo(socket);
      });
      on("CMD:seek", (data: unknown) => {
        validateLock() && this.seekVideo(socket, data);
      });
      on("CMD:playbackRate", (data: unknown) => {
        validateLock() && this.setPlaybackRate(socket, data);
      });
      on("CMD:loop", (data: unknown) => {
        validateLock() && this.setLoop(data);
      });
      on("CMD:ts", (data: unknown) => this.setTimestamp(socket, data));
      on("CMD:chat", (data: unknown) =>
        this.sendChatMessage(socket, String(data)),
      );
      on("CMD:chatV2", (data: unknown) => this.sendChatMessage(socket, data));
      on("CMD:addReaction", (data: unknown) => this.addReaction(socket, data));
      on("CMD:removeReaction", (data: unknown) => {
        this.removeReaction(socket, data);
      });
      on("CMD:joinVideo", () => this.joinVideo(socket));
      on("CMD:leaveVideo", () => this.leaveVideo(socket));
      on("CMD:joinScreenShare", (data) => {
        validateLock() && this.joinScreenSharing(socket, data);
      });
      on("CMD:userMute", (data: unknown) => this.setUserMute(socket, data));
      on("CMD:leaveScreenShare", () => this.leaveScreenSharing(socket));
      on("CMD:startVBrowser", (data: unknown) => {
        validateLock() && this.startVBrowser(socket, data);
      });
      on("CMD:stopVBrowser", () => {
        validateLock() && this.stopVBrowser();
      });
      on("CMD:changeController", (data: unknown) => {
        validateLock() && this.changeController(String(data));
      });
      on("CMD:subtitle", (data: unknown) => {
        validateLock() && this.addSubtitles(String(data));
      });
      on("CMD:lock", async (data: unknown) => {
        const hasLock = validateLock();
        const isOwner = await validateOwner();
        (hasLock || isOwner) && this.lockRoom(socket, data);
      });
      on("CMD:askHost", () => {
        socket.emit("REC:host", this.getHostState());
      });
      on("CMD:getRoomState", () => this.getRoomState(socket));
      on("CMD:setRoomState", async (data: unknown) => {
        (await validateOwner()) && this.setRoomState(socket, data);
      });
      on("CMD:setRoomOwner", async (data: unknown) => {
        (await validateOwner()) && this.setRoomOwner(socket, data);
      });
      on("CMD:playlistNext", (data: unknown) => {
        validateLock() && this.playlistNext(data);
      });
      on("CMD:playlistAdd", (data: unknown) => {
        validateLock() && this.playlistAdd(socket, String(data));
      });
      on("CMD:playlistMove", (data: unknown) => {
        validateLock() && this.playlistMove(data);
      });
      on("CMD:playlistDelete", (data: unknown) => {
        validateLock() && this.playlistDelete(data);
      });
      on("CMD:kickUser", async (data: unknown) => {
        (await validateOwner()) && this.kickUser(data);
      });
      on("CMD:deleteChatMessages", async (data: unknown) => {
        (await validateOwner()) && this.deleteChatMessages(data);
      });

      on("signal", (data: unknown) => this.sendSignal(socket, data, "signal"));
      on("signalSS", (data: unknown) =>
        this.sendSignal(socket, data, "signalSS"),
      );

      on("disconnect", () => this.onDisconnect(socket));
    });
  }

  private getReferencedChatIds = (): Set<string> => {
    const ids = new Set<string>();
    for (const msg of this.chat) {
      if (msg.id) {
        ids.add(msg.id);
      }
      if (msg.replyToUserId) {
        ids.add(msg.replyToUserId);
      }
      if (msg.reactions) {
        for (const users of Object.values(msg.reactions)) {
          for (const u of users) {
            ids.add(u);
          }
        }
      }
    }
    return ids;
  };

  private pruneProfileCache = () => {
    const referenced = this.getReferencedChatIds();
    for (const id of this.profileCache.keys()) {
      if (!referenced.has(id) && !this.participants.has(id)) {
        this.profileCache.delete(id);
      }
    }
  };

  private getNameMap = (): StringDict => {
    const map: StringDict = {};
    for (const [id, profile] of this.profileCache.entries()) {
      if (profile.name !== undefined) {
        map[id] = profile.name;
      }
    }
    for (const [id, p] of this.participants.entries()) {
      if (p.name !== undefined) {
        map[id] = p.name;
      }
    }
    return map;
  };

  private getPictureMap = (): StringDict => {
    const map: StringDict = {};
    for (const [id, profile] of this.profileCache.entries()) {
      if (profile.picture !== undefined) {
        map[id] = profile.picture;
      }
    }
    for (const [id, p] of this.participants.entries()) {
      if (p.picture !== undefined) {
        map[id] = p.picture;
      }
    }
    return map;
  };

  private getTsMap = (): NumberDict => {
    const map: NumberDict = {};
    for (const [id, p] of this.participants.entries()) {
      if (p.ts !== undefined) {
        map[id] = p.ts;
      }
    }
    return map;
  };

  public serialize = () => {
    // Only serialize names/pictures for IDs referenced in chat (authors, replies, reactions)
    const chatIDs = this.getReferencedChatIds();
    const abbrNameMap: StringDict = {};
    const abbrPictureMap: StringDict = {};
    for (const id of chatIDs) {
      const p = this.participants.get(id);
      const cached = this.profileCache.get(id);
      const name = p?.name ?? cached?.name;
      const picture = p?.picture ?? cached?.picture;
      if (name !== undefined) {
        abbrNameMap[id] = name;
      }
      if (picture !== undefined) {
        abbrPictureMap[id] = picture;
      }
    }
    return JSON.stringify({
      video: this.video,
      videoTS: this.videoTS,
      subtitle: this.subtitle,
      playbackRate: this.playbackRate,
      paused: this.paused,
      chat: this.chat,
      nameMap: abbrNameMap,
      pictureMap: abbrPictureMap,
      vBrowser: this.vBrowser,
      lock: this.lock,
      creator: this.creator,
      playlist: this.playlist,
      loop: this.loop,
      hlsStreamId: this.hlsStreamId,
    });
  };

  private deserialize = (roomData: string) => {
    const roomObj = JSON.parse(roomData);
    this.video = roomObj.video;
    this.videoTS = roomObj.videoTS;
    if (roomObj.hlsStreamId) {
      this.hlsStreamId = roomObj.hlsStreamId;
    }
    if (roomObj.subtitle) {
      this.subtitle = roomObj.subtitle;
    }
    if (roomObj.paused) {
      this.paused = roomObj.paused;
    }
    if (roomObj.chat) {
      this.chat = roomObj.chat;
    }
    if (roomObj.nameMap) {
      for (const [id, name] of Object.entries(roomObj.nameMap as StringDict)) {
        const entry = this.profileCache.get(id) ?? {};
        entry.name = name;
        this.profileCache.set(id, entry);
      }
    }
    if (roomObj.pictureMap) {
      for (const [id, picture] of Object.entries(
        roomObj.pictureMap as StringDict,
      )) {
        const entry = this.profileCache.get(id) ?? {};
        entry.picture = picture;
        this.profileCache.set(id, entry);
      }
    }
    if (roomObj.vBrowser) {
      this.vBrowser = roomObj.vBrowser;
    }
    if (this.video === "vbrowser://" && !this.vBrowser) {
      // Clear stale queued state left over from a shard restart
      this.video = "";
    }
    if (roomObj.lock) {
      this.lock = roomObj.lock;
    }
    if (roomObj.creator) {
      this.creator = roomObj.creator;
    }
    if (roomObj.playlist) {
      this.playlist = roomObj.playlist;
    }
    if (roomObj.playbackRate) {
      this.playbackRate = roomObj.playbackRate;
    }
    if (roomObj.loop) {
      this.loop = roomObj.loop;
    }
  };

  public saveRoom = async () => {
    if (postgres) {
      try {
        const roomString = this.serialize();
        await postgres.query(
          `UPDATE room SET
          "lastUpdateTime" = $1, data = $2
          WHERE "roomId" = $3`,
          [this.lastUpdateTime ?? new Date(), roomString, this.roomId],
        );
      } catch (e) {
        console.warn(e);
      }
    }
  };

  private cleanupHlsStream = () => {
    if (this.hlsStreamId) {
      deleteHlsStream(this.hlsStreamId);
      this.hlsStreamId = undefined;
    }
  };

  public destroy = () => {
    this.cleanupHlsStream();
    if (this.tsInterval) {
      clearInterval(this.tsInterval);
    }
    for (const timer of this.disconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.disconnectTimers.clear();
    // Unregister the namespace so it doesn't linger (or get duplicated on reload)
    this.io._nsps.delete(this.roomId);
  };

  public getRosterForStats = () => {
    return Array.from(this.participants.values(), (p) => ({
      id: p.id,
      name: p.name || p.id,
      ts: p.ts,
    }));
  };

  protected getSharerId = (): string => {
    let sharerId = "";
    if (this.video?.startsWith("screenshare://")) {
      sharerId = this.video?.slice("screenshare://".length).split("@")[0];
    } else if (this.video?.startsWith("fileshare://")) {
      sharerId = this.video
        ?.slice("fileshare://".length)
        .split("@")[0]
        .split("#")[0];
    }
    return sharerId;
  };

  protected getRosterForApp = (): User[] => {
    const sharerId = this.getSharerId();
    return Array.from(this.participants.values(), (p) => ({
      id: p.id,
      isVideoChat: p.isVideoChat,
      isMuted: p.isMuted,
      isVideoMuted: p.isVideoMuted,
      isScreenShare: p.id === sharerId,
    }));
  };

  private getHostState = (): HostState => {
    return {
      video: this.video ?? "",
      videoTS: this.videoTS,
      subtitle: this.subtitle,
      playbackRate: this.playbackRate,
      paused: this.paused,
      isVBrowserLarge: Boolean(this.vBrowser && this.vBrowser.large),
      controller: this.vBrowser?.controllerClient,
      loop: this.loop,
    };
  };

  public stopVBrowserInternal = async () => {
    const assignTime = this.vBrowser && this.vBrowser.assignTime;
    const id = this.vBrowser?.id;
    const provider = this.vBrowser?.provider;
    const isLarge = this.vBrowser?.large ?? false;
    const region = this.vBrowser?.region ?? "";
    const uid = this.vBrowser?.creatorUID ?? "";
    this.vBrowser = undefined;
    this.cmdHost(null, "");
    // Force a save because this might change in unattended rooms
    this.lastUpdateTime = new Date();
    this.saveRoom();
    if (redis && assignTime) {
      await redis.lpush("vBrowserSessionMS", Date.now() - assignTime);
      await redis.ltrim("vBrowserSessionMS", 0, 19);
    }

    if (id) {
      await this.releaseVM({ id, provider, large: isLarge, region });
    }
  };

  // Give a VM back to the pool (or terminate it if we're running stateless)
  private releaseVM = async (vm: {
    id?: string;
    provider?: string;
    large?: boolean;
    region?: string;
  }) => {
    if (!vm.id) {
      return;
    }
    try {
      if (stateless) {
        await stateless.terminateVM(vm.id);
      } else {
        await fetch(
          "http://localhost:" + config.VMWORKER_PORT + "/releaseVM",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              provider: vm.provider,
              isLarge: vm.large ?? false,
              region: vm.region ?? "",
              id: vm.id,
              roomId: this.roomId,
            }),
          },
        );
      }
    } catch (e) {
      console.warn(e);
    }
  };

  private cmdHost = (socket: Socket | null, data: string) => {
    if (data && data.length > 50000) {
      return;
    }
    if (this.hlsStreamId && !data.includes(this.hlsStreamId)) {
      this.cleanupHlsStream();
    }
    this.video = data;
    this.videoTS = 0;
    this.paused = false;
    this.subtitle = "";
    this.loop = false;
    this.playbackRate = 1;
    for (const p of this.participants.values()) {
      p.ts = undefined;
    }
    this.preventTSUpdate = true;
    setTimeout(() => (this.preventTSUpdate = false), 1000);
    this.io.of(this.roomId).emit("REC:tsMap", {});
    this.io.of(this.roomId).emit("REC:host", this.getHostState());
    if (socket && data) {
      const chatMsg = { id: socket.clientId, cmd: "host", msg: data };
      this.addChatMessage(socket, chatMsg);
    }
    if (data === "") {
      this.playlistNext(null);
    }
    // The room video is changing so remove room from vbrowser queue
    this.vBrowserQueue = undefined;
    // Resend the roster (updates screenshare state etc)
    this.io.of(this.roomId).emit("roster", this.getRosterForApp());
  };

  public addChatMessage = (socket: Socket | null, chatMsg: ChatMessageBase) => {
    if (this.isChatDisabled && !chatMsg.cmd) {
      return;
    }
    const participant = socket?.clientId
      ? this.participants.get(socket.clientId)
      : undefined;
    const chatWithTime: ChatMessage = {
      ...chatMsg,
      timestamp: new Date().toISOString(),
      videoTS: participant?.ts,
    };
    if (socket?.isSub) {
      chatWithTime.isSub = true;
    }
    this.chat.push(chatWithTime);
    if (this.chat.length > 100) {
      this.chat = this.chat.splice(-100);
      this.pruneProfileCache();
    }
    this.io.of(this.roomId).emit("REC:chat", chatWithTime);
  };

  private changeUserName = (socket: Socket, data: string) => {
    if (!data) {
      return;
    }
    if (data && data.length > 50) {
      return;
    }
    const participant = this.participants.get(socket.clientId);
    if (!participant) {
      return;
    }
    participant.name = data;
    this.io
      .of(this.roomId)
      .emit("REC:nameUpdate", { id: socket.clientId, name: data });
  };

  private changeUserPicture = (socket: Socket, data: string) => {
    if (data && data.length > 10000) {
      return;
    }
    const participant = this.participants.get(socket.clientId);
    if (!participant) {
      return;
    }
    participant.picture = data;
    this.io
      .of(this.roomId)
      .emit("REC:pictureUpdate", { id: socket.clientId, picture: data });
  };

  private startHosting = async (socket: Socket, data: string) => {
    if (this.vBrowser) {
      socket.emit(
        "errorMessage",
        `Can't update the video while vbrowser is running`,
      );
      return;
    }
    redisCount("urlStarts");
    if (config.STREAM_PATH && data?.startsWith(config.STREAM_PATH)) {
      redisCount("streamStarts");
    }
    this.cmdHost(socket, data);
  };

  private playlistNext = (raw: unknown) => {
    const data = raw ? String(raw) : null;
    if (data && this.preventTSUpdate) {
      return;
    }
    const dataYtId = data ? getYoutubeVideoID(data) : undefined;
    const videoYtId = this.video ? getYoutubeVideoID(this.video) : undefined;
    // Clients may pass the URL that should be the current one.
    // If we've already advanced the playlist, we can ignore duplicate calls
    if (
      data &&
      this.video &&
      data !== this.video &&
      (!dataYtId || !videoYtId || dataYtId !== videoYtId)
    ) {
      // Validation didn't match
      return;
    }
    const next = this.playlist.shift();
    this.io.of(this.roomId).emit("playlist", this.playlist);
    if (next) {
      this.cmdHost(null, next.url);
    }
  };

  public playlistAdd = async (socket: Socket | null, data: string) => {
    if (typeof data !== "string" || !data || data.length > 20000) {
      return;
    }
    redisCount("playlistAdds");
    const youtubeVideoId = getYoutubeVideoID(data);
    const item = {
      name: data,
      channel: "Video URL",
      duration: 0,
      url: data,
      type: data.startsWith("magnet:") ? "magnet" : "file",
    };
    let video: PlaylistVideo | null = null;
    try {
      if (youtubeVideoId) {
        video = await fetchYoutubeVideo(youtubeVideoId);
      }
    } catch (e) {
      // Failed to fetch YouTube video info but can still add the URL
      console.warn(e);
    }
    if (video) {
      this.playlist.push(video);
    } else {
      this.playlist.push(item);
    }
    this.io.of(this.roomId).emit("playlist", this.playlist);
    const clientId = socket?.clientId;
    if (clientId) {
      const chatMsg = {
        id: clientId,
        cmd: "playlistAdd",
        msg: data,
      };
      this.addChatMessage(socket, chatMsg);
    }
    if (!this.video) {
      this.playlistNext(null);
    }
  };

  private playlistDelete = (index: unknown) => {
    // splice() treats NaN as 0 and negatives as offsets from the end, so be strict
    if (
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= this.playlist.length
    ) {
      return;
    }
    this.playlist.splice(index, 1);
    this.io.of(this.roomId).emit("playlist", this.playlist);
  };

  private playlistMove = (raw: unknown) => {
    const data = raw as { index: number; toIndex: number } | null;
    if (!data) {
      return;
    }
    const { index, toIndex } = data;
    const len = this.playlist.length;
    if (
      !Number.isInteger(index) ||
      !Number.isInteger(toIndex) ||
      index < 0 ||
      index >= len ||
      toIndex < 0 ||
      toIndex >= len
    ) {
      return;
    }
    const [item] = this.playlist.splice(index, 1);
    this.playlist.splice(toIndex, 0, item);
    this.io.of(this.roomId).emit("playlist", this.playlist);
  };

  private playVideo = (socket: Socket) => {
    socket.broadcast.emit("REC:play", this.video);
    const chatMsg = {
      id: socket.clientId,
      cmd: "play",
      msg: this.participants.get(socket.clientId)?.ts?.toString(),
    };
    this.paused = false;
    this.addChatMessage(socket, chatMsg);
  };

  private pauseVideo = (socket: Socket) => {
    socket.broadcast.emit("REC:pause");
    const chatMsg = {
      id: socket.clientId,
      cmd: "pause",
      msg: this.participants.get(socket.clientId)?.ts?.toString(),
    };
    this.paused = true;
    this.addChatMessage(socket, chatMsg);
  };

  private seekVideo = (socket: Socket, data: unknown) => {
    // Only the sharer has accurate timestamps during a screen/file share
    const sharerId = this.getSharerId();
    if (sharerId && socket.clientId !== sharerId) {
      return;
    }
    // Must be a real number: Number(null), Number("") etc. would silently become 0, and
    // NaN/Infinity serialize to null and break clients
    if (typeof data !== "number" || !Number.isFinite(data)) {
      return;
    }
    this.videoTS = data;
    socket.broadcast.emit("REC:seek", data);
    const chatMsg = { id: socket.clientId, cmd: "seek", msg: data?.toString() };
    this.addChatMessage(socket, chatMsg);
  };

  private setPlaybackRate = (socket: Socket, data: unknown) => {
    // Browsers only support rates in roughly this range, anything else is garbage
    if (
      typeof data !== "number" ||
      !Number.isFinite(data) ||
      data < 0.0625 ||
      data > 16
    ) {
      return;
    }
    this.playbackRate = data;
    this.io.of(this.roomId).emit("REC:playbackRate", data);
    const chatMsg = {
      id: socket.clientId,
      cmd: "playbackRate",
      msg: data?.toString(),
    };
    this.addChatMessage(socket, chatMsg);
  };

  private setLoop = (data: unknown) => {
    if (typeof data !== "boolean") {
      return;
    }
    this.loop = data;
    this.io.of(this.roomId).emit("REC:loop", data);
  };

  private setTimestamp = (socket: Socket, data: unknown) => {
    if (typeof data !== "number" || !Number.isFinite(data)) {
      return;
    }
    // Prevent lagging TS updates from the old video from messing up our timestamps
    if (this.preventTSUpdate) {
      return;
    }
    // This is negative for live streams, so allow overwriting
    // Otherwise, only increment this value to prevent a lagging viewer from holding up the room state
    if (data < 0 || data > this.videoTS) {
      this.videoTS = data;
    }
    // Normalize the received TS based on how long since the last tsMap emit
    // Later sends will have higher values so subtract the difference
    // Add 1 as we will emit 1 second from the last one
    const timeSinceTsMap = Date.now() - this.lastTsMap;
    const participant = this.participants.get(socket.clientId);
    if (participant) {
      participant.ts = data - timeSinceTsMap / 1000 + 1;
    }
  };

  private isValidChatMessage = (msg: string | undefined) => {
    return Boolean(msg && msg.length <= 10000);
  };

  private sendChatMessage = (socket: Socket, raw: unknown) => {
    // Support legacy string and V2 object chat payloads.
    const payload = typeof raw === "string" ? { msg: raw } : raw;
    if (!payload || typeof payload !== "object") {
      return;
    }

    // Validate supported fields.
    const data = payload as Record<string, unknown>;
    const msg = typeof data.msg === "string" ? data.msg : undefined;
    const replyToId =
      typeof data.replyToId === "string" ? data.replyToId : undefined;
    const replyToTimestamp =
      typeof data.replyToTimestamp === "string"
        ? data.replyToTimestamp
        : undefined;

    if (!msg || !this.isValidChatMessage(msg)) {
      return;
    }

    // Require both reply fields or neither.
    if (Boolean(replyToId) !== Boolean(replyToTimestamp)) {
      return;
    }

    const baseMsg: ChatMessageBase = { id: socket.clientId, msg };
    const emitChatMessage = (chatMsg: ChatMessageBase) => {
      redisCount("chatMessages");
      this.addChatMessage(socket, chatMsg);
    };

    // No reply metadata -> regular message.
    if (!replyToId || !replyToTimestamp) {
      emitChatMessage(baseMsg);
      return;
    }

    const target = this.chat.find(
      (m) => m.id === replyToId && m.timestamp === replyToTimestamp,
    );
    // Missing target -> fall back to regular message.
    if (!target) {
      emitChatMessage(baseMsg);
      return;
    }

    emitChatMessage({
      ...baseMsg,
      replyToId,
      replyToTimestamp,
      replyToUserId: replyToId,
      replyToMsg: target.msg || "",
    });
  };

  private addReaction = (socket: Socket, raw: unknown) => {
    const data = raw as { value: string; msgId: string; msgTimestamp: string };
    if (!data || !data.value || !data.msgId || !data.msgTimestamp) {
      return;
    }
    // Emojis can be multiple bytes
    if (data.value.length > 8) {
      return;
    }
    const msg = this.chat.find(
      (m) => m.id === data.msgId && m.timestamp === data.msgTimestamp,
    );
    if (!msg) {
      return;
    }
    msg.reactions = msg.reactions || {};
    msg.reactions[data.value] = msg.reactions[data.value] || [];

    if (!msg.reactions[data.value].includes(socket.clientId)) {
      msg.reactions[data.value].push(socket.clientId);
      const reaction: Reaction = { user: socket.clientId, ...data };
      redisCount("addReaction");
      this.io.of(this.roomId).emit("REC:addReaction", reaction);
    }
  };

  private removeReaction = (socket: Socket, raw: unknown) => {
    const data = raw as { value: string; msgId: string; msgTimestamp: string };
    if (!data || !data.value || !data.msgId || !data.msgTimestamp) {
      return;
    }
    // Emojis can be multiple bytes
    if (data.value.length > 8) {
      return;
    }
    const msg = this.chat.find(
      (m) => m.id === data.msgId && m.timestamp === data.msgTimestamp,
    );
    if (!msg || !msg.reactions?.[data.value]) {
      return;
    }
    msg.reactions[data.value] = msg.reactions[data.value].filter(
      (id) => id !== socket.clientId,
    );
    const reaction: Reaction = { user: socket.clientId, ...data };
    this.io.of(this.roomId).emit("REC:removeReaction", reaction);
  };

  private joinVideo = async (socket: Socket) => {
    const match = this.participants.get(socket.clientId);
    if (match) {
      match.isVideoChat = true;
      redisCount("videoChatStarts");
    }
    this.io.of(this.roomId).emit("roster", this.getRosterForApp());
  };

  private leaveVideo = async (socket: Socket) => {
    const match = this.participants.get(socket.clientId);
    if (match) {
      match.isVideoChat = false;
      match.isMuted = false;
      match.isVideoMuted = false;
    }
    this.io.of(this.roomId).emit("roster", this.getRosterForApp());
  };

  private setUserMute = (socket: Socket, raw: unknown) => {
    const data = raw as { isMuted?: boolean; isVideoMuted?: boolean };
    if (!data) {
      return;
    }
    const match = this.participants.get(socket.clientId);
    if (match) {
      if (typeof data.isMuted === "boolean") {
        match.isMuted = data.isMuted;
      }
      if (typeof data.isVideoMuted === "boolean") {
        match.isVideoMuted = data.isVideoMuted;
      }
    }
    this.io.of(this.roomId).emit("roster", this.getRosterForApp());
  };

  private joinScreenSharing = (socket: Socket, raw: unknown) => {
    const data = raw as { file: boolean; relay?: boolean; direct?: boolean };
    if (!data) {
      return;
    }
    const sharer = this.getRosterForApp().find((user) => user.isScreenShare);
    if (sharer) {
      // Someone's already sharing
      socket.emit(
        "errorMessage",
        "There is already an active share in this room",
      );
      return;
    }
    if (data?.direct && config.FIREBASE_ADMIN_SDK_CONFIG && !socket.isSub) {
      socket.emit(
        "errorMessage",
        "WatchParty Plus is required to use direct file sharing.",
      );
      return;
    }
    let relaySuffix = "";
    if (data?.relay) {
      if (config.FIREBASE_ADMIN_SDK_CONFIG && !socket.isSub) {
        socket.emit(
          "errorMessage",
          "WatchParty Plus is required to use the relay.",
        );
        return;
      }
      this.cleanupHlsStream();
      const { streamId, publishToken } = createHlsStream();
      this.hlsStreamId = streamId;
      const shardQuery = config.SHARD
        ? `?shard=${encodeURIComponent(String(config.SHARD))}`
        : "";
      relaySuffix = `@/hls/${streamId}/master.m3u8${shardQuery}`;
      socket.emit("REC:hlsPublishToken", { streamId, publishToken });
      redisCount("hlsRelayStarts");
    }
    if (data && data.file) {
      const directSuffix = data.direct && !data.relay ? "#direct" : "";
      this.cmdHost(
        socket,
        "fileshare://" + socket.clientId + relaySuffix + directSuffix,
      );
      redisCount("fileShareStarts");
      if (data.direct) {
        redisCount("directFileShareStarts");
      }
    } else {
      this.cmdHost(socket, "screenshare://" + socket.clientId + relaySuffix);
      redisCount("screenShareStarts");
    }
    this.io.of(this.roomId).emit("roster", this.getRosterForApp());
  };

  private leaveScreenSharing = (socket: Socket) => {
    const sharer = this.getRosterForApp().find((user) => user.isScreenShare);
    if (!sharer || sharer?.id !== socket.clientId) {
      socket.emit("errorMessage", "Not the active sharer");
      return;
    }
    this.cmdHost(socket, "");
    this.io.of(this.roomId).emit("roster", this.getRosterForApp());
  };

  private startVBrowser = async (socket: Socket, raw: unknown) => {
    const data = raw as {
      options?: { size: string; region: string; provider: string };
    };
    if (!data) {
      socket.emit("errorMessage", "Invalid vBrowser input");
      return;
    }
    const { clientId, clientHash, uid, isSub } = socket;
    // Only one VM per room: a second start would leak whichever VM is assigned first
    if (this.vBrowser || this.vBrowserQueue) {
      socket.emit(
        "errorMessage",
        "A vBrowser is already running or starting in this room.",
      );
      return;
    }
    // these checks are skipped if firebase not provided
    if (config.FIREBASE_ADMIN_SDK_CONFIG) {
      // VMs are assigned per user, anonymous users can't get one
      if (!uid) {
        socket.emit(
          "errorMessage",
          "You must be logged in to start a vBrowser.",
        );
        return;
      }
      let user: Awaited<ReturnType<typeof getUser>> = null;
      try {
        user = await getUser(uid);
      } catch (e) {
        console.warn(e);
        socket.emit("errorMessage", "Could not verify your account.");
        return;
      }
      // Validate verified email if not a third-party auth provider
      if (
        user?.providerData?.[0]?.providerId === "password" &&
        !user?.emailVerified
      ) {
        socket.emit(
          "errorMessage",
          "A verified email is required to start a VBrowser.",
        );
        return;
      }

      // Log the vbrowser creation by uid and clientHash
      if (redis) {
        const expireTime = getStartOfDay() / 1000 + 86400;
        if (clientHash) {
          const clientCount = await redis.zincrby(
            "vBrowserClientIDs",
            1,
            clientHash,
          );
          redis.expireat("vBrowserClientIDs", expireTime);
          const clientMinutes = await redis.zincrby(
            "vBrowserClientIDMinutes",
            1,
            clientHash,
          );
          redis.expireat("vBrowserClientIDMinutes", expireTime);
        }
        if (uid) {
          const uidCount = await redis.zincrby("vBrowserUIDs", 1, uid);
          redis.expireat("vBrowserUIDs", expireTime);
          const uidMinutes = await redis.zincrby("vBrowserUIDMinutes", 1, uid);
          redis.expireat("vBrowserUIDMinutes", expireTime);
          // TODO limit users based on client or uid usage
        }
      }
      // check if the user already has a VM already in postgres
      if (postgres) {
        const { rows } = await postgres.query(
          "SELECT count(1) from vbrowser WHERE uid = $1",
          [uid],
        );
        if (Number(rows[0].count) >= MAX_VBROWSERS_PER_USER) {
          socket.emit(
            "errorMessage",
            "There is already an active vBrowser for this user.",
          );
          return;
        }
      }
    }
    let isLarge = false;
    let region = "";
    // Check if user is subscriber or firebase not configured, if so allow sub options
    if (isSub || !config.FIREBASE_ADMIN_SDK_CONFIG) {
      isLarge = data.options?.size === "large";
      if (data.options?.region) {
        region = data.options?.region;
      }
    }

    // Re-check: another start (or a host change) may have gotten in while we awaited above
    if (this.vBrowser || this.vBrowserQueue) {
      socket.emit(
        "errorMessage",
        "A vBrowser is already running or starting in this room.",
      );
      return;
    }
    redisCount("vBrowserStarts");
    this.cmdHost(socket, "vbrowser://");
    // Put the room in the vbrowser queue
    const queue = {
      roomId: this.roomId,
      queueTime: new Date(),
      isLarge,
      region,
      uid,
      clientId,
      clientHash,
    };
    this.vBrowserQueue = queue;
    const VBROWSER_QUEUE_TIMEOUT_MS = 5 * 60 * 1000;
    let lastQueuePos = -1;
    let lastQueueLen = -1;
    try {
      // Keep going only while this request is still the active one. Stopping the vBrowser,
      // changing the video or starting another one replaces/clears the queue entry.
      while (this.vBrowserQueue === queue) {
        const { queueTime, isLarge, region, uid, roomId, clientId, clientHash } =
          queue;
        if (this.participants.size === 0) {
          // Room became empty while waiting in queue
          break;
        }
        if (Date.now() - Number(queueTime) > VBROWSER_QUEUE_TIMEOUT_MS) {
          this.io
            .of(this.roomId)
            .emit(
              "errorMessage",
              "Timed out waiting for a virtual browser. Please try again.",
            );
          break;
        }
        let assignment: AssignedVM | undefined = undefined;
        let queuePosition = 0;
        let queueLength = 0;
        try {
          if (stateless) {
            const pass = crypto.randomUUID();
            const id = await stateless.startVM(pass);
            assignment = {
              ...(await stateless.getVM(id)),
              pass,
              assignTime: Date.now(),
            };
          } else {
            const resp = await fetch(
              "http://localhost:" + config.VMWORKER_PORT + "/assignVM",
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  isLarge,
                  region,
                  uid,
                  roomId,
                }),
              },
            );
            if (resp.ok) {
              const payload = await resp.json();
              if (payload && typeof payload === "object" && "vm" in payload) {
                assignment = payload.vm ?? undefined;
                queuePosition = Number(payload.position) || 0;
                queueLength = Number(payload.queueLength) || 0;
              } else {
                assignment = payload ?? undefined;
              }
            }
          }
        } catch (e) {
          console.warn(e);
        }
        if (this.vBrowserQueue !== queue) {
          // The request was cancelled while we were waiting for the VM, don't leak it
          if (assignment) {
            await this.releaseVM(assignment);
          }
          return;
        }
        if (assignment) {
          this.vBrowser = assignment;
          this.vBrowser.controllerClient = clientId;
          this.vBrowser.creatorUID = uid;
          this.vBrowser.creatorClientID = clientHash;
          const assignEnd = Date.now();
          const assignElapsed = assignEnd - Number(queueTime);
          try {
            await redis?.lpush("vBrowserStartMS", assignElapsed);
            await redis?.ltrim("vBrowserStartMS", 0, 19);
          } catch (e) {
            // Metrics only, must not prevent the room from getting its VM
            console.warn(e);
          }
          console.log(
            "[ASSIGN] %s to %s in %s",
            assignment.provider + ":" + assignment.id,
            roomId,
            assignElapsed + "ms",
          );
          // Also clears the queue, which ends the loop
          this.cmdHost(
            null,
            "vbrowser://" +
              this.vBrowser.pass +
              "@" +
              getVBrowserProxyPath(this.roomId),
          );
          break;
        }
        if (
          queuePosition > 0 &&
          (queuePosition !== lastQueuePos || queueLength !== lastQueueLen)
        ) {
          lastQueuePos = queuePosition;
          lastQueueLen = queueLength;
          this.io.of(this.roomId).emit("REC:vBrowserQueue", {
            position: queuePosition,
            queueLength,
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    } finally {
      // Never leave a stale queue entry behind, it would block future starts
      if (this.vBrowserQueue === queue) {
        this.vBrowserQueue = undefined;
      }
      this.io.of(this.roomId).emit("REC:vBrowserQueue", null);
      if (!this.vBrowser) {
        if (!stateless) {
          void fetch(
            "http://localhost:" + config.VMWORKER_PORT + "/cancelVM",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ roomId: this.roomId }),
            },
          ).catch(() => {});
        }
        if (this.video === "vbrowser://") {
          this.cmdHost(null, "");
        }
      }
    }
  };

  private stopVBrowser = async () => {
    if (!this.vBrowser && this.video !== "vbrowser://") {
      return;
    }
    await this.stopVBrowserInternal();
    redisCount("vBrowserTerminateManual");
  };

  private changeController = (data: string) => {
    if (data && data.length > 100) {
      return;
    }
    if (this.vBrowser) {
      this.vBrowser.controllerClient = data;
      this.io.of(this.roomId).emit("REC:changeController", data);
    }
  };

  private addSubtitles = async (data: string) => {
    if (data && data.length > 10000) {
      return;
    }
    this.subtitle = data;
    this.io.of(this.roomId).emit("REC:subtitle", this.subtitle);
  };

  private lockRoom = async (socket: Socket, raw: unknown) => {
    const data = raw as { locked?: unknown } | null;
    if (!data) {
      return;
    }
    const locked = data.locked === true;
    const { uid, clientId } = socket;
    // The lock is stored as the locker's uid. An anonymous user has none, so "locking"
    // would silently do nothing while still announcing to the room that it was locked.
    if (locked && !uid) {
      socket.emit("errorMessage", "You must be logged in to lock the room.");
      return;
    }
    this.lock = locked ? uid : "";
    this.io.of(this.roomId).emit("REC:lock", this.lock);
    const chatMsg = {
      id: clientId,
      cmd: locked ? "lock" : "unlock",
      msg: "",
    };
    this.addChatMessage(socket, chatMsg);
  };

  private setRoomOwner = async (socket: Socket, raw: unknown) => {
    const data = raw as {
      undo: boolean;
    };
    if (!data) {
      return;
    }
    if (!postgres) {
      socket.emit("errorMessage", "Database is not available");
      return;
    }
    const { uid, isSub } = socket;
    if (data.undo) {
      await updateObject(
        postgres,
        "room",
        {
          password: null,
          owner: null,
          vanity: null,
          isChatDisabled: null,
          isSubRoom: null,
          roomTitle: null,
          roomDescription: null,
          roomTitleColor: null,
          mediaPath: null,
        },
        { roomId: this.roomId },
      );
      socket.emit("REC:getRoomState", {});
    } else {
      // validate room count
      const roomCount = (
        await postgres.query(
          'SELECT count(1) from room where owner = $1 AND "roomId" != $2',
          [uid, this.roomId],
        )
      ).rows[0].count;
      const limit = isSub
        ? config.SUBSCRIBER_ROOM_LIMIT
        : config.FREE_ROOM_LIMIT;
      if (roomCount >= limit) {
        socket.emit(
          "errorMessage",
          `You've exceeded the permanent room limit. Subscribe for additional permanent rooms.`,
        );
        return;
      }
      const roomObj = {
        roomId: this.roomId,
        owner: uid,
        isSubRoom: isSub,
      };
      let result: QueryResult | null = null;
      result = await upsertObject(postgres, "room", roomObj, {
        roomId: true,
      });
      const row = result?.rows?.[0];
      // console.log(result, row);
      socket.emit("REC:getRoomState", {
        password: row?.password,
        vanity: row?.vanity,
        owner: row?.owner,
      });
    }
  };

  private getRoomState = async (socket: Socket) => {
    if (!postgres) {
      return;
    }
    const result = await postgres.query(
      `SELECT password, vanity, owner, "isChatDisabled", "roomTitle", "roomDescription", "roomTitleColor", "mediaPath" FROM room where "roomId" = $1`,
      [this.roomId],
    );
    const first = result.rows[0];
    if (this.isChatDisabled === undefined) {
      this.isChatDisabled = Boolean(first?.isChatDisabled);
    }
    // TODO only send the password if this is current owner
    socket.emit("REC:getRoomState", {
      password: first?.password,
      vanity: first?.vanity,
      owner: first?.owner,
      isChatDisabled: first?.isChatDisabled,
      roomTitle: first?.roomTitle,
      roomDescription: first?.roomDescription,
      roomTitleColor: first?.roomTitleColor,
      mediaPath: first?.mediaPath,
    });
  };

  private setRoomState = async (socket: Socket, raw: unknown) => {
    const data = raw as {
      password?: string | null;
      vanity?: string | null;
      isChatDisabled?: boolean | null;
      roomTitle?: string | null;
      roomDescription?: string | null;
      roomTitleColor?: string | null;
      mediaPath?: string | null;
    } | null;
    if (!postgres) {
      socket.emit("errorMessage", "Database is not available");
      return;
    }
    if (!data || typeof data !== "object") {
      return;
    }
    const {
      password,
      vanity,
      isChatDisabled,
      roomTitle,
      roomDescription,
      roomTitleColor,
      mediaPath,
    } = data;
    const { isSub, uid } = socket;
    const isOptionalString = (v: unknown) => v == null || typeof v === "string";
    if (
      ![
        password,
        vanity,
        roomTitle,
        roomDescription,
        roomTitleColor,
        mediaPath,
      ].every(isOptionalString) ||
      (isChatDisabled != null && typeof isChatDisabled !== "boolean")
    ) {
      socket.emit("errorMessage", "Invalid room settings");
      return;
    }
    if (password && password.length > 100) {
      socket.emit("errorMessage", "Password too long");
      return;
    }
    if (vanity && vanity.length > 100) {
      socket.emit("errorMessage", "Custom URL too long");
      return;
    }
    if (roomTitle && roomTitle.length > 50) {
      socket.emit("errorMessage", "Room title too long");
      return;
    }
    if (roomDescription && roomDescription.length > 120) {
      socket.emit("errorMessage", "Room description too long");
      return;
    }
    // The color is only a subscriber setting, so only validate (and require) it for them
    // check if is valid hex color representation
    if (
      isSub &&
      roomTitleColor != null &&
      !/^#([0-9a-f]{3}){1,2}$/i.test(roomTitleColor)
    ) {
      socket.emit("errorMessage", "Invalid color code");
      return;
    }
    if (mediaPath && mediaPath.length > 1000) {
      socket.emit("errorMessage", "Media source too long");
      return;
    }
    const roomObj: any = {
      password: password,
      isChatDisabled: isChatDisabled,
      mediaPath: mediaPath,
    };
    if (isSub) {
      // user must be sub to set certain properties
      // If empty vanity, reset to null
      roomObj.vanity = vanity ? vanity : null;
      roomObj.roomTitle = roomTitle;
      roomObj.roomDescription = roomDescription;
      roomObj.roomTitleColor = roomTitleColor;
    }
    try {
      const query = `UPDATE room
        SET ${Object.keys(roomObj).map((k, i) => `"${k}" = $${i + 1}`)}
        WHERE "roomId" = $${Object.keys(roomObj).length + 1}
        AND owner = $${Object.keys(roomObj).length + 2}
        RETURNING *`;
      const result = await postgres.query(query, [
        ...Object.values(roomObj),
        this.roomId,
        uid,
      ]);
      const row = result.rows[0];
      if (!row) {
        // Nothing matched, so the caller isn't the owner. Don't touch any state or tell
        // the room the settings changed (that would e.g. re-enable chat for everyone).
        socket.emit(
          "errorMessage",
          "Only the room owner can change these settings",
        );
        return;
      }
      this.isChatDisabled = Boolean(row.isChatDisabled);
      // TODO only send password if current owner
      this.io.of(this.roomId).emit("REC:getRoomState", {
        password: row.password,
        vanity: row.vanity,
        owner: row.owner,
        isChatDisabled: row.isChatDisabled,
        roomTitle: row.roomTitle,
        roomDescription: row.roomDescription,
        roomTitleColor: row.roomTitleColor,
        mediaPath: row.mediaPath,
      });
      socket.emit("successMessage", "Saved admin settings");
    } catch (e) {
      console.warn(e);
    }
  };

  private sendSignal = (
    socket: Socket,
    raw: unknown,
    eventName: "signal" | "signalSS",
  ) => {
    const data = raw as { to: string; msg: string; sharer?: boolean };
    if (!data) {
      return;
    }
    const target = this.participants.get(data.to);
    if (target) {
      target.socket.emit(eventName, {
        from: socket.clientId,
        msg: data.msg,
        sharer: data.sharer,
      });
    }
  };

  private onDisconnect = (socket: Socket) => {
    const { clientId } = socket;
    const participant = this.participants.get(clientId);
    // Only clean up if the disconnecting socket is still the active one for this participant
    if (participant && participant.socket === socket) {
      if (participant.name !== undefined || participant.picture !== undefined) {
        this.profileCache.set(clientId, {
          name: participant.name,
          picture: participant.picture,
        });
      }
      this.participants.delete(clientId);
      this.pruneProfileCache();
      this.io.of(this.roomId).emit("roster", this.getRosterForApp());

      // If this user was sharing or controlling vBrowser, give a grace period to reconnect
      // before clearing stale room state.
      const isSharer = this.getSharerId() === clientId;
      const isController = this.vBrowser?.controllerClient === clientId;
      if (isSharer || isController) {
        const existingTimer = this.disconnectTimers.get(clientId);
        if (existingTimer) {
          clearTimeout(existingTimer);
        }
        const timer = setTimeout(() => {
          this.disconnectTimers.delete(clientId);
          if (this.participants.has(clientId)) {
            return;
          }
          if (this.getSharerId() === clientId) {
            this.cmdHost(null, "");
          }
          if (this.vBrowser?.controllerClient === clientId) {
            this.vBrowser.controllerClient = "";
            this.io.of(this.roomId).emit("REC:changeController", "");
          }
        }, DISCONNECT_CLEANUP_GRACE_MS);
        this.disconnectTimers.set(clientId, timer);
      }
    }
  };

  private kickUser = async (raw: unknown) => {
    const data = raw as { userToBeKicked: string };
    if (!data) {
      return;
    }
    const target = this.participants.get(data.userToBeKicked);
    if (target) {
      target.socket.emit("kicked");
      target.socket.disconnect();
    }
  };

  private deleteChatMessages = async (raw: unknown) => {
    const data = raw as {
      author: string;
      timestamp: string | undefined;
    };
    if (!data) {
      return;
    }
    if (!data.timestamp && !data.author) {
      this.chat.length = 0;
    } else {
      this.chat = this.chat.filter((msg) => {
        if (data.timestamp) {
          return msg.id !== data.author || msg.timestamp !== data.timestamp;
        }
        return msg.id !== data.author;
      });
    }
    this.pruneProfileCache();
    this.io.of(this.roomId).emit("chatinit", this.chat);
    return;
  };
}
