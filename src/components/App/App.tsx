import React from "react";
import { Alert, Loader, Menu, Overlay, Select, Title } from "@mantine/core";
import io, { Socket } from "socket.io-client";
import {
  formatSpeed,
  getIceServers,
  setIceServersRoomId,
  isMobile,
  serverPath,
  testAutoplay,
  openFileSelector,
  getOrCreateClientToken,
  calculateMedian,
  getUserImage,
  isYouTube,
  getTwitchChannel,
  getTwitchChannelFromProxyUrl,
  isMagnet,
  isHttp,
  isHls,
  isScreenShare,
  isFileShare,
  isDirectVideoUrl,
  isLargeVideoFile,
  pickSingleLargeFile,
  getCachedStreamFileSizes,
  isVBrowser,
  isDash,
  VIDEO_MAX_HEIGHT_CSS,
  softWhite,
  getSavedPasswords,
} from "../../utils/utils";
import { generateName } from "../../utils/generateName";
import { Chat } from "../Chat/Chat";
import { TopBar } from "../TopBar/TopBar";
import { VBrowser } from "../VBrowser/VBrowser";
import { VideoChat } from "../VideoChat/VideoChat";
import { getCurrentSettings } from "../Settings/LocalSettings";
import { MultiStreamModal } from "../Modal/MultiStreamModal";
import { ComboBox } from "../ComboBox/ComboBox";
import { SearchComponent } from "../SearchComponent/SearchComponent";
import { Controls } from "../Controls/Controls";
import { VBrowserModal } from "../Modal/VBrowserModal";
import { SettingsModal } from "../Settings/SettingsModal";
import { ErrorModal } from "../Modal/ErrorModal";
import { PasswordModal } from "../Modal/PasswordModal";
import { ScreenShareModal } from "../Modal/ScreenShareModal";
import { FileShareModal } from "../Modal/FileShareModal";
import type { CustomSourceOptions } from "mediabunny";
import {
  ClientTranscoder,
  isClientTranscodeSupported,
  type AudioTrackInfo,
} from "../../utils/clientTranscode";
import {
  HlsPublisher,
  isHlsPublishSupported,
  type RelayPublisher,
} from "../../utils/hlsPublisher";
import {
  P2P_RANGE_CHANNEL,
  P2PRangeClient,
  P2PRangeServer,
} from "../../utils/p2pRangeShare";
import { WebRTCPeer, type SignalMessage } from "../../utils/webrtcPeer";
import firebase from "firebase/compat/app";
import { SubtitleModal } from "../Modal/SubtitleModal";
import { HTML } from "./HTML";
import { YouTube } from "./YouTube";
import styles from "./App.module.css";
import config from "../../config";
import { MetadataContext } from "../../MetadataContext";
import ChatVideoCard from "../ChatVideoCard/ChatVideoCard";
import { ActionIcon, Badge, TextInput, Button, Tooltip } from "@mantine/core";
import {
  IconAntennaBars5,
  IconBrowser,
  IconChevronLeft,
  IconChevronRight,
  IconDeviceMobile,
  IconFile,
  IconKeyboardFilled,
  IconList,
  IconScreenShare,
  IconSettings,
  IconUser,
  IconUserScreen,
  IconUsersGroup,
  IconVolume,
  IconX,
} from "@tabler/icons-react";
import { InviteButton } from "../InviteButton/InviteButton";
import type Hls from "hls.js";
import type WebTorrent from "webtorrent";
import { type MediaPlayerClass } from "dashjs";
import { type Torrent, type TorrentFile } from "webtorrent";

declare global {
  interface Window {
    onYouTubeIframeAPIReady: any;
    YT: YT.JsApi;
    watchparty: {
      ourStream: MediaStream | undefined;
      videoRefs: HTMLVideoElementDict;
      videoPCs: PCDict;
      webtorrent?: WebTorrent;
      hls?: Hls;
      dash?: MediaPlayerClass;
    };
  }
}

window.watchparty = {
  ourStream: undefined,
  videoRefs: {},
  videoPCs: {},
};

interface AppProps {
  vanity?: string;
  urlRoomId?: string;
}

interface AppState {
  state: "starting" | "connected";
  myId: string;
  roomMedia: string;
  roomSubtitle: string;
  roomPaused: boolean;
  roomLoop: boolean;
  participants: User[];
  rosterUpdateTS: Number;
  chat: ChatMessage[];
  playlist: PlaylistVideo[];
  tsMap: NumberDict;
  nameMap: StringDict;
  pictureMap: StringDict;
  myName: string;
  myPicture: string;
  loading: boolean;
  scrollTimestamp: number;
  unreadCount: number;
  fullScreen: boolean;
  controlsTimestamp: number;
  watchOptions: SearchResult[];
  isVBrowser: boolean;
  isAutoPlayable: boolean;
  downloaded: number;
  total: number;
  speed: number;
  connections: number;
  fileSelection: {
    name: string;
    url: string;
    length: number;
    playFn?: () => void;
  }[];
  overlayMsg: string;
  isErrorAuth: boolean;
  settings: Settings;
  vBrowserResolution: string;
  vBrowserQuality: string;
  vBrowserTouchControls: boolean;
  isVBrowserLarge: boolean;
  nonPlayableMedia: boolean;
  currentTab: string;
  isSubscribeModalOpen: boolean;
  isVBrowserModalOpen: boolean;
  isScreenShareModalOpen: boolean;
  isFileShareModalOpen: boolean;
  isSubtitleModalOpen: boolean;
  isMultiSelectModalOpen: boolean;
  roomLock: string;
  controller?: string;
  savedPasswords: StringDict;
  roomId: string;
  errorMessage: string;
  successMessage: string;
  warningMessage: string;
  isChatDisabled: boolean;
  showChatColumn: boolean;
  showPeopleColumn: boolean;
  owner: string | undefined;
  vanity: string | undefined;
  password: string | undefined;
  inviteLink: string;
  roomTitle: string | undefined;
  roomDescription: string | undefined;
  roomTitleColor: string | undefined;
  mediaPath: string | undefined;
  roomPlaybackRate: number;
  isLiveStream: boolean;
  settingsModalOpen: boolean;
  convertProgress: number | undefined;
  convertEnabled: boolean;
  // Audio tracks of the file being converted on this device, and which one is playing
  audioTracks: AudioTrackInfo[] | undefined;
  audioTrackId: number | undefined;
  vBrowserQueueStatus: { position: number; queueLength: number } | null;
}

export class App extends React.Component<AppProps, AppState> {
  static contextType = MetadataContext;
  declare context: React.ContextType<typeof MetadataContext>;
  private myId = "";
  state: AppState = {
    state: "starting",
    myId: "",
    roomMedia: "",
    roomPaused: false,
    roomSubtitle: "",
    roomLoop: false,
    participants: [],
    rosterUpdateTS: Date.now(),
    chat: [],
    playlist: [],
    tsMap: {},
    nameMap: {},
    pictureMap: {},
    myName: window.localStorage.getItem("watchparty-username") ?? "",
    myPicture: "",
    loading: true,
    scrollTimestamp: 0,
    unreadCount: 0,
    fullScreen: false,
    controlsTimestamp: 0,
    watchOptions: [],
    isVBrowser: false,
    isAutoPlayable: true,
    downloaded: 0,
    total: 0,
    speed: 0,
    connections: 0,
    fileSelection: [],
    overlayMsg: "",
    isErrorAuth: false,
    settings: {},
    vBrowserResolution: "1280x720@30",
    vBrowserQuality: "1",
    vBrowserTouchControls:
      isMobile() || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent),
    isVBrowserLarge: false,
    nonPlayableMedia: false,
    currentTab:
      new URLSearchParams(window.location.search).get("tab") ?? "chat",
    isSubscribeModalOpen: false,
    isVBrowserModalOpen: false,
    isScreenShareModalOpen: false,
    isFileShareModalOpen: false,
    isSubtitleModalOpen: false,
    isMultiSelectModalOpen: false,
    roomLock: "",
    controller: "",
    roomId: "",
    savedPasswords: {},
    errorMessage: "",
    successMessage: "",
    warningMessage: "",
    isChatDisabled: false,
    showChatColumn: isMobile()
      ? true
      : Boolean(
          Number(
            window.localStorage.getItem("watchparty-showchatcolumn") ?? "1",
          ),
        ),
    showPeopleColumn: false,
    // Boolean(
    //       Number(
    //         window.localStorage.getItem('watchparty-showpeoplecolumn') ?? '0',
    //       ),
    //     ),
    owner: undefined,
    vanity: undefined,
    password: undefined,
    inviteLink: "",
    roomTitle: "",
    roomDescription: "",
    roomTitleColor: "",
    mediaPath: undefined,
    roomPlaybackRate: 0,
    isLiveStream: false,
    settingsModalOpen: false,
    convertProgress: undefined,
    convertEnabled: window.localStorage.getItem("watchparty-convert") === "1",
    audioTracks: undefined,
    audioTrackId: undefined,
    vBrowserQueueStatus: null,
  };
  socket: Socket = null!;
  hlsPublisher: RelayPublisher | null = null;
  hlsPublishTokens = new Map<string, string>();
  hlsRelayUrl: string | null = null;
  hlsRelayAbortController: AbortController | null = null;
  hlsNetworkRetries = 0;
  ytDebounce = true;
  localStreamToPublish?: MediaStream;
  localFileObjectUrl?: string;
  p2pRangeServer?: P2PRangeServer;
  p2pRangeClient?: P2PRangeClient;
  isLocalStreamAFile = false;
  transcoder?: ClientTranscoder;
  publisherConns: Record<string, WebRTCPeer> = {};
  publisherPruneTimers = new Map<string, number>();
  consumerConn?: WebRTCPeer;
  progressUpdater?: number;
  heartbeat: number | undefined = undefined;
  YouTubeInterface: YouTube = new YouTube(null);
  HTMLInterface: HTML = new HTML("leftVideo");
  Player = () => {
    if (this.usingYoutube()) {
      return this.YouTubeInterface;
    } else {
      return this.HTMLInterface;
    }
  };

  chatRef = React.createRef<Chat>();

  async componentDidMount() {
    document.onfullscreenchange = this.onFullScreenChange;
    document.onkeydown = this.onKeydown;

    // Send heartbeat to the server
    this.heartbeat = window.setInterval(
      () => {
        fetch(serverPath + "/ping");
      },
      10 * 60 * 1000,
    );

    const canAutoplay = await testAutoplay();
    this.setState({ isAutoPlayable: canAutoplay });
    this.loadSettings();
    this.loadYouTube();
    this.init();
    if (config.VITE_FIREBASE_CONFIG) {
      firebase.auth().onAuthStateChanged(async (user: firebase.User | null) => {
        if (user) {
          this.loadSignInData(user);
        }
      });
    }
  }

  componentWillUnmount() {
    document.removeEventListener("fullscreenchange", this.onFullScreenChange);
    document.removeEventListener("keydown", this.onKeydown);
    window.clearInterval(this.heartbeat);
    this.stopHlsRelay();
    this.p2pRangeServer?.stop();
    this.p2pRangeClient?.destroy();
    if (this.localFileObjectUrl) {
      URL.revokeObjectURL(this.localFileObjectUrl);
      this.localFileObjectUrl = undefined;
    }
  }

  init = async () => {
    let roomId = "/" + this.props.urlRoomId;
    // if a vanity name, resolve the url to a room id
    if (this.props.vanity) {
      const resp = await fetch(
        serverPath + "/resolveRoom/" + this.props.vanity,
      );
      if (!resp.ok) {
        this.setState({ overlayMsg: "Couldn't load this room." });
        return;
      }
      const data = await resp.json();
      if (!data?.roomId) {
        this.setState({ overlayMsg: "Couldn't load this room." });
        return;
      }
      roomId = data.roomId;
    }
    this.setState({ roomId }, () => {
      this.join(roomId);
    });
  };

  join = async (roomId: string) => {
    setIceServersRoomId(roomId);
    const password = getSavedPasswords()[roomId] ?? "";
    const response = await fetch(serverPath + "/resolveShard" + roomId);
    const shard = Number(await response.text()) || "";
    const socket = io(serverPath + roomId, {
      transports: ["websocket"],
      query: {
        password,
        shard,
        roomId: roomId.slice(1),
      },
      auth: {
        clientToken: getOrCreateClientToken(),
      },
    });
    this.socket = socket;
    socket.on("REC:clientId", (id: string) => {
      this.myId = id;
      this.setState({ myId: id });
    });
    socket.on("connect", async () => {
      this.setState({
        state: "connected",
        overlayMsg: "",
        errorMessage: "",
        successMessage: "",
        warningMessage: "",
      });
      // Use the name in our state, generate one if empty
      this.updateName(this.state.myName || (await generateName()));
      this.loadSignInData(this.context.user);
      // Re-join video chat if we were in it before the reconnection
      if (window.watchparty.ourStream) {
        socket.emit("CMD:joinVideo");
      }
    });
    socket.on("connect_error", (err: any) => {
      console.error(err);
      if (err.message === "Invalid namespace") {
        this.setState({ overlayMsg: "Couldn't load this room." });
      } else if (err.message === "password") {
        this.setState({ isErrorAuth: true });
      } else {
        this.setState({ overlayMsg: err?.message ?? "An error occurred" });
      }
    });
    socket.on("disconnect", (reason) => {
      if (reason === "io server disconnect") {
        // the disconnection was initiated by the server, you need to reconnect manually
        this.setState({ overlayMsg: "Disconnected from server." });
      } else {
        // else the socket will automatically try to reconnect
        // Use the alert pill since it's less disruptive
        this.setState({ warningMessage: "Reconnecting..." });
      }
    });
    socket.on("errorMessage", (err: string) => {
      this.setState({ errorMessage: err });
      setTimeout(() => {
        this.setState({ errorMessage: "" });
      }, 3000);
    });
    socket.on("successMessage", (success: string) => {
      this.setState({ successMessage: success });
      setTimeout(() => {
        this.setState({ successMessage: "" });
      }, 3000);
    });
    socket.on("kicked", () => {
      window.location.assign("/");
    });
    socket.on("REC:play", () => {
      this.localPlay();
    });
    socket.on("REC:pause", () => {
      this.localPause();
    });
    socket.on("REC:seek", (data: number) => {
      this.localSeek(data);
    });
    socket.on("REC:playbackRate", (data: number) => {
      this.setState({ roomPlaybackRate: data });
      if (data > 0) {
        this.Player().setPlaybackRate(data);
      }
    });
    socket.on("REC:subtitle", (data: string) => {
      this.setState({ roomSubtitle: data }, () => {
        this.Player().loadSubtitles(data);
      });
    });
    socket.on("REC:loop", (data: boolean) => {
      this.setState({ roomLoop: data });
    });
    socket.on("REC:changeController", (data: string) => {
      this.setState({ controller: data });
    });
    socket.on(
      "REC:hlsPublishToken",
      (data: { streamId: string; publishToken: string }) => {
        if (data?.streamId && data?.publishToken) {
          this.hlsPublishTokens.set(data.streamId, data.publishToken);
        }
      },
    );
    socket.on(
      "REC:vBrowserQueue",
      (status: { position: number; queueLength: number } | null) => {
        this.setState({ vBrowserQueueStatus: status });
      },
    );
    socket.on("REC:host", async (data: HostState) => {
      let currentMedia = data.video || "";
      if (this.playingScreenShare() && !isScreenShare(currentMedia)) {
        this.stopPublishingLocalStream();
      }
      if (this.playingFileShare() && !isFileShare(currentMedia)) {
        this.stopPublishingLocalStream();
      }
      if (this.playingVBrowser() && !isVBrowser(currentMedia)) {
        this.stopVBrowser();
      }
      if (this.playingScreenShare() && isScreenShare(currentMedia)) {
        // Ignore, it's probably a reconnection
        return;
      }
      if (this.playingFileShare() && isFileShare(currentMedia)) {
        // Ignore, it's probably a reconnection
        return;
      }
      if (
        this.playingVBrowser() &&
        this.getVBrowserHost() &&
        isVBrowser(currentMedia)
      ) {
        // Ignore, it's probably a reconnection
        return;
      }
      this.setState(
        {
          roomMedia: currentMedia,
          roomPaused: data.paused,
          roomSubtitle: data.subtitle,
          roomLoop: data.loop,
          roomPlaybackRate: data.playbackRate,
          loading: Boolean(data.video),
          nonPlayableMedia: false,
          isVBrowserLarge: data.isVBrowserLarge,
          vBrowserResolution: "1280x720@30",
          vBrowserQuality: "1",
          controller: data.controller,
          isLiveStream: false,
        },
        async () => {
          const leftVideo = this.HTMLInterface.getVideoEl();

          // Stop all players
          // Unless the user is sharing a file, because we play it in leftVideo and capture stream
          if (!this.isLocalStreamAFile) {
            this.stopConvert();
            if (window.watchparty.hls) {
              window.watchparty.hls.stopLoad();
              window.watchparty.hls.detachMedia();
            }
            this.HTMLInterface.pauseVideo();
          }
          this.YouTubeInterface.stopVideo();

          if (!this.isLocalStreamAFile) {
            this.Player().clearState();
          }
          if (data.subtitle) {
            this.Player().loadSubtitles(data.subtitle);
          }
          if (data.playbackRate) {
            this.Player().setPlaybackRate(data.playbackRate);
          }

          if (
            this.playingScreenShare() ||
            this.playingFileShare() ||
            this.playingVBrowser()
          ) {
            console.log(
              "exiting REC:host since we are using webRTC (fileshare, screenshare, or vbrowser). Check setupRTCConnections()",
            );
            if (!(this.playingVBrowser() && !this.getVBrowserHost())) {
              // Remove the loader unless we're waiting for a vbrowser
              this.setLoadingFalse();
            }
            return;
          }
          if (this.usingYoutube() && !this.YouTubeInterface.isReady()) {
            console.log(
              "YT player not ready, onReady callback will retry when it is",
            );
            return;
          }
          const src = data.video;
          const time = data.videoTS;
          if (isMagnet(src)) {
            // WebTorrent
            if (!window.watchparty.webtorrent) {
              const WebTorrent = (await import("webtorrent")).default;
              window.watchparty.webtorrent = new WebTorrent();
              const reg = await navigator.serviceWorker?.register("/sw.min.js");
              const worker = reg.active || reg.waiting || reg.installing;
              const checkState = (worker: ServiceWorker | null) => {
                if (worker?.state === "activated") {
                  return window.watchparty.webtorrent?.createServer({
                    controller: reg,
                  });
                }
                return null;
              };
              if (!checkState(worker)) {
                worker?.addEventListener("statechange", ({ target }) =>
                  checkState(target as ServiceWorker),
                );
              }
            }
            await new Promise(async (resolve) => {
              const finish = (torrent: Torrent) => {
                // Got torrent metadata!
                console.log("Client is downloading:", torrent.infoHash);

                // Torrents can contain many files.
                const files = torrent.files;
                const fileIndex = new URLSearchParams(src).get("fileIndex");
                // Try to find a single large file to play
                let target;
                if (fileIndex != null && fileIndex !== "") {
                  target = files[Number(fileIndex)];
                }
                if (!target) {
                  target = pickSingleLargeFile(files);
                }
                if (!target) {
                  // Open the selector
                  // Selecting a file sets a new URL with the fileIndex set so we go through again
                  this.setMultiSelectModal(true);
                  this.setFileSelection(
                    files.map((f: TorrentFile, i: number) => ({
                      name: f.name,
                      url: src + `&fileIndex=${i}`,
                      length: f.length,
                    })),
                  );
                } else {
                  target.streamTo(leftVideo);
                }
                resolve(undefined);
              };
              let target = await window.watchparty.webtorrent?.get(src);
              if (!target) {
                target = window.watchparty.webtorrent?.add(src, {
                  announce: [
                    "wss://tracker.btorrent.xyz",
                    "wss://tracker.openwebtorrent.com",
                  ],
                  destroyStoreOnDestroy: true,
                  maxWebConns: 4,
                  path: "/tmp/webtorrent/",
                  storeCacheSlots: 20,
                  strategy: "sequential",
                  // noPeersIntervalTime: 30,
                });
              }
              if (target?.ready) {
                finish(target);
              } else {
                target?.on("ready", () => {
                  finish(target);
                });
              }
            });
          } else if (isDash(src)) {
            if (!window.watchparty.dash) {
              const Dash = await import("dashjs");
              window.watchparty.dash = Dash.MediaPlayer().create();
              window.watchparty.dash.on("streamInitialized", (_e: any) => {
                // for a live stream:
                // html.currenttime is time since stream start
                // html.duration is infinite
                // html.seekable ends at the live edge (see getDuration)
                // player.duration is the size of the seekable range, not a position
                const isLiveStream = Boolean(
                  window.watchparty.dash?.isDynamic(),
                );
                console.log("DASH stream initialized: isLive %s", isLiveStream);
                this.setState({
                  isLiveStream,
                });
              });
            }
            window.watchparty.dash.initialize(leftVideo, src);
          } else if (isHls(src) && window.MediaSource) {
            await this.loadHlsSource(leftVideo, src);
          }
          // else if (isMpegTs(src)) {
          //   const mpegts = (await import('mpegts.js')).default;
          //   let player = mpegts.createPlayer({
          //     type: 'mse', // could also be mpegts, m2ts, flv
          //     // isLive: true,
          //     url: src,
          //   });
          //   player.attachMediaElement(leftVideo);
          //   player.load();
          //   player.play();
          // }
          else if (
            this.state.convertEnabled &&
            isClientTranscodeSupported() &&
            isDirectVideoUrl(src)
          ) {
            await this.convertAndPlay(src, time);
          } else {
            await this.Player().setSrcAndTime(src, time);
          }
          // Start this video
          if (!data.paused) {
            this.localPlay();
          }
          // Do right before playing
          leftVideo?.addEventListener(
            "canplay",
            () => {
              this.setLoadingFalse();
              let ts = undefined;
              // WebTorrent and Hls and Dash reset position back to 0 so set it back here
              if (
                isMagnet(src) ||
                isHls(src) ||
                isDash(src) ||
                this.state.isLiveStream
              ) {
                ts = time;
              }
              // Resync to leader since the loading might have taken some time
              this.localSeek(ts);
              if (data.playbackRate) {
                // Set playback rate again since it might have been lost
                console.log("setting playback rate again", data.playbackRate);
                this.Player().setPlaybackRate(data.playbackRate);
              }
            },
            { once: true },
          );

          // Progress updater
          window.clearInterval(this.progressUpdater);
          this.setState({ downloaded: 0, total: 0, speed: 0 });
          if (currentMedia.includes("/stream?torrent=magnet")) {
            this.progressUpdater = window.setInterval(async () => {
              const response = await fetch(
                currentMedia.replace("/stream", "/progress"),
              );
              const data = await response.json();
              this.setState({
                downloaded: data.downloaded,
                total: data.total,
                speed: data.speed,
                connections: data.connections,
              });
            }, 1000);
          }
          if (isMagnet(currentMedia)) {
            this.progressUpdater = window.setInterval(async () => {
              const client = window.watchparty.webtorrent;
              if (client) {
                this.setState({
                  downloaded: client.torrents[0]?.downloaded,
                  total: client.torrents[0]?.length,
                  speed: client.torrents[0]?.downloadSpeed,
                  connections: client.torrents[0]?.numPeers,
                });
              }
            }, 1000);
          }
        },
      );
    });
    socket.on("REC:chat", (data: ChatMessage) => {
      if (
        !getCurrentSettings().disableChatSound &&
        !data.system &&
        ((document.visibilityState && document.visibilityState !== "visible") ||
          this.state.currentTab !== "chat")
      ) {
        new Audio("/clearly.mp3").play();
      }
      this.state.chat.push(data);
      if (this.state.chat.length > 100) {
        this.state.chat.shift();
      }
      this.setState({
        chat: this.state.chat,
        scrollTimestamp: Date.now(),
        unreadCount:
          this.state.currentTab === "chat"
            ? this.state.unreadCount
            : this.state.unreadCount + 1,
      });
    });
    socket.on("REC:addReaction", (data: Reaction) => {
      const { chat } = this.state;
      const msgIndex = chat.findIndex(
        (m) => m.id === data.msgId && m.timestamp === data.msgTimestamp,
      );
      if (msgIndex === -1) {
        return;
      }
      const msg = chat[msgIndex];
      msg.reactions = msg.reactions || {};
      msg.reactions[data.value] = msg.reactions[data.value] || [];
      msg.reactions[data.value].push(data.user);
      this.setState({ chat }, () => {
        // if we add a reaction to the last message we need to scroll down
        // or else the reaction icon might be hidden
        if (
          msgIndex === chat.length - 1 &&
          this.chatRef.current?.state.isNearBottom
        ) {
          this.chatRef.current?.scrollToBottom();
        }
      });
    });
    socket.on("REC:removeReaction", (data: Reaction) => {
      const { chat } = this.state;
      const msg = chat.find(
        (m) => m.id === data.msgId && m.timestamp === data.msgTimestamp,
      );
      if (!msg || !msg.reactions?.[data.value]) {
        return;
      }
      msg.reactions[data.value] = msg.reactions[data.value].filter(
        (id) => id !== data.user,
      );
      this.setState({ chat });
    });
    socket.on("REC:tsMap", (data: NumberDict) => {
      this.setState({ tsMap: data }, () => {
        // Dynamic playback rate based on timestamps
        // Disable for sharing types where the users can have different timestamps
        // e.g. screenshare, fileshare, .m3u8 HLS streams
        // Also not necessary for WebRTC sharing since it should be close to realtime
        if (
          !this.state.roomPaused &&
          !this.state.isLiveStream &&
          this.hasDuration() &&
          this.state.roomPlaybackRate === 0
        ) {
          const leader = this.getLeaderTime();
          const delta = leader - data[this.myId];
          // Set leader pbr to 1
          let pbr = 1;
          // Add .01 pbr for each 100ms delay
          if (delta > 0.5) {
            pbr += Number((delta / 10).toFixed(2));
            pbr = Math.min(pbr, 1.1);
          }
          // console.log(delta, pbr);
          if (this.Player().getPlaybackRate() !== pbr) {
            this.Player().setPlaybackRate(pbr);
          }
        }
        if (this.state.roomSubtitle) {
          const sharer = this.state.participants.find((p) => p.isScreenShare);
          if (sharer && sharer.id !== this.myId) {
            // Sync only if someone is sharing and it's not us
            const sharerTime = this.state.tsMap[sharer.id];
            this.Player().syncSubtitles(sharerTime);
          }
        }
      });
    });
    socket.on("REC:nameMap", (data: StringDict) => {
      this.setState({ nameMap: data });
    });
    socket.on("REC:nameUpdate", (data: { id: string; name: string }) => {
      if (!data?.id) {
        return;
      }
      this.setState((prev) => ({
        nameMap: { ...prev.nameMap, [data.id]: data.name },
      }));
    });
    socket.on("REC:pictureMap", (data: StringDict) => {
      this.setState({ pictureMap: data });
    });
    socket.on("REC:pictureUpdate", (data: { id: string; picture: string }) => {
      if (!data?.id) {
        return;
      }
      this.setState((prev) => ({
        pictureMap: { ...prev.pictureMap, [data.id]: data.picture },
      }));
    });
    socket.on("REC:lock", (data: string) => {
      this.setState({ roomLock: data });
    });
    socket.on("roster", (data: User[]) => {
      this.setState({ participants: data, rosterUpdateTS: Date.now() }, () => {
        this.setupRTCConnections();
      });
    });
    socket.on("chatinit", (data: ChatMessage[]) => {
      this.setState({ chat: data, scrollTimestamp: Date.now() });
    });
    socket.on("playlist", (data: PlaylistVideo[]) => {
      this.setState({ playlist: data });
    });
    socket.on(
      "signalSS",
      async (data: { msg: SignalMessage; from: string; sharer: boolean }) => {
        config.NODE_ENV === "development" && console.log(data);
        const msg = data.msg;
        const from = data.from;
        if (!msg || !from) {
          return;
        }
        // If an offer/ICE arrives from the sharer before setupRTCConnections finishes, initialize consumerConn first
        if (data.sharer && !this.consumerConn && !this.isLocalStreamAFile) {
          await this.setupRTCConnections();
        }
        const peer = data.sharer
          ? this.consumerConn
          : this.publisherConns[from];
        peer?.handleSignal(msg);
      },
    );
    socket.on("REC:getRoomState", this.handleRoomState);
    window.setInterval(() => {
      if (this.state.roomMedia) {
        const toSend = this.getRoomTSToSet(this.getCurrentTime());
        this.socket.emit("CMD:ts", toSend);
      }
    }, 1000);
  };

  setFileSelection = (
    data: { name: string; url: string; length: number; playFn?: () => void }[],
  ) => {
    this.setState({ fileSelection: data });
  };

  setMultiSelectModal = (isMultiSelectModalOpen: boolean) => {
    this.setState({ isMultiSelectModalOpen });
  };

  resetMultiSelect = () => {
    this.setState({ isMultiSelectModalOpen: false, fileSelection: [] });
  };

  loadSettings = async () => {
    // Load settings from localstorage
    let settings = getCurrentSettings();
    this.setState({ settings });
  };

  loadSignInData = async (user: firebase.User | undefined) => {
    if (user && this.socket) {
      // NOTE: firebase auth doesn't provide the actual first name data that individual providers (G/FB) do
      // It's accessible at the time the user logs in but not afterward
      // If we want accurate surname/given name we'll need to save that somewhere
      const firstName = user.displayName?.split(" ")[0];
      if (firstName) {
        // Don't update the username if the user wants to customize their own
        // Set a flag in localstorage so we only update this once, if the user changes name manually later we won't overwrite
        // Clear the flag on logout
        if (!window.localStorage.getItem("watchparty-loginname")) {
          this.updateName(firstName);
          window.localStorage.setItem(
            "watchparty-loginname",
            Date.now().toString(),
          );
        }
      }
      const userImage = await getUserImage(user);
      if (userImage) {
        this.updatePicture(userImage);
      }
      this.updateUid(user);
    }
  };

  loadYouTube = () => {
    // This code loads the IFrame Player API code asynchronously.
    const tag = document.createElement("script");
    tag.src = "https://www.youtube.com/iframe_api";
    document.body.append(tag);
    window.onYouTubeIframeAPIReady = () => {
      // Note: this fails silently if the element is not available
      const ytPlayer = new window.YT.Player("leftYt", {
        events: {
          onReady: () => {
            console.log("yt onReady");
            this.YouTubeInterface = new YouTube(ytPlayer);
            this.setState({ loading: false });
            // We might have failed to play YT originally, ask for the current video again
            if (this.usingYoutube()) {
              console.log("requesting host data again after ytReady");
              this.socket.emit("CMD:askHost");
            }
          },
          onStateChange: (e) => {
            if (
              this.usingYoutube() &&
              e.data === window.YT?.PlayerState?.CUED
            ) {
              this.setState({ loading: false });
            }
            if (
              this.usingYoutube() &&
              e.data === window.YT?.PlayerState?.ENDED
            ) {
              console.log(e.data, e.target.getVideoUrl());
              this.onVideoEnded(e.target.getVideoUrl());
            }
            if (
              this.ytDebounce &&
              ((e.data === window.YT?.PlayerState?.PLAYING &&
                this.state.roomPaused) ||
                (e.data === window.YT?.PlayerState?.PAUSED &&
                  !this.state.roomPaused))
            ) {
              this.ytDebounce = false;
              if (e.data === window.YT?.PlayerState?.PLAYING) {
                this.socket.emit("CMD:play");
                this.localPlay();
              } else {
                this.socket.emit("CMD:pause");
                this.localPause();
              }
              window.setTimeout(() => (this.ytDebounce = true), 500);
            }
          },
        },
      });
    };
  };

  // Functions for managing room settings
  getInviteLink = (vanity: string) => {
    if (vanity) {
      return `${window.location.origin}/r/${vanity}`;
    }
    return `${window.location.origin}/watch${this.state.roomId}`;
  };

  handleRoomState = (data: any) => {
    this.setOwner(data.owner);
    this.setVanity(data.vanity);
    this.setPassword(data.password);
    this.setInviteLink(this.getInviteLink(data.vanity));
    this.setIsChatDisabled(data.isChatDisabled);
    this.setRoomTitle(data.roomTitle);
    this.setRoomDescription(data.roomDescription);
    this.setRoomTitleColor(data.roomTitleColor);
    this.setMediaPath(data.mediaPath);
    window.history.replaceState("", "", this.getInviteLink(data.vanity));
  };

  setOwner = (owner: string) => {
    this.setState({ owner });
  };
  setVanity = (vanity: string | undefined) => {
    this.setState({ vanity });
  };
  setPassword = (password: string | undefined) => {
    this.setState({ password });
  };
  setInviteLink = (inviteLink: string) => {
    this.setState({ inviteLink });
  };
  setRoomTitle = (roomTitle: string | undefined) => {
    this.setState({ roomTitle });
  };
  setRoomDescription = (roomDescription: string | undefined) => {
    this.setState({ roomDescription });
  };
  setRoomTitleColor = (roomTitleColor: string | undefined) => {
    this.setState({ roomTitleColor });
  };
  setMediaPath = (mediaPath: string | undefined) => {
    this.setState({ mediaPath });
  };

  setRoomLock = async (locked: boolean) => {
    this.socket.emit("CMD:lock", { locked });
  };

  haveLock = () => {
    if (!this.state.roomLock) {
      return true;
    }
    return this.context.user?.uid === this.state.roomLock;
  };

  setIsChatDisabled = (val: boolean) => this.setState({ isChatDisabled: val });

  clearChat = async () => {
    this.socket.emit("CMD:deleteChatMessages", {});
  };

  showError = (message: string) => {
    this.setState({ errorMessage: message });
    setTimeout(() => {
      this.setState({ errorMessage: "" });
    }, 3000);
  };

  // Stops client-side conversion (if running) and releases its resources
  stopConvert = () => {
    this.transcoder?.stop();
    this.transcoder = undefined;
    if (
      this.state.convertProgress !== undefined ||
      this.state.audioTracks !== undefined
    ) {
      this.setState({
        convertProgress: undefined,
        audioTracks: undefined,
        audioTrackId: undefined,
      });
    }
  };

  // Switches the audio track of the file being converted (e.g. another language). Local to this device for links,
  // for a shared file it changes what everyone hears since viewers receive the converted stream.
  localSetAudioTrack = async (id: number) => {
    try {
      await this.transcoder?.selectAudioTrack(id);
    } catch (err) {
      console.error(err);
      this.showError(
        err instanceof Error ? err.message : "Unable to change audio track",
      );
    }
  };

  createTranscoder = (
    source: File | string | CustomSourceOptions,
    video: HTMLMediaElement,
    startTime: number,
    onError: (err: Error) => void,
  ) => {
    const transcoder = new ClientTranscoder({
      source,
      video,
      startTime,
      onProgress: (fraction) => {
        if (this.transcoder === transcoder) {
          this.setState({ convertProgress: fraction });
        }
      },
      onAudioTracks: (audioTracks, audioTrackId) => {
        if (this.transcoder === transcoder) {
          this.setState({ audioTracks, audioTrackId });
        }
      },
      onError,
    });
    this.transcoder = transcoder;
    this.setState({ convertProgress: 0 });
    return transcoder;
  };

  // Plays a media URL in this browser after converting it with WebCodecs (see clientTranscode.ts), for formats the
  // browser can't play natively. Only affects this client: the room's media URL is unchanged.
  convertAndPlay = async (src: string, time: number) => {
    const video = this.HTMLInterface.getVideoEl();
    const transcoder = this.createTranscoder(src, video, time, (err) => {
      // Conversion failed while playing. Carry on without it.
      this.showError(
        `Conversion failed: ${err.message}. Playing without conversion.`,
      );
      this.stopConvert();
      this.Player().setSrcAndTime(src, video.currentTime);
    });
    try {
      await transcoder.start();
    } catch (err) {
      console.error(err);
      if (this.transcoder === transcoder) {
        // Typically a CORS restriction or a link that isn't a media file
        this.stopConvert();
        const reason =
          err instanceof Error ? err.message : "Unable to convert this video";
        this.showError(`${reason}. Playing without conversion.`);
        await this.Player().setSrcAndTime(src, time);
      }
    }
  };

  // Plays a local File on leftVideo natively (or via ClientTranscoder when useConvert is true) and
  // captures its MediaStream so file sharing uses the exact same P2P/Relay pipeline as screenshare.
  loadFileOnVideo = async (
    file: File,
    leftVideo: HTMLVideoElement,
    useConvert: boolean,
    startTime = 0,
  ): Promise<boolean> => {
    if (useConvert) {
      if (!isClientTranscodeSupported()) {
        this.showError(
          "Your browser doesn't support WebCodecs, which is required for converting.",
        );
        return false;
      }
      const transcoder = this.createTranscoder(
        file,
        leftVideo,
        startTime,
        (err) => {
          if (this.transcoder === transcoder) {
            this.showError(`File playback failed: ${err.message}`);
            this.stopPublishingLocalStream();
          }
        },
      );
      await transcoder.start();
      return true;
    }

    const objectUrl = URL.createObjectURL(file);
    this.localFileObjectUrl = objectUrl;
    const nativeLoaded = await new Promise<boolean>((resolve) => {
      const cleanup = () => {
        leftVideo.removeEventListener("loadedmetadata", onLoaded);
        leftVideo.removeEventListener("error", onError);
      };
      const onLoaded = () => {
        cleanup();
        resolve(true);
      };
      const onError = () => {
        cleanup();
        resolve(false);
      };
      leftVideo.addEventListener("loadedmetadata", onLoaded);
      leftVideo.addEventListener("error", onError);
      leftVideo.srcObject = null;
      leftVideo.src = objectUrl;
      leftVideo.load();
    });
    if (nativeLoaded) {
      if (startTime > 0) {
        leftVideo.currentTime = startTime;
      }
      return true;
    }

    URL.revokeObjectURL(objectUrl);
    this.localFileObjectUrl = undefined;
    this.showError(
      isClientTranscodeSupported()
        ? "Your browser can't play this file format natively. Try enabling the convert option."
        : "Your browser can't play this file format.",
    );
    return false;
  };

  captureVideoStream = async (
    leftVideo: HTMLVideoElement & {
      captureStream?: () => MediaStream;
      mozCaptureStream?: () => MediaStream;
    },
  ): Promise<MediaStream> => {
    await leftVideo.play().catch(() => {});
    const stream = leftVideo.captureStream
      ? leftVideo.captureStream()
      : leftVideo.mozCaptureStream!();
    // Brief yield so captureStream() attaches its audio track alongside the video track
    if (stream.getAudioTracks().length === 0) {
      await new Promise((r) => setTimeout(r, 100));
    }
    return stream;
  };

  startFileShare = async (
    useRelay: boolean,
    options?: { convert?: boolean; direct?: boolean },
  ) => {
    const isDirect = Boolean(options?.direct);
    if (useRelay && !isHlsPublishSupported()) {
      this.showError(
        "Your browser doesn't support WebCodecs, which is required for relay streaming.",
      );
      return;
    }
    const leftVideo = this.HTMLInterface.getVideoEl() as
      | (HTMLVideoElement & {
          captureStream?: () => MediaStream;
          mozCaptureStream?: () => MediaStream;
        })
      | null;
    if (
      !leftVideo ||
      (!isDirect && !leftVideo.captureStream && !leftVideo.mozCaptureStream)
    ) {
      this.showError(
        "Your browser doesn't support capturing media streams from local files (try Chrome, Edge, or Firefox).",
      );
      return;
    }
    const files = await openFileSelector();
    if (!files) {
      return;
    }
    const file = files[0];
    this.stopConvert();
    this.p2pRangeServer?.stop();
    this.p2pRangeServer = undefined;
    if (this.localFileObjectUrl) {
      URL.revokeObjectURL(this.localFileObjectUrl);
      this.localFileObjectUrl = undefined;
    }
    this.Player().clearState();
    this.localSetMute(false);
    this.isLocalStreamAFile = true;

    try {
      const loaded = await this.loadFileOnVideo(
        file,
        leftVideo,
        Boolean(options?.convert),
        0,
      );
      if (!loaded) {
        this.isLocalStreamAFile = false;
        return;
      }
      if (isDirect) {
        await leftVideo.play().catch(() => {});
        this.p2pRangeServer = new P2PRangeServer(file);
        this.socket.emit("CMD:joinScreenShare", {
          file: true,
          relay: false,
          direct: true,
        });
      } else {
        this.localStreamToPublish = await this.captureVideoStream(leftVideo);
        this.socket.emit("CMD:joinScreenShare", {
          file: true,
          relay: useRelay,
        });
      }
    } catch (err) {
      console.error("Failed to start file share:", err);
      this.showError(
        err instanceof Error ? err.message : "Failed to start file share",
      );
      this.stopPublishingLocalStream();
    }
  };

  startScreenShare = async (useRelay: boolean) => {
    if (useRelay && !isHlsPublishSupported()) {
      this.showError(
        "Your browser doesn't support WebCodecs, which is required for relay streaming.",
      );
      return;
    }
    if (navigator.mediaDevices.getDisplayMedia) {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        //@ts-expect-error
        video: { height: 720, logicalSurface: true },
        audio: {
          autoGainControl: false,
          channelCount: 2,
          echoCancellation: false,
          noiseSuppression: false,
          sampleRate: 48000,
          sampleSize: 16,
        },
      });
      this.localStreamToPublish = stream;
      this.isLocalStreamAFile = false;
      this.socket.emit("CMD:joinScreenShare", {
        file: false,
        relay: useRelay,
      });
    }
  };

  loadHlsSource = async (leftVideo: HTMLMediaElement, src: string) => {
    if (!window.MediaSource) {
      leftVideo.src = src;
      return;
    }
    this.hlsNetworkRetries = 0;
    if (!window.watchparty.hls) {
      const Hls = (await import("hls.js")).default;
      const hls = new Hls({ liveSyncDurationCount: 1 });
      hls.on(Hls.Events.LEVEL_LOADED, (_, data) => {
        this.hlsNetworkRetries = 0;
        const isLiveStream = data.details.live;
        this.setState({ isLiveStream });
        console.log("HLS level loaded: isLive %s", isLiveStream);
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) {
          return;
        }
        const statusCode = data.response?.code;
        const isNotFound =
          data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR &&
          statusCode === 404;
        if (
          data.type === Hls.ErrorTypes.NETWORK_ERROR &&
          !isNotFound &&
          this.hlsNetworkRetries < 5
        ) {
          this.hlsNetworkRetries += 1;
          hls.startLoad();
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          hls.recoverMediaError();
        } else {
          hls.stopLoad();
          this.setState({ loading: false });
          if (
            isNotFound &&
            getTwitchChannelFromProxyUrl(this.state.roomMedia)
          ) {
            this.showError("Twitch channel is offline or not found");
          } else {
            this.showError("Failed to load HLS stream");
          }
        }
      });
      window.watchparty.hls = hls;
    }
    window.watchparty.hls.loadSource(src);
    window.watchparty.hls.attachMedia(leftVideo);
  };

  stopHlsRelay = () => {
    if (this.hlsRelayAbortController) {
      this.hlsRelayAbortController.abort();
      this.hlsRelayAbortController = null;
    }
    if (this.hlsRelayUrl && window.watchparty.hls) {
      window.watchparty.hls.stopLoad();
      window.watchparty.hls.detachMedia();
    }
    this.hlsRelayUrl = null;
    if (this.hlsPublisher) {
      const pub = this.hlsPublisher;
      this.hlsPublisher = null;
      void pub.stop();
    }
    this.hlsPublishTokens.clear();
  };

  // Encode and upload 1-second CMAF HLS segments to WatchParty's Express HLS relay
  publishHlsRelay = async (hlsPath: string) => {
    const localStream = this.localStreamToPublish;
    if (!localStream || this.hlsPublisher) {
      return;
    }
    const match = hlsPath.match(/^\/hls\/([^/?]+)\//);
    const streamId = match?.[1];
    const publishToken = streamId
      ? this.hlsPublishTokens.get(streamId)
      : undefined;
    if (!streamId || !publishToken) {
      console.warn("Missing HLS publish token for", hlsPath);
      return;
    }
    const masterUrl = serverPath + hlsPath;
    const onError = (err: Error) => {
      if (this.hlsPublisher === publisher) {
        this.showError(`Relay stream failed: ${err.message}`);
        this.stopPublishingLocalStream();
      }
    };
    const publisher: RelayPublisher = new HlsPublisher({
      stream: localStream,
      masterUrl,
      publishToken,
      eventPlaylist: this.isLocalStreamAFile,
      onError,
    });
    this.hlsPublisher = publisher;

    // For screenshare, show a local preview directly without re-downloading our own HLS stream
    // (localPlay() auto-mutes screenshare hosts and refreshes the mute control UI)
    if (!this.isLocalStreamAFile && localStream) {
      const leftVideo = this.HTMLInterface.getVideoEl();
      if (leftVideo) {
        leftVideo.src = "";
        leftVideo.srcObject = localStream;
        this.localPlay();
      }
    }

    try {
      await publisher.start();
    } catch (err) {
      console.error("Failed to start HLS relay publisher:", err);
      if (this.hlsPublisher === publisher) {
        const message =
          err instanceof Error ? err.message : "Failed to start relay stream";
        this.showError(message);
        this.stopPublishingLocalStream();
      }
    }
  };

  // Play a live HLS relay stream from WatchParty's Express server
  subscribeHlsRelay = async (hlsPath: string) => {
    const hlsUrl = serverPath + hlsPath;
    if (this.hlsRelayUrl === hlsUrl) {
      return;
    }
    if (this.hlsRelayAbortController) {
      this.hlsRelayAbortController.abort();
      this.hlsRelayAbortController = null;
    }
    if (this.hlsRelayUrl && window.watchparty.hls) {
      window.watchparty.hls.stopLoad();
      window.watchparty.hls.detachMedia();
    }

    this.hlsRelayUrl = hlsUrl;
    const abortController = new AbortController();
    this.hlsRelayAbortController = abortController;

    // Wait for the publisher to upload the first 1s segment and master playlist
    const deadline = Date.now() + 30_000;
    let ready = false;
    while (!abortController.signal.aborted && Date.now() < deadline) {
      try {
        const resp = await fetch(hlsUrl, {
          method: "HEAD",
          signal: abortController.signal,
        });
        if (resp.ok) {
          ready = true;
          break;
        }
      } catch (err) {
        if (abortController.signal.aborted) {
          return;
        }
        console.warn("Waiting for HLS relay stream:", err);
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    if (
      !ready ||
      abortController.signal.aborted ||
      this.hlsRelayUrl !== hlsUrl
    ) {
      return;
    }

    const leftVideo = this.HTMLInterface.getVideoEl();
    if (!leftVideo) {
      return;
    }
    leftVideo.srcObject = null;

    await this.loadHlsSource(leftVideo, hlsUrl);
    if (abortController.signal.aborted || this.hlsRelayUrl !== hlsUrl) {
      return;
    }
    this.localPlay();
  };

  stopPublishingLocalStream = async () => {
    this.stopConvert();
    this.stopHlsRelay();
    if (this.p2pRangeServer) {
      this.p2pRangeServer.stop();
      this.p2pRangeServer = undefined;
    }
    if (this.p2pRangeClient) {
      this.p2pRangeClient.destroy();
      this.p2pRangeClient = undefined;
    }
    if (this.localFileObjectUrl) {
      URL.revokeObjectURL(this.localFileObjectUrl);
      this.localFileObjectUrl = undefined;
    }
    if (this.localStreamToPublish || this.isLocalStreamAFile) {
      this.socket.emit("CMD:leaveScreenShare");
      // We don't actually need to unmute if it's a fileshare but this is fine
      this.localSetMute(false);
    }
    this.localStreamToPublish &&
      this.localStreamToPublish.getTracks().forEach((track) => {
        track.stop();
      });
    this.localStreamToPublish = undefined;
    if (this.consumerConn) {
      this.consumerConn.close();
      this.consumerConn = undefined;
    }
    for (const timer of this.publisherPruneTimers.values()) {
      window.clearTimeout(timer);
    }
    this.publisherPruneTimers.clear();
    Object.values(this.publisherConns).forEach((pc) => {
      pc.close();
    });
    this.publisherConns = {};
    this.isLocalStreamAFile = false;
  };

  setupRTCConnections = async () => {
    if (!this.playingScreenShare() && !this.playingFileShare()) {
      return;
    }
    const sharer = this.state.participants.find((p) => p.isScreenShare);
    const selfId = this.myId;
    const localTrack = this.localStreamToPublish?.getVideoTracks()[0];
    if (localTrack && !localTrack.onended) {
      // Stop sharing if the local stream stops
      localTrack.onended = () => this.stopPublishingLocalStream();
    }
    if (this.state.roomMedia.includes("@")) {
      let prefix = "screenshare://";
      if (this.playingFileShare()) {
        prefix = "fileshare://";
      }
      const unprefixed = this.state.roomMedia.replace(prefix, "");
      const hlsPath = unprefixed.split("@")[1];
      if (sharer?.id === selfId) {
        if (!this.hlsPublisher && this.localStreamToPublish) {
          await this.publishHlsRelay(hlsPath);
        }
      } else {
        await this.subscribeHlsRelay(hlsPath);
      }
      return;
    }

    const rtcIceServers = await getIceServers();
    if (!this.playingScreenShare() && !this.playingFileShare()) {
      return;
    }

    // We're the sharer, create a connection to each other member
    if (sharer?.id === selfId) {
      // Keep live P2P connections across brief server restarts with an 8s grace period
      const clientIds = new Set(this.state.participants.map((p) => p.id));
      Object.entries(this.publisherConns).forEach(([key, peer]) => {
        if (clientIds.has(key)) {
          const pending = this.publisherPruneTimers.get(key);
          if (pending !== undefined) {
            window.clearTimeout(pending);
            this.publisherPruneTimers.delete(key);
          }
        } else if (
          peer.pc.iceConnectionState === "failed" ||
          peer.pc.iceConnectionState === "closed"
        ) {
          peer.close();
          delete this.publisherConns[key];
          this.p2pRangeServer?.removePeer(key);
        } else if (!this.publisherPruneTimers.has(key)) {
          const timer = window.setTimeout(() => {
            this.publisherPruneTimers.delete(key);
            const stillPresent = this.state.participants.some(
              (p) => p.id === key,
            );
            if (!stillPresent && this.publisherConns[key] === peer) {
              peer.close();
              delete this.publisherConns[key];
              this.p2pRangeServer?.removePeer(key);
            }
          }, 8_000);
          this.publisherPruneTimers.set(key, timer);
        }
      });

      this.state.participants.forEach((user) => {
        const id = user.id;
        if (id === selfId && this.isLocalStreamAFile) {
          // Don't set up a connection to ourselves if sharing file
          return;
        }
        if (!this.publisherConns[id]) {
          // Set up the WebRTCPeer for sharing media to each member
          const peer = new WebRTCPeer({
            iceServers: rtcIceServers,
            isOfferer: true,
            isPolite: false,
            sendSignal: (msg) => this.sendSignalSS(id, msg, true),
            onFailed: () => {
              if (this.publisherConns[id] === peer) {
                peer.close();
                delete this.publisherConns[id];
                this.p2pRangeServer?.removePeer(id);
                void this.setupRTCConnections();
              }
            },
          });
          this.publisherConns[id] = peer;
          if (this.p2pRangeServer) {
            const dc = peer.pc.createDataChannel(P2P_RANGE_CHANNEL);
            this.p2pRangeServer.addPeer(id, dc);
          } else {
            this.localStreamToPublish?.getTracks().forEach((track) => {
              if (this.localStreamToPublish != null) {
                peer.pc.addTrack(track, this.localStreamToPublish);
              }
            });
          }
        }
      });
    }
    // We're a watcher, establish connection to sharer
    // If screensharing, sharer also does this
    // If filesharing, sharer does not do this since we use leftVideo
    if (sharer && !this.consumerConn && !this.isLocalStreamAFile) {
      const peer = new WebRTCPeer({
        iceServers: rtcIceServers,
        isOfferer: false,
        isPolite: true,
        sendSignal: (msg) => this.sendSignalSS(sharer.id, msg),
        transformRemoteOffer: (sdp) =>
          // iOS/Safari cannot handle a=extmap-allow-mixed in remote offers
          sdp
            .split("\n")
            .filter((line) => line.trim() !== "a=extmap-allow-mixed")
            .join("\n"),
        transformLocalAnswer: (sdp) => {
          // Allow stereo audio (and multichannel audio on Chromium)
          let out = sdp.replace(
            "useinbandfec=1",
            "useinbandfec=1; stereo=1; maxaveragebitrate=510000",
          );
          //@ts-expect-error
          if (Boolean(window.chrome)) {
            out = out
              .replace("opus/48000/2", "multiopus/48000/6")
              .replace(
                "useinbandfec=1",
                "channel_mapping=0,4,1,2,3,5; num_streams=4; coupled_streams=2;maxaveragebitrate=510000;minptime=10;useinbandfec=1",
              );
          }
          return out;
        },
        onTrack: (event: RTCTrackEvent) => {
          const leftVideo = this.HTMLInterface.getVideoEl();
          if (leftVideo) {
            leftVideo.src = "";
            leftVideo.srcObject = event.streams[0];
            this.localPlay();
          }
        },
        onDataChannel: (event: RTCDataChannelEvent) => {
          if (event.channel.label === P2P_RANGE_CHANNEL) {
            const leftVideo = this.HTMLInterface.getVideoEl();
            if (!leftVideo) {
              return;
            }
            this.stopConvert();
            this.p2pRangeClient?.destroy();
            const client = new P2PRangeClient(event.channel);
            this.p2pRangeClient = client;
            leftVideo.srcObject = null;
            const leaderTime = this.getLeaderTime();
            const startTime =
              Number.isFinite(leaderTime) && leaderTime > 0 ? leaderTime : 0;
            const transcoder = this.createTranscoder(
              client.createCustomSourceOptions(),
              leftVideo,
              startTime,
              (err) => {
                if (this.transcoder === transcoder) {
                  this.showError(`Direct file playback failed: ${err.message}`);
                  this.stopConvert();
                }
              },
            );
            void transcoder
              .start()
              .then(() => {
                if (this.transcoder === transcoder) {
                  this.localPlay();
                }
              })
              .catch((err) => {
                if (this.transcoder === transcoder) {
                  this.showError(
                    err instanceof Error
                      ? err.message
                      : "Failed to start direct file playback",
                  );
                  this.stopConvert();
                }
              });
          }
        },
      });
      this.consumerConn = peer;
    }
  };

  startVBrowser = async (options: { size: string }) => {
    this.socket.emit("CMD:startVBrowser", { options });
  };

  stopVBrowser = async () => {
    this.socket.emit("CMD:stopVBrowser");
  };

  changeController = async (value: string | null) => {
    // console.log(data);
    this.socket.emit("CMD:changeController", value);
  };

  sendSignalSS = async (to: string, data: any, sharer?: boolean) => {
    // console.log('sendSS', to, data);
    this.socket.emit("signalSS", { to, msg: data, sharer });
  };

  usingYoutube = () => {
    return isYouTube(this.state.roomMedia);
  };

  usingNative = () => {
    // Anything that uses HTML Video (e.g. not YouTube, Vimeo, or other embedded JS player)
    return !this.usingYoutube();
  };

  hasDuration = () => {
    // Youtube, link, magnet, or direct fileshare. Has a defined runtime (not live WebRTC/HLS)
    return (
      isHttp(this.state.roomMedia) ||
      isMagnet(this.state.roomMedia) ||
      this.isDirectFileShare()
    );
  };

  playingScreenShare = () => {
    return isScreenShare(this.state.roomMedia);
  };

  playingFileShare = () => {
    return isFileShare(this.state.roomMedia);
  };

  isDirectFileShare = () => {
    return this.playingFileShare() && this.state.roomMedia.endsWith("#direct");
  };

  playingVBrowser = () => {
    return isVBrowser(this.state.roomMedia);
  };

  getVBrowserPass = () => {
    return this.state.roomMedia.replace("vbrowser://", "").split("@")[0];
  };

  getVBrowserHost = () => {
    return this.state.roomMedia.replace("vbrowser://", "").split("@")[1];
  };

  isPauseDisabled = () => {
    return this.playingScreenShare() || this.playingVBrowser();
  };

  isSeekDisabled = () => {
    if (
      this.playingScreenShare() ||
      (this.playingFileShare() && !this.isDirectFileShare())
    ) {
      const sharer = this.state.participants.find((p) => p.isScreenShare);
      return sharer?.id !== this.myId;
    }
    return false;
  };

  // The duration of the media. For a live stream this is the live edge on the same timeline as the current time,
  // which is what hls.js reports as the duration. dash.js leaves it at Infinity, so use the end of the seekable range.
  // The controls and seeking math below depend on it being finite.
  getCurrentTime = () => {
    return this.Player().getCurrentTime();
  };

  getDuration = () => {
    const duration = this.Player().getDuration();
    if (this.state.isLiveStream && duration === Infinity) {
      const seekable = this.Player().getVideoEl()?.seekable;
      if (seekable?.length) {
        return seekable.end(seekable.length - 1);
      }
    }
    return duration;
  };

  localSeek = (customTime?: number) => {
    // Jump to the leader's position, or a custom one
    let target = customTime ?? this.getLeaderTime();
    // For live this is the offset from the leading edge (negative)
    if (this.state.isLiveStream) {
      target = this.getDuration() + (customTime ?? 0);
    }
    if (target >= 0 && target < Infinity) {
      console.log("syncing self to leader or custom:", target);
      this.Player().seekVideo(target);
    }
  };

  localPlay = async () => {
    if (!this.state.roomMedia) {
      return;
    }
    const canAutoplay = this.state.isAutoPlayable || (await testAutoplay());
    this.setState(
      { roomPaused: false, isAutoPlayable: canAutoplay },
      async () => {
        if (
          !this.state.isAutoPlayable ||
          (this.localStreamToPublish && !this.isLocalStreamAFile)
        ) {
          console.log("auto-muting to allow autoplay or screenshare host");
          this.localSetMute(true);
        } else {
          this.localSetMute(false);
        }
        try {
          await this.Player().playVideo();
        } catch (e: any) {
          console.warn(e, e.name);
          if (e.name === "NotSupportedError" && this.usingNative()) {
            this.setState({ loading: false, nonPlayableMedia: true });
          }
        }
      },
    );
  };

  localPause = () => {
    this.setState({ roomPaused: true }, async () => {
      this.Player().pauseVideo();
    });
  };

  localSetMute = (muted: boolean) => {
    this.Player().setMute(muted);
    this.refreshControls();
  };

  localSetVolume = (volume: number) => {
    this.Player().setVolume(volume);
    this.refreshControls();
  };

  localSubtitleModal = () => {
    // Native player uses subtitle modal.
    if (this.usingNative()) {
      this.setState({ isSubtitleModalOpen: true });
    }
  };

  roomSetPlaybackRate = (rate: number) => {
    // emit an event to the server
    this.socket.emit("CMD:playbackRate", rate);
  };

  roomSetLoop = (loop: boolean) => {
    this.socket.emit("CMD:loop", loop);
  };

  roomTogglePlay = () => {
    if (!this.haveLock()) {
      return;
    }
    if (this.isPauseDisabled()) {
      return;
    }
    const shouldPlay = this.Player().shouldPlay();
    if (shouldPlay) {
      this.socket.emit("CMD:play");
      this.localPlay();
    } else {
      this.socket.emit("CMD:pause");
      this.localPause();
    }
  };

  roomSeek = (time: number) => {
    if (!this.haveLock() || this.isSeekDisabled()) {
      return;
    }
    let target = time;
    target = Math.max(target, 0);
    this.Player().seekVideo(target);
    const toSend = this.getRoomTSToSet(target);
    this.socket.emit("CMD:seek", toSend);
  };

  getRoomTSToSet = (time: number) => {
    let target = time;
    // In live case, can't just send video time because clients may have different durations
    // Take the passed time and compute the offset from the end time (negative)
    // Each client should use this value to compute the time to set when starting playback
    if (this.state.isLiveStream) {
      target = time - this.getDuration();
    }
    // Otherwise just return the time
    return target;
  };

  onFullScreenChange = () => {
    this.setState({
      fullScreen: Boolean(
        document.fullscreenElement ??
        (document as Document & { webkitFullscreenElement?: Element | null })
          .webkitFullscreenElement,
      ),
    });
    setTimeout(() => this.chatRef.current?.scrollToBottom(), 100);
  };

  onKeydown = (e: any) => {
    if (!document.activeElement || document.activeElement.tagName === "BODY") {
      if (e.key === " ") {
        e.preventDefault();
        this.roomTogglePlay();
      } else if (e.key === "ArrowRight") {
        this.roomSeek(this.getCurrentTime() + 10);
      } else if (e.key === "ArrowLeft") {
        this.roomSeek(this.getCurrentTime() - 10);
      } else if (e.key === "t") {
        this.localFullScreen(false);
      } else if (e.key === "f") {
        this.localFullScreen(true);
      } else if (e.key === "m") {
        this.localToggleMute();
      }
    }
  };

  localFullScreen = async (bVideoOnly: boolean) => {
    // Default: fullscreen the body (theater mode)
    let container = document.body as HTMLElement;
    if (bVideoOnly || isMobile()) {
      const vBrowserParent = document.getElementById("leftVideoParent");
      if (this.playingVBrowser() && vBrowserParent) {
        // vbrowser needs to fullscreen the control wrapper div
        container = vBrowserParent;
      } else {
        // Fullscreen the player container rather than the <video>/<iframe>
        // itself. Several browsers don't render native text-track captions
        // when the <video> element is the fullscreen element (subtitles
        // disappear in Firefox/Safari), and the video loses its page
        // styling/sizing. Fullscreening a wrapper keeps caption rendering
        // identical to the windowed/theater cases.
        container =
          document.getElementById("playerContainer") ??
          this.Player().getVideoEl();
      }
    }
    const enterFullscreen =
      container.requestFullscreen?.bind(container) ??
      (
        container as HTMLElement & {
          webkitRequestFullscreen?: () => Promise<void>;
        }
      ).webkitRequestFullscreen?.bind(container);
    if (!enterFullscreen) {
      // e.g. iPhone doesn't allow element.requestFullscreen; only the
      // video element's native fullscreen player is available there
      const videoEl = this.Player().getVideoEl() as HTMLVideoElement & {
        webkitEnterFullscreen?: () => void;
      };
      videoEl?.webkitEnterFullscreen?.();
      return;
    }
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void>;
    };
    const fullscreenElement =
      document.fullscreenElement ?? doc.webkitFullscreenElement;
    if (!fullscreenElement) {
      // not currently in fullscreen
      await enterFullscreen();
    } else {
      // e.g. switching from video fullscreen to theater mode
      const bChangeElements = fullscreenElement !== container;
      await (document.exitFullscreen ?? doc.webkitExitFullscreen)?.call(
        document,
      );
      if (bChangeElements) {
        await enterFullscreen();
      }
    }
  };

  localToggleMute = () => {
    this.localSetMute(!this.Player().isMuted());
  };

  resolveMediaUrl = (value: string) => {
    const twitchChannel = getTwitchChannel(value);
    if (twitchChannel) {
      return `${serverPath}/twitch/${encodeURIComponent(twitchChannel)}/master.m3u8`;
    }
    return value;
  };

  roomSetMedia = (value: string) => {
    this.socket.emit("CMD:host", this.resolveMediaUrl(value));
  };

  setConvertEnabled = (convertEnabled: boolean) => {
    window.localStorage.setItem(
      "watchparty-convert",
      convertEnabled ? "1" : "0",
    );
    this.setState({ convertEnabled });
    window.location.reload();
  };

  roomPlaylistPlay = (index: number) => {
    this.roomSetMedia(this.state.playlist[index]?.url);
    this.roomPlaylistDelete(index);
  };

  roomPlaylistAdd = (value: string) => {
    this.socket.emit("CMD:playlistAdd", this.resolveMediaUrl(value));
  };

  roomPlaylistMove = (index: number, toIndex: number) => {
    this.socket.emit("CMD:playlistMove", { index, toIndex });
  };

  roomPlaylistDelete = (index: number) => {
    this.socket.emit("CMD:playlistDelete", index);
  };

  updateName = (name: string) => {
    this.setState({ myName: name });
    this.socket.emit("CMD:name", name);
    window.localStorage.setItem("watchparty-username", name);
  };

  updatePicture = (url: string) => {
    this.setState({ myPicture: url });
    this.socket.emit("CMD:picture", url);
  };

  updateUid = async (user: firebase.User) => {
    const uid = user.uid;
    const token = await user.getIdToken();
    this.socket.emit("CMD:uid", { uid, token });
  };

  getMediaDisplayName = (input?: string) => {
    if (!input) {
      return "";
    }
    // Show the whole URL for youtube
    if (this.usingYoutube()) {
      return input;
    }
    const twitchChannel = getTwitchChannelFromProxyUrl(input);
    if (twitchChannel) {
      return `https://www.twitch.tv/${twitchChannel}`;
    }
    if (input.startsWith("screenshare://")) {
      const sharer = this.state.participants.find((user) => user.isScreenShare);
      return (
        this.state.nameMap[sharer?.id ?? ""] +
        "'s screen" +
        (input.includes("@") ? " (Relay)" : "")
      );
    }
    if (input.startsWith("fileshare://")) {
      const sharer = this.state.participants.find((user) => user.isScreenShare);
      return (
        this.state.nameMap[sharer?.id ?? ""] +
        "'s file" +
        (input.includes("@")
          ? " (Relay)"
          : input.endsWith("#direct")
            ? " (Direct)"
            : "")
      );
    }
    if (input.startsWith("vbrowser://")) {
      return "Virtual Browser" + (this.state.isVBrowserLarge ? "+" : "");
    }
    if (isMagnet(input)) {
      const magnetParsed = new URLSearchParams(input);
      const index = magnetParsed.get("fileIndex");
      return magnetParsed.get("dn") + (index != null ? ` (file ${index})` : "");
    }
    if (input.includes("/stream?torrent=magnet")) {
      const search = new URL(input).search;
      const searchParsed = new URLSearchParams(search);
      const magnetUrl = searchParsed.get("torrent") ?? "";
      const magnetParsed = new URLSearchParams(magnetUrl);
      const index = searchParsed.get("fileIndex");
      return (
        (magnetParsed.get("dn") ?? searchParsed.get("dn")) +
        (index != null ? ` (file ${index})` : "")
      );
    }
    return input;
  };

  setLoadingFalse = () => {
    this.setState({ loading: false });
  };

  getLeaderTime = () => {
    if (this.state.participants.length > 2) {
      return calculateMedian(Object.values(this.state.tsMap));
    }
    return Math.max(...Object.values(this.state.tsMap));
  };

  onVideoEnded = (url: string) => {
    if (this.state.loading) {
      return;
    }
    this.localPause();
    // check if looping is on, if so set time back to 0 and restart
    if (this.state.roomLoop) {
      this.localSeek(0);
      this.localPlay();
      return;
    }
    if (this.state.playlist.length) {
      // Pass the url of the video at the time this video was started
      this.socket.emit("CMD:playlistNext", url);
      return;
    }
    // Play next fileIndex for stream links if the next file is a large file (likely video)
    const re = /&fileIndex=(\d+)$/;
    const match = re.exec(this.state.roomMedia);
    if (match) {
      const fileIndex = match[1];
      const nextNum = Number(fileIndex) + 1;
      const sizes = getCachedStreamFileSizes(this.state.roomMedia);
      if (!sizes || !isLargeVideoFile({ length: sizes[nextNum] })) {
        return;
      }
      const nextUrl = this.state.roomMedia.replace(
        /&fileIndex=(\d+)$/,
        `&fileIndex=${nextNum}`,
      );
      this.roomSetMedia(nextUrl);
    }
  };

  refreshControls = () => {
    this.setState({ controlsTimestamp: Date.now() });
  };

  setSettingsModalOpen = (settingsModalOpen: boolean) => {
    this.setState({ settingsModalOpen });
  };

  render() {
    const sharer = this.state.participants.find((p) => p.isScreenShare);
    const isSharingLocally = Boolean(
      this.localStreamToPublish || this.p2pRangeServer,
    );
    const playlist = this.state.playlist;
    const controls = (
      <Controls
        key={this.state.controlsTimestamp}
        video={this.state.roomMedia}
        paused={this.state.roomPaused}
        roomPlaybackRate={this.state.roomPlaybackRate}
        isLiveStream={this.state.isLiveStream}
        muted={this.Player().isMuted()}
        volume={this.Player().getVolume()}
        subtitled={this.Player().isSubtitled()}
        currentTime={this.getCurrentTime()}
        duration={this.getDuration()}
        disabled={!this.haveLock()}
        leaderTime={this.hasDuration() ? this.getLeaderTime() : undefined}
        isPauseDisabled={this.isPauseDisabled()}
        isSeekDisabled={this.isSeekDisabled()}
        playbackRate={this.Player().getPlaybackRate()}
        isYouTube={this.usingYoutube()}
        timeRanges={this.Player().getTimeRanges()}
        loop={this.state.roomLoop}
        roomSetLoop={this.roomSetLoop}
        roomTogglePlay={this.roomTogglePlay}
        roomSeek={this.roomSeek}
        roomSetPlaybackRate={this.roomSetPlaybackRate}
        localFullScreen={this.localFullScreen}
        localToggleMute={this.localToggleMute}
        localSubtitleModal={this.localSubtitleModal}
        localSetVolume={this.localSetVolume}
        localSeek={this.localSeek}
        localSetSubtitleMode={this.Player().setSubtitleMode}
        roomPlaylistPlay={this.roomPlaylistPlay}
        playlist={this.state.playlist}
        audioTracks={this.state.audioTracks}
        audioTrackId={this.state.audioTrackId}
        localSetAudioTrack={this.localSetAudioTrack}
        showConvert={
          isClientTranscodeSupported() && isDirectVideoUrl(this.state.roomMedia)
        }
        convertEnabled={this.state.convertEnabled}
        localSetConvert={this.setConvertEnabled}
      />
    );
    return (
      <React.Fragment>
        {this.state.isMultiSelectModalOpen && (
          <MultiStreamModal
            streams={this.state.fileSelection}
            setMedia={this.roomSetMedia}
            resetMultiSelect={this.resetMultiSelect}
          />
        )}
        {this.state.isVBrowserModalOpen && (
          <VBrowserModal
            closeModal={() => this.setState({ isVBrowserModalOpen: false })}
            startVBrowser={this.startVBrowser}
          />
        )}
        {this.state.isScreenShareModalOpen && (
          <ScreenShareModal
            closeModal={() => this.setState({ isScreenShareModalOpen: false })}
            startScreenShare={this.startScreenShare}
          />
        )}
        {this.state.isFileShareModalOpen && (
          <FileShareModal
            closeModal={() => this.setState({ isFileShareModalOpen: false })}
            startFileShare={this.startFileShare}
          />
        )}
        {this.state.isSubtitleModalOpen && (
          <SubtitleModal
            closeModal={() => this.setState({ isSubtitleModalOpen: false })}
            socket={this.socket}
            roomSubtitle={this.state.roomSubtitle}
            roomMedia={this.state.roomMedia}
            haveLock={this.haveLock}
            getMediaDisplayName={this.getMediaDisplayName}
            setSubtitleMode={this.Player().setSubtitleMode}
            getSubtitleMode={this.Player().getSubtitleMode}
          />
        )}
        {this.state.state === "starting" && (
          <Overlay className={styles.flexCenter}>
            <Title order={2}>Loading...</Title>
          </Overlay>
        )}
        {this.state.overlayMsg && <ErrorModal error={this.state.overlayMsg} />}
        {this.state.isErrorAuth && <PasswordModal roomId={this.state.roomId} />}
        <SettingsModal
          modalOpen={this.state.settingsModalOpen}
          setModalOpen={this.setSettingsModalOpen}
          roomLock={this.state.roomLock}
          setRoomLock={this.setRoomLock}
          socket={this.socket}
          roomId={this.state.roomId}
          isChatDisabled={this.state.isChatDisabled}
          setIsChatDisabled={this.setIsChatDisabled}
          owner={this.state.owner}
          setOwner={this.setOwner}
          vanity={this.state.vanity}
          setVanity={this.setVanity}
          inviteLink={this.state.inviteLink}
          password={this.state.password}
          setPassword={this.setPassword}
          clearChat={this.clearChat}
          roomTitle={this.state.roomTitle}
          setRoomTitle={this.setRoomTitle}
          roomDescription={this.state.roomDescription}
          setRoomDescription={this.setRoomDescription}
          roomTitleColor={this.state.roomTitleColor}
          setRoomTitleColor={this.setRoomTitleColor}
          mediaPath={this.state.mediaPath}
          setMediaPath={this.setMediaPath}
        />
        {this.state.errorMessage && (
          <Alert
            title="Error"
            color="red"
            style={{
              position: "fixed",
              bottom: "10px",
              right: "10px",
              zIndex: 1000,
            }}
          >
            {this.state.errorMessage}
          </Alert>
        )}
        {this.state.successMessage && (
          <Alert
            title="Success"
            color="green"
            style={{
              position: "fixed",
              bottom: "10px",
              right: "10px",
              zIndex: 1000,
            }}
          >
            {this.state.successMessage}
          </Alert>
        )}
        {this.state.warningMessage && (
          <Alert
            color="yellow"
            // header={this.state.warningMessage}
            style={{
              position: "fixed",
              top: "10px",
              left: "50%",
              transform: "translate(-50%, 0)",
              zIndex: 1000,
            }}
          >
            {this.state.warningMessage}
          </Alert>
        )}
        {!this.state.fullScreen && (
          <TopBar
            roomTitle={this.state.roomTitle}
            roomDescription={this.state.roomDescription}
            roomTitleColor={this.state.roomTitleColor}
          />
        )}
        {
          <div
            className={styles.mobileStack}
            style={{ margin: "0 8px", display: "flex", columnGap: "32px" }}
          >
            <div
              className={
                (this.state.fullScreen
                  ? styles.fullHeightColumnFullscreen
                  : styles.fullHeightColumn) +
                " " +
                styles.leftColumn
              }
            >
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  height: "100%",
                  position: "relative",
                  gap: "4px",
                }}
              >
                {!this.state.fullScreen && (
                  <React.Fragment>
                    <div className={styles.mobileStack}>
                      <ComboBox
                        roomSetMedia={this.roomSetMedia}
                        playlistAdd={this.roomPlaylistAdd}
                        roomMedia={this.state.roomMedia}
                        getMediaDisplayName={this.getMediaDisplayName}
                        mediaPath={this.state.mediaPath}
                        disabled={!this.haveLock()}
                      />
                    </div>
                    <div className={styles.mobileStack}>
                      {!isSharingLocally &&
                        !sharer &&
                        !this.playingVBrowser() && (
                          <Button
                            className={styles.shareButton}
                            color="blue"
                            disabled={!this.haveLock()}
                            onClick={() => {
                              this.setState({
                                isScreenShareModalOpen: true,
                              });
                            }}
                            leftSection={<IconScreenShare />}
                          >
                            Screenshare
                          </Button>
                        )}
                      {!isSharingLocally &&
                        !sharer &&
                        !this.playingVBrowser() && (
                          <Button
                            className={styles.shareButton}
                            disabled={!this.haveLock()}
                            color="green"
                            onClick={() => {
                              this.setState({
                                isVBrowserModalOpen: true,
                              });
                            }}
                            leftSection={<IconBrowser />}
                          >
                            VBrowser
                          </Button>
                        )}
                      {this.playingVBrowser() && (
                        <>
                          <Button
                            color="red"
                            disabled={!this.haveLock()}
                            onClick={this.stopVBrowser}
                            leftSection={<IconX />}
                          >
                            Stop VBrowser
                          </Button>
                          <Select
                            leftSection={<IconKeyboardFilled />}
                            value={this.state.controller}
                            placeholder="No controller"
                            clearable
                            onChange={this.changeController}
                            disabled={!this.haveLock()}
                            data={this.state.participants.map((p) => ({
                              label: this.state.nameMap[p.id] || p.id,
                              value: p.id,
                            }))}
                          ></Select>
                          <Select
                            leftSection={<IconUserScreen />}
                            disabled={!this.haveLock()}
                            value={this.state.vBrowserResolution}
                            onChange={(value) =>
                              this.setState({
                                vBrowserResolution: value!,
                              })
                            }
                            data={[
                              {
                                label: "1080p (Plus only)",
                                value: "1920x1080@30",
                                disabled: !this.state.isVBrowserLarge,
                              },
                              {
                                label: "720p",
                                value: "1280x720@30",
                              },
                              {
                                label: "576p",
                                value: "1024x576@60",
                              },
                              {
                                label: "486p",
                                value: "864x486@60",
                              },
                              {
                                label: "360p",
                                value: "640x360@60",
                              },
                            ]}
                          ></Select>
                          <Select
                            leftSection={<IconAntennaBars5 />}
                            disabled={!this.haveLock()}
                            value={this.state.vBrowserQuality}
                            onChange={(value) => {
                              this.setState({
                                vBrowserQuality: value!,
                              });
                            }}
                            data={[
                              {
                                label: "Eco (0.25x)",
                                value: "0.25",
                              },
                              {
                                label: "Low (0.5x)",
                                value: "0.5",
                              },
                              {
                                label: "Standard (1x)",
                                value: "1",
                              },
                              {
                                label: "High (1.5x)",
                                value: "1.5",
                              },
                              {
                                label: "Ultra (2x)",
                                value: "2",
                              },
                            ]}
                          ></Select>
                          {this.state.controller === this.state.myId && (
                            <Button
                              color={
                                this.state.vBrowserTouchControls
                                  ? "teal"
                                  : "grey"
                              }
                              onClick={() =>
                                this.setState({
                                  vBrowserTouchControls:
                                    !this.state.vBrowserTouchControls,
                                })
                              }
                              leftSection={<IconDeviceMobile />}
                            >
                              Touch Controls
                            </Button>
                          )}
                        </>
                      )}
                      {!isSharingLocally &&
                        !sharer &&
                        !this.playingVBrowser() && (
                          <Button
                            className={styles.shareButton}
                            color="violet"
                            disabled={!this.haveLock()}
                            onClick={() => {
                              this.setState({
                                isFileShareModalOpen: true,
                              });
                            }}
                            leftSection={<IconFile />}
                          >
                            File
                          </Button>
                        )}
                      {false && (
                        <SearchComponent
                          setMedia={this.roomSetMedia}
                          playlistAdd={this.roomPlaylistAdd}
                          type={"youtube"}
                          setShowMultiSelect={this.setMultiSelectModal}
                          setFileSelection={this.setFileSelection}
                          disabled={!this.haveLock()}
                        />
                      )}
                      {Boolean(this.context.streamPath) && (
                        <SearchComponent
                          setMedia={this.roomSetMedia}
                          playlistAdd={this.roomPlaylistAdd}
                          type={"stream"}
                          setShowMultiSelect={this.setMultiSelectModal}
                          setFileSelection={this.setFileSelection}
                          disabled={!this.haveLock()}
                        />
                      )}
                      <Menu>
                        <Menu.Target>
                          <Button
                            color="grey"
                            leftSection={<IconList />}
                            rightSection={
                              <Badge circle>{playlist.length}</Badge>
                            }
                            className={styles.shareButton}
                          >
                            Playlist
                          </Button>
                        </Menu.Target>
                        <Menu.Dropdown
                          style={{
                            overflowY:
                              playlist.length > 0 ? "scroll" : undefined,
                            maxHeight: 400,
                            maxWidth: isMobile() ? 400 : 600,
                          }}
                        >
                          {playlist.length === 0 && (
                            <Menu.Item disabled>
                              There are no items in the playlist.
                            </Menu.Item>
                          )}
                          {playlist.map(
                            (item: PlaylistVideo, index: number) => {
                              if (Boolean(item.img)) {
                                item.type = "youtube";
                              }
                              return (
                                <Menu.Item key={index}>
                                  <ChatVideoCard
                                    video={item}
                                    index={index}
                                    controls
                                    onPlay={this.roomPlaylistPlay}
                                    onPlayNext={(index) => {
                                      this.roomPlaylistMove(index, 0);
                                    }}
                                    onRemove={(index) => {
                                      this.roomPlaylistDelete(index);
                                    }}
                                    disabled={!this.haveLock()}
                                  />
                                </Menu.Item>
                              );
                            },
                          )}
                        </Menu.Dropdown>
                      </Menu>
                    </div>
                  </React.Fragment>
                )}
                <div style={{ flexGrow: 1, position: "relative" }}>
                  <div id="playerContainer" className={styles.playerContainer}>
                    {!this.state.isAutoPlayable && this.state.roomMedia && (
                      <Overlay className={styles.flexCenter}>
                        <Button
                          onClick={() => {
                            this.setState({ isAutoPlayable: true });
                            this.localSetMute(false);
                            this.localSetVolume(1);
                          }}
                          leftSection={<IconVolume />}
                          size="xl"
                        >
                          Unmute
                        </Button>
                      </Overlay>
                    )}
                    {(this.state.loading ||
                      !this.state.roomMedia ||
                      this.state.nonPlayableMedia) &&
                      !this.state.isLiveStream && (
                        <div
                          id="loader"
                          className={`${styles.videoContent} ${styles.flexCenter}`}
                        >
                          {this.state.loading && (
                            <div
                              className={styles.flexCenter}
                              style={{
                                flexDirection: "column",
                              }}
                            >
                              <Loader />
                              <div>
                                {this.playingVBrowser()
                                  ? this.state.vBrowserQueueStatus &&
                                    this.state.vBrowserQueueStatus.position > 1
                                    ? `Waiting in virtual browser queue (position ${this.state.vBrowserQueueStatus.position} of ${this.state.vBrowserQueueStatus.queueLength})...`
                                    : "Launching virtual browser. This can take up to a minute."
                                  : ""}
                              </div>
                            </div>
                          )}
                          {!this.state.loading && !this.state.roomMedia && (
                            <Alert
                              color="yellow"
                              title="You're not watching anything!"
                            >
                              Pick something to watch above.
                            </Alert>
                          )}
                          {!this.state.loading &&
                            this.state.nonPlayableMedia && (
                              <Alert
                                color="red"
                                title="It doesn't look like this is a media file!"
                              >
                                Maybe you meant to launch a VBrowser if you're
                                trying to visit a web page?
                              </Alert>
                            )}
                        </div>
                      )}
                    <iframe
                      style={{
                        display:
                          this.usingYoutube() && !this.state.loading
                            ? "block"
                            : "none",
                      }}
                      title="YouTube"
                      id="leftYt"
                      className={styles.videoContent}
                      allowFullScreen
                      frameBorder="0"
                      allow="autoplay; encrypted-media"
                      src="https://www.youtube.com/embed/?enablejsapi=1&controls=0&rel=0"
                    />
                    {this.playingVBrowser() &&
                    this.getVBrowserPass() &&
                    this.getVBrowserHost() ? (
                      <VBrowser
                        username={this.state.myId}
                        password={this.getVBrowserPass()}
                        hostname={this.getVBrowserHost()}
                        controlling={this.state.controller === this.state.myId}
                        resolution={this.state.vBrowserResolution}
                        quality={this.state.vBrowserQuality}
                        doPlay={this.localPlay}
                        setResolution={(data: string) =>
                          this.setState({ vBrowserResolution: data })
                        }
                        setQuality={(data: string) => {
                          this.setState({ vBrowserQuality: data });
                        }}
                        isMobile={isMobile()}
                        showTouchControls={this.state.vBrowserTouchControls}
                      />
                    ) : (
                      <video
                        style={{
                          display:
                            (this.usingNative() && !this.state.loading) ||
                            this.state.fullScreen
                              ? "block"
                              : "none",
                          width: "100%",
                          maxHeight: VIDEO_MAX_HEIGHT_CSS,
                        }}
                        id="leftVideo"
                        onEnded={(e) => this.onVideoEnded(e.currentTarget.src)}
                        playsInline
                        onClick={this.roomTogglePlay}
                      ></video>
                    )}
                    <div
                      style={{
                        color: softWhite,
                        fontWeight: 400,
                        fontSize: 10,
                        lineHeight: "8px",
                        position: "absolute",
                        bottom: 0,
                        right: 0,
                        zIndex: 1,
                      }}
                    >
                      {[
                        Boolean(this.state.total) &&
                          Math.min(
                            (this.state.downloaded / this.state.total) * 100,
                            100,
                          ).toFixed(2) + "% downloaded",
                        Boolean(this.state.total) &&
                          formatSpeed(this.state.speed),
                        Boolean(this.state.total) &&
                          this.state.connections + " connections",
                        this.state.convertProgress !== undefined &&
                          (this.state.convertProgress * 100).toFixed(1) +
                            "% converted",
                      ]
                        .filter(Boolean)
                        .join(" - ")}
                    </div>
                  </div>
                </div>
                {this.state.roomMedia && controls}
                {!isMobile() && (
                  <div className={styles.expandButton}>
                    <ActionIcon
                      onClick={() => {
                        const newVal = !this.state.showChatColumn;
                        this.setState({
                          showChatColumn: newVal,
                        });
                        window.localStorage.setItem(
                          "watchparty-showchatcolumn",
                          Number(newVal).toString(),
                        );
                      }}
                    >
                      {this.state.showChatColumn ? (
                        <IconChevronRight size={16} />
                      ) : (
                        <IconChevronLeft size={16} />
                      )}
                    </ActionIcon>
                  </div>
                )}
              </div>
            </div>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                position: "relative",
                width: this.state.showChatColumn ? 400 : 0,
                maxWidth: 400,
                overflow: "hidden",
                gap: "4px",
              }}
              className={`${
                (this.state.fullScreen
                  ? styles.fullHeightColumnFullscreen
                  : styles.fullHeightColumn) +
                " " +
                styles.rightColumn
              }`}
            >
              <div style={{ display: "flex", width: "100%", gap: "4px" }}>
                <TextInput
                  // description="Name"
                  style={{
                    visibility: this.state.showChatColumn
                      ? undefined
                      : "hidden",
                    flexGrow: 1,
                  }}
                  value={this.state.myName}
                  onChange={(e) => {
                    this.updateName(e.target.value);
                  }}
                  onFocus={(e) => e.target.select()}
                  leftSection={<IconUser />}
                  rightSectionWidth={70}
                  rightSection={
                    <Button
                      size="compact-xs"
                      onClick={async () =>
                        this.updateName(await generateName())
                      }
                    >
                      Random
                    </Button>
                  }
                />
                <InviteButton />
              </div>
              <div style={{ display: "flex", gap: "4px" }}>
                <Button
                  color="grey"
                  onClick={() =>
                    this.setState({
                      showPeopleColumn: !this.state.showPeopleColumn,
                    })
                  }
                  fullWidth
                  leftSection={<IconUsersGroup />}
                  rightSection={
                    <Badge circle>{this.state.participants.length}</Badge>
                  }
                >
                  People
                </Button>
                <Button
                  color="grey"
                  title="Settings"
                  fullWidth
                  onClick={() => {
                    this.setSettingsModalOpen(true);
                  }}
                  leftSection={<IconSettings />}
                >
                  Settings
                </Button>
              </div>
              {this.state.state === "connected" && (
                <div
                  style={{
                    position: "absolute",
                    background: "rgba(10, 10, 10, 0.6)",
                    zIndex: 200,
                    left: 0,
                    top: 76,
                    height: this.state.showPeopleColumn
                      ? "calc(100% - 120px)"
                      : "0%",
                    width: "100%",
                    overflowY: "auto",
                    // visibility: this.state.showPeopleColumn ? 'visible' : 'hidden',
                    transition: "height ease-out 0.5s",
                  }}
                >
                  <VideoChat
                    socket={this.socket}
                    clientId={this.state.myId}
                    participants={this.state.participants}
                    nameMap={this.state.nameMap}
                    pictureMap={this.state.pictureMap}
                    tsMap={this.state.tsMap}
                    rosterUpdateTS={this.state.rosterUpdateTS}
                    owner={this.state.owner}
                    getLeaderTime={this.getLeaderTime}
                  />
                </div>
              )}
              <Chat
                chat={this.state.chat}
                clientId={this.state.myId}
                nameMap={this.state.nameMap}
                pictureMap={this.state.pictureMap}
                socket={this.socket}
                scrollTimestamp={this.state.scrollTimestamp}
                getMediaDisplayName={this.getMediaDisplayName}
                isChatDisabled={this.state.isChatDisabled}
                owner={this.state.owner}
                ref={this.chatRef}
                hide={!this.state.showChatColumn}
              />
            </div>
          </div>
        }
      </React.Fragment>
    );
  }
}
