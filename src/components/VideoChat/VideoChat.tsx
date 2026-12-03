import React from "react";
import {
  ActionIcon,
  Button,
  Popover,
  Select,
  Slider,
  Stack,
  Text,
  Tooltip,
} from "@mantine/core";
import { Socket } from "socket.io-client";

import {
  formatTimestamp,
  getOrCreateClientId,
  getColorForStringHex,
  getDefaultPicture,
  getIceServers,
  softWhite,
} from "../../utils/utils";
import { UserMenu } from "../UserMenu/UserMenu";
import { MetadataContext } from "../../MetadataContext";
import {
  IconDotsVertical,
  IconMicrophone,
  IconMicrophoneOff,
  IconScreenShare,
  IconSettings,
  IconVideo,
  IconVideoOff,
  IconVolume,
  IconVolumeOff,
  IconX,
} from "@tabler/icons-react";

const AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

const VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 480, max: 640 },
  height: { ideal: 360, max: 480 },
  frameRate: { ideal: 24, max: 30 },
};

const MAX_VIDEO_BITRATE = 450_000;
const SPEAKING_THRESHOLD = 0.025;
const SPEAKING_POLL_MS = 150;

interface VideoChatProps {
  socket: Socket;
  participants: User[];
  pictureMap: StringDict;
  nameMap: StringDict;
  tsMap: NumberDict;
  rosterUpdateTS: Number;
  hide?: boolean;
  owner: string | undefined;
  getLeaderTime: () => number;
}

interface VideoChatState {
  inCall: boolean;
  audioDevices: MediaDeviceInfo[];
  videoDevices: MediaDeviceInfo[];
  outputDevices: MediaDeviceInfo[];
  selectedAudioId: string | null;
  selectedVideoId: string | null;
  selectedOutputId: string | null;
  peerVolumes: Record<string, number>;
  peerLocalMuted: Record<string, boolean>;
  speakingIds: Record<string, boolean>;
}

interface AnalyserEntry {
  streamId: string;
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  data: Uint8Array<ArrayBuffer>;
}

export class VideoChat extends React.Component<VideoChatProps, VideoChatState> {
  static contextType = MetadataContext;
  declare context: React.ContextType<typeof MetadataContext>;

  socket = this.props.socket;

  private remoteStreams = new Map<string, MediaStream>();
  private pendingIceCandidates = new Map<string, RTCIceCandidateInit[]>();
  private peerSignalQueues = new Map<string, Promise<void>>();
  private audioContext: AudioContext | null = null;
  private analysers = new Map<string, AnalyserEntry>();
  private speakingInterval: number | null = null;

  state: VideoChatState = {
    inCall: Boolean(window.watchparty.ourStream),
    audioDevices: [],
    videoDevices: [],
    outputDevices: [],
    selectedAudioId: null,
    selectedVideoId: null,
    selectedOutputId: null,
    peerVolumes: {},
    peerLocalMuted: {},
    speakingIds: {},
  };

  componentDidMount() {
    this.socket.on("signal", this.handleSignal);
    navigator.mediaDevices?.addEventListener?.(
      "devicechange",
      this.refreshDevices,
    );
  }

  componentWillUnmount() {
    this.socket.off("signal", this.handleSignal);
    navigator.mediaDevices?.removeEventListener?.(
      "devicechange",
      this.refreshDevices,
    );
    if (window.watchparty.ourStream) {
      this.stopWebRTC();
    } else {
      this.teardownAudioMonitor();
    }
  }

  componentDidUpdate(prevProps: VideoChatProps) {
    if (this.props.rosterUpdateTS !== prevProps.rosterUpdateTS) {
      void this.updateWebRTC();
    }
  }

  private emitUserMute = () => {
    this.socket.emit("CMD:userMute", {
      isMuted: !this.getAudioWebRTC(),
      isVideoMuted: !this.getVideoWebRTC(),
    });
  };

  private refreshDevices = async () => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const audioDevices = devices.filter((d) => d.kind === "audioinput");
      const videoDevices = devices.filter((d) => d.kind === "videoinput");
      const outputDevices = devices.filter((d) => d.kind === "audiooutput");
      const ourStream = window.watchparty.ourStream;
      const activeAudioId =
        ourStream?.getAudioTracks()[0]?.getSettings().deviceId ?? null;
      const activeVideoId =
        ourStream?.getVideoTracks()[0]?.getSettings().deviceId ?? null;
      this.setState((prev) => ({
        audioDevices,
        videoDevices,
        outputDevices,
        selectedAudioId: activeAudioId || prev.selectedAudioId,
        selectedVideoId: activeVideoId || prev.selectedVideoId,
      }));
    } catch (e) {
      console.warn("[VideoChat] enumerateDevices failed:", e);
    }
  };

  private capVideoBitrate = async (sender: RTCRtpSender) => {
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = MAX_VIDEO_BITRATE;
      await sender.setParameters(params);
    } catch {
      // Some browsers restrict setParameters before negotiation completes
    }
  };

  private applyPeerAudioSettings = (id: string, el?: HTMLVideoElement) => {
    const videoEl = el ?? window.watchparty.videoRefs[id];
    if (!videoEl) {
      return;
    }
    const selfId = getOrCreateClientId();
    if (id === selfId) {
      videoEl.muted = true;
      return;
    }
    const localMuted = Boolean(this.state.peerLocalMuted[id]);
    const volume = this.state.peerVolumes[id] ?? 1;
    videoEl.muted = localMuted;
    videoEl.volume = Math.max(0, Math.min(1, volume));
    if (
      this.state.selectedOutputId &&
      typeof (videoEl as any).setSinkId === "function"
    ) {
      void (videoEl as any)
        .setSinkId(this.state.selectedOutputId)
        .catch(() => {});
    }
  };

  private attachStreamToElement = (id: string, stream: MediaStream) => {
    const el = window.watchparty.videoRefs[id];
    if (el && el.srcObject !== stream) {
      el.srcObject = stream;
    }
    this.applyPeerAudioSettings(id, el);
  };

  private startAudioMonitor = () => {
    if (this.speakingInterval !== null) {
      return;
    }
    this.speakingInterval = window.setInterval(() => {
      const nextSpeaking: Record<string, boolean> = {};
      const selfId = getOrCreateClientId();
      for (const [id, entry] of this.analysers.entries()) {
        if (id === selfId && !this.getAudioWebRTC()) {
          continue;
        }
        entry.analyser.getByteTimeDomainData(entry.data);
        let sumSq = 0;
        for (let i = 0; i < entry.data.length; i++) {
          const v = (entry.data[i] - 128) / 128;
          sumSq += v * v;
        }
        const rms = Math.sqrt(sumSq / entry.data.length);
        if (rms > SPEAKING_THRESHOLD) {
          nextSpeaking[id] = true;
        }
      }
      const prev = this.state.speakingIds;
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(nextSpeaking);
      const changed =
        prevKeys.length !== nextKeys.length ||
        nextKeys.some((k) => !prev[k]);
      if (changed) {
        this.setState({ speakingIds: nextSpeaking });
      }
    }, SPEAKING_POLL_MS);
  };

  private trackAudioForSpeaking = (id: string, stream: MediaStream) => {
    if (stream.getAudioTracks().length === 0) {
      this.untrackAudioForSpeaking(id);
      return;
    }
    const existing = this.analysers.get(id);
    if (existing && existing.streamId === stream.id) {
      return;
    }
    this.untrackAudioForSpeaking(id);
    try {
      if (!this.audioContext || this.audioContext.state === "closed") {
        const AudioCtx =
          window.AudioContext || (window as any).webkitAudioContext;
        if (!AudioCtx) {
          return;
        }
        this.audioContext = new AudioCtx();
      }
      if (this.audioContext.state === "suspended") {
        void this.audioContext.resume().catch(() => {});
      }
      const source = this.audioContext.createMediaStreamSource(stream);
      const analyser = this.audioContext.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const data = new Uint8Array(new ArrayBuffer(analyser.fftSize));
      this.analysers.set(id, {
        streamId: stream.id,
        source,
        analyser,
        data,
      });
      this.startAudioMonitor();
    } catch {
      // AudioContext unavailable or stream has no audio
    }
  };

  private untrackAudioForSpeaking = (id: string) => {
    const existing = this.analysers.get(id);
    if (existing) {
      try {
        existing.source.disconnect();
        existing.analyser.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      this.analysers.delete(id);
    }
  };

  private teardownAudioMonitor = () => {
    if (this.speakingInterval !== null) {
      window.clearInterval(this.speakingInterval);
      this.speakingInterval = null;
    }
    for (const id of Array.from(this.analysers.keys())) {
      this.untrackAudioForSpeaking(id);
    }
    if (this.audioContext && this.audioContext.state !== "closed") {
      void this.audioContext.close().catch(() => {});
    }
    this.audioContext = null;
  };

  private enqueuePeerSignal = (peerId: string, task: () => Promise<void>) => {
    const prev = this.peerSignalQueues.get(peerId) ?? Promise.resolve();
    const next = prev
      .then(task)
      .catch((err) => {
        console.warn("[VideoChat] signal error for", peerId, err);
      });
    this.peerSignalQueues.set(peerId, next);
  };

  private flushPendingIce = async (peerId: string, pc: RTCPeerConnection) => {
    const queued = this.pendingIceCandidates.get(peerId);
    if (!queued || queued.length === 0) {
      return;
    }
    this.pendingIceCandidates.delete(peerId);
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (e) {
        console.warn("[VideoChat] addIceCandidate failed:", e);
      }
    }
  };

  private ensurePeerConnection = async (
    id: string,
    cachedIceServers?: RTCIceServer[],
  ): Promise<RTCPeerConnection | null> => {
    const ourStream = window.watchparty.ourStream;
    if (!ourStream) {
      return null;
    }
    const videoPCs = window.watchparty.videoPCs;
    const existing = videoPCs[id];
    if (
      existing &&
      existing.connectionState !== "failed" &&
      existing.connectionState !== "closed"
    ) {
      return existing;
    }
    if (existing) {
      existing.close();
      delete videoPCs[id];
    }

    const iceServers = cachedIceServers ?? (await getIceServers());
    if (!window.watchparty.ourStream) {
      return null;
    }
    // Re-check after await in case another call created it concurrently
    if (videoPCs[id]) {
      return videoPCs[id];
    }

    const selfId = getOrCreateClientId();
    const isOfferer = selfId < id;
    const pc = new RTCPeerConnection({ iceServers });
    videoPCs[id] = pc;

    if (isOfferer) {
      const currentStream = window.watchparty.ourStream;
      const audioTrack = currentStream.getAudioTracks()[0] ?? null;
      const videoTrack = currentStream.getVideoTracks()[0] ?? null;

      pc.addTransceiver(audioTrack ?? "audio", {
        direction: "sendrecv",
        streams: [currentStream],
      });
      const videoTransceiver = pc.addTransceiver(videoTrack ?? "video", {
        direction: "sendrecv",
        streams: [currentStream],
      });
      if (videoTrack) {
        void this.capVideoBitrate(videoTransceiver.sender);
      }
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignal(id, { ice: event.candidate });
      }
    };

    pc.ontrack = (event: RTCTrackEvent) => {
      let stream = this.remoteStreams.get(id);
      if (event.streams[0]) {
        stream = event.streams[0];
      } else {
        if (!stream) {
          stream = new MediaStream();
        }
        if (!stream.getTracks().includes(event.track)) {
          stream.addTrack(event.track);
        }
      }
      this.remoteStreams.set(id, stream);
      this.attachStreamToElement(id, stream);
      if (event.track.kind === "audio") {
        this.trackAudioForSpeaking(id, stream);
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === "failed") {
        if (isOfferer && pc.signalingState === "stable") {
          void this.sendOffer(id, pc, true);
        } else if (pc.connectionState === "failed") {
          pc.close();
          if (videoPCs[id] === pc) {
            delete videoPCs[id];
          }
          void this.updateWebRTC();
        }
      }
    };

    if (isOfferer) {
      pc.onnegotiationneeded = () => {
        this.enqueuePeerSignal(id, async () => {
          if (videoPCs[id] !== pc || pc.signalingState !== "stable") {
            return;
          }
          await this.sendOffer(id, pc, false);
        });
      };
    }

    return pc;
  };

  private sendOffer = async (
    id: string,
    pc: RTCPeerConnection,
    iceRestart: boolean,
  ) => {
    try {
      const offer = await pc.createOffer(
        iceRestart ? { iceRestart: true } : undefined,
      );
      if (pc.signalingState !== "stable") {
        return;
      }
      await pc.setLocalDescription(offer);
      this.sendSignal(id, { sdp: pc.localDescription });
    } catch (e) {
      console.warn("[VideoChat] createOffer failed:", e);
    }
  };

  handleSignal = (data: any) => {
    const msg = data?.msg;
    const from = data?.from as string | undefined;
    if (!msg || !from || !window.watchparty.ourStream) {
      return;
    }

    this.enqueuePeerSignal(from, async () => {
      if (!window.watchparty.ourStream) {
        return;
      }
      const pc = await this.ensurePeerConnection(from);
      if (!pc) {
        return;
      }

      if (msg.ice !== undefined) {
        if (pc.remoteDescription && pc.remoteDescription.type) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(msg.ice));
          } catch (e) {
            console.warn("[VideoChat] addIceCandidate failed:", e);
          }
        } else {
          const queue = this.pendingIceCandidates.get(from) ?? [];
          queue.push(msg.ice);
          this.pendingIceCandidates.set(from, queue);
        }
      } else if (msg.sdp && msg.sdp.type === "offer") {
        const selfId = getOrCreateClientId();
        const isPolite = selfId > from;
        if (pc.signalingState !== "stable") {
          if (!isPolite) {
            // Impolite peer ignores colliding offer
            return;
          }
          await pc.setLocalDescription({ type: "rollback" });
        }
        await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        await this.flushPendingIce(from, pc);

        // Attach our local tracks to the transceivers created by the remote offer
        const currentStream = window.watchparty.ourStream;
        if (currentStream) {
          const audioTrack = currentStream.getAudioTracks()[0] ?? null;
          const videoTrack = currentStream.getVideoTracks()[0] ?? null;
          for (const t of pc.getTransceivers()) {
            const kind = t.receiver.track?.kind;
            if (kind === "audio") {
              t.direction = "sendrecv";
              if (t.sender.track !== audioTrack) {
                await t.sender.replaceTrack(audioTrack);
              }
              t.sender.setStreams?.(currentStream);
            } else if (kind === "video") {
              t.direction = "sendrecv";
              if (t.sender.track !== videoTrack) {
                await t.sender.replaceTrack(videoTrack);
              }
              t.sender.setStreams?.(currentStream);
            }
          }
        }

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.sendSignal(from, { sdp: pc.localDescription });
        // Re-apply video bitrate cap once negotiated
        const videoSender = pc
          .getSenders()
          .find((s) => s.track?.kind === "video");
        if (videoSender) {
          void this.capVideoBitrate(videoSender);
        }
      } else if (msg.sdp && msg.sdp.type === "answer") {
        if (pc.signalingState !== "have-local-offer") {
          return;
        }
        await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        await this.flushPendingIce(from, pc);
        const videoSender = pc
          .getSenders()
          .find((s) => s.track?.kind === "video");
        if (videoSender) {
          void this.capVideoBitrate(videoSender);
        }
      }
    });
  };

  setupWebRTC = async (withVideo = true) => {
    let stream = new MediaStream();

    const audioReq: MediaTrackConstraints = this.state.selectedAudioId
      ? { ...AUDIO_CONSTRAINTS, deviceId: { ideal: this.state.selectedAudioId } }
      : AUDIO_CONSTRAINTS;
    const videoReq: MediaTrackConstraints = this.state.selectedVideoId
      ? { ...VIDEO_CONSTRAINTS, deviceId: { ideal: this.state.selectedVideoId } }
      : VIDEO_CONSTRAINTS;

    if (withVideo) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: audioReq,
          video: videoReq,
        });
      } catch (e) {
        console.warn("[VideoChat] audio+video getUserMedia failed:", e);
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: audioReq,
            video: false,
          });
        } catch (e2) {
          console.warn("[VideoChat] audio-only getUserMedia failed:", e2);
        }
      }
    } else {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: audioReq,
          video: false,
        });
      } catch (e) {
        console.warn("[VideoChat] voice-only getUserMedia failed:", e);
      }
    }

    // Pre-fetch ephemeral TURN credentials while setting up media
    void getIceServers();
    window.watchparty.ourStream = stream;

    const selfId = getOrCreateClientId();
    this.trackAudioForSpeaking(selfId, stream);
    this.setState({ inCall: true }, () => {
      this.attachStreamToElement(selfId, stream);
    });

    void this.refreshDevices();
    this.socket.emit("CMD:joinVideo");
    this.emitUserMute();
    void this.updateWebRTC();
  };

  stopWebRTC = () => {
    const ourStream = window.watchparty.ourStream;
    const videoPCs = window.watchparty.videoPCs;
    ourStream?.getTracks().forEach((track) => {
      track.stop();
    });
    window.watchparty.ourStream = undefined;
    Object.keys(videoPCs).forEach((key) => {
      videoPCs[key].close();
      delete videoPCs[key];
    });
    this.remoteStreams.clear();
    this.pendingIceCandidates.clear();
    this.peerSignalQueues.clear();
    this.teardownAudioMonitor();
    this.setState({ inCall: false, speakingIds: {} });
    this.socket.emit("CMD:leaveVideo");
  };

  private replaceTrackOnAllPeers = async (
    kind: "audio" | "video",
    newTrack: MediaStreamTrack | null,
  ) => {
    const videoPCs = window.watchparty.videoPCs;
    const tasks = Object.values(videoPCs).map(async (pc) => {
      const transceiver = pc
        .getTransceivers()
        .find(
          (t) =>
            t.sender.track?.kind === kind || t.receiver.track?.kind === kind,
        );
      if (transceiver) {
        await transceiver.sender.replaceTrack(newTrack);
        if (kind === "video" && newTrack) {
          void this.capVideoBitrate(transceiver.sender);
        }
      }
    });
    await Promise.allSettled(tasks);
  };

  toggleVideoWebRTC = async () => {
    const ourStream = window.watchparty.ourStream;
    if (!ourStream) {
      return;
    }
    const existingTrack = ourStream.getVideoTracks()[0];
    if (existingTrack && existingTrack.readyState === "live" && existingTrack.enabled) {
      // Stop the camera track so the hardware LED turns off and no black frames are sent
      existingTrack.stop();
      ourStream.removeTrack(existingTrack);
      await this.replaceTrackOnAllPeers("video", null);
    } else {
      try {
        const videoReq: MediaTrackConstraints = this.state.selectedVideoId
          ? {
              ...VIDEO_CONSTRAINTS,
              deviceId: { exact: this.state.selectedVideoId },
            }
          : VIDEO_CONSTRAINTS;
        const camStream = await navigator.mediaDevices.getUserMedia({
          video: videoReq,
          audio: false,
        });
        const newTrack = camStream.getVideoTracks()[0];
        if (newTrack) {
          if (existingTrack) {
            existingTrack.stop();
            ourStream.removeTrack(existingTrack);
          }
          ourStream.addTrack(newTrack);
          await this.replaceTrackOnAllPeers("video", newTrack);
          const selfId = getOrCreateClientId();
          this.attachStreamToElement(selfId, ourStream);
          void this.refreshDevices();
        }
      } catch (e) {
        console.warn("[VideoChat] unable to enable camera:", e);
      }
    }
    this.emitUserMute();
    this.forceUpdate();
  };

  getVideoWebRTC = () => {
    const ourStream = window.watchparty.ourStream;
    const track = ourStream?.getVideoTracks()[0];
    return Boolean(track && track.readyState === "live" && track.enabled);
  };

  toggleAudioWebRTC = () => {
    const ourStream = window.watchparty.ourStream;
    const track = ourStream?.getAudioTracks()[0];
    if (track) {
      track.enabled = !track.enabled;
    }
    this.emitUserMute();
    this.forceUpdate();
  };

  getAudioWebRTC = () => {
    const ourStream = window.watchparty.ourStream;
    const track = ourStream?.getAudioTracks()[0];
    return Boolean(track && track.readyState === "live" && track.enabled);
  };

  private switchAudioDevice = async (deviceId: string | null) => {
    if (!deviceId || !window.watchparty.ourStream) {
      return;
    }
    try {
      const wasMuted = !this.getAudioWebRTC();
      const newStream = await navigator.mediaDevices.getUserMedia({
        audio: { ...AUDIO_CONSTRAINTS, deviceId: { exact: deviceId } },
        video: false,
      });
      const newTrack = newStream.getAudioTracks()[0];
      if (!newTrack) {
        return;
      }
      newTrack.enabled = !wasMuted;
      const ourStream = window.watchparty.ourStream;
      ourStream.getAudioTracks().forEach((t) => {
        t.stop();
        ourStream.removeTrack(t);
      });
      ourStream.addTrack(newTrack);
      await this.replaceTrackOnAllPeers("audio", newTrack);
      const selfId = getOrCreateClientId();
      this.untrackAudioForSpeaking(selfId);
      this.trackAudioForSpeaking(selfId, ourStream);
      this.setState({ selectedAudioId: deviceId });
    } catch (e) {
      console.warn("[VideoChat] switchAudioDevice failed:", e);
    }
  };

  private switchVideoDevice = async (deviceId: string | null) => {
    if (!deviceId) {
      return;
    }
    this.setState({ selectedVideoId: deviceId });
    const ourStream = window.watchparty.ourStream;
    if (!ourStream || !this.getVideoWebRTC()) {
      return;
    }
    try {
      const newStream = await navigator.mediaDevices.getUserMedia({
        video: { ...VIDEO_CONSTRAINTS, deviceId: { exact: deviceId } },
        audio: false,
      });
      const newTrack = newStream.getVideoTracks()[0];
      if (!newTrack) {
        return;
      }
      ourStream.getVideoTracks().forEach((t) => {
        t.stop();
        ourStream.removeTrack(t);
      });
      ourStream.addTrack(newTrack);
      await this.replaceTrackOnAllPeers("video", newTrack);
      const selfId = getOrCreateClientId();
      this.attachStreamToElement(selfId, ourStream);
    } catch (e) {
      console.warn("[VideoChat] switchVideoDevice failed:", e);
    }
  };

  private switchOutputDevice = async (deviceId: string | null) => {
    if (!deviceId) {
      return;
    }
    this.setState({ selectedOutputId: deviceId });
    const selfId = getOrCreateClientId();
    for (const [id, el] of Object.entries(window.watchparty.videoRefs)) {
      if (id !== selfId && el && typeof (el as any).setSinkId === "function") {
        void (el as any).setSinkId(deviceId).catch(() => {});
      }
    }
  };

  private setPeerVolume = (id: string, volume: number) => {
    this.setState(
      (prev) => ({
        peerVolumes: { ...prev.peerVolumes, [id]: volume },
        peerLocalMuted: { ...prev.peerLocalMuted, [id]: volume === 0 },
      }),
      () => this.applyPeerAudioSettings(id),
    );
  };

  private togglePeerLocalMute = (id: string) => {
    this.setState(
      (prev) => ({
        peerLocalMuted: {
          ...prev.peerLocalMuted,
          [id]: !prev.peerLocalMuted[id],
        },
      }),
      () => this.applyPeerAudioSettings(id),
    );
  };

  updateWebRTC = async () => {
    if (!window.watchparty.ourStream) {
      return;
    }
    const rtcIceServers = await getIceServers();
    const ourStream = window.watchparty.ourStream;
    if (!ourStream) {
      return;
    }
    const videoPCs = window.watchparty.videoPCs;
    const selfId = getOrCreateClientId();

    // Close connections for users who left video chat or disconnected
    const activeIds = new Set(
      this.props.participants.filter((p) => p.isVideoChat).map((p) => p.id),
    );
    Object.entries(videoPCs).forEach(([key, pc]) => {
      if (!activeIds.has(key)) {
        pc.close();
        delete videoPCs[key];
        this.remoteStreams.delete(key);
        this.pendingIceCandidates.delete(key);
        this.peerSignalQueues.delete(key);
        this.untrackAudioForSpeaking(key);
      }
    });

    for (const user of this.props.participants) {
      const id = user.id;
      if (!user.isVideoChat) {
        continue;
      }
      if (id === selfId) {
        this.attachStreamToElement(selfId, ourStream);
        continue;
      }
      if (!videoPCs[id]) {
        await this.ensurePeerConnection(id, rtcIceServers);
      }
    }
  };

  sendSignal = (to: string, data: any) => {
    this.socket.emit("signal", { to, msg: data });
  };

  render() {
    const { participants, pictureMap, nameMap, tsMap, socket, owner } =
      this.props;
    const ourStream = window.watchparty.ourStream;
    const videoRefs = window.watchparty.videoRefs;
    const videoChatSize = participants.length > 2 ? 180 : 250;
    const videoChatContentStyle: React.CSSProperties = {
      height: videoChatSize,
      width: videoChatSize,
      objectFit: "cover",
      position: "relative",
      display: "block",
    };
    const selfId = getOrCreateClientId();
    const supportsSinkId =
      typeof HTMLMediaElement !== "undefined" &&
      typeof (HTMLMediaElement.prototype as any).setSinkId === "function";

    return (
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "center",
          gap: "4px",
          padding: "4px",
        }}
      >
        {participants.map((p) => {
          const isSelf = p.id === selfId;
          const isSpeaking = Boolean(this.state.speakingIds[p.id]);
          const showVideo =
            Boolean(ourStream && p.isVideoChat) &&
            (isSelf ? this.getVideoWebRTC() : !p.isVideoMuted);
          const peerVolume = this.state.peerVolumes[p.id] ?? 1;
          const peerMuted = Boolean(this.state.peerLocalMuted[p.id]);

          return (
            <div key={p.id}>
              <div
                style={{
                  position: "relative",
                  borderRadius: "4px",
                  overflow: "hidden",
                  boxShadow: isSpeaking
                    ? "0 0 0 2px #40c057"
                    : "0 0 0 1px rgba(255,255,255,0.08)",
                  transition: "box-shadow 120ms ease",
                }}
              >
                <div>
                  <UserMenu
                    displayName={nameMap[p.id] || p.id}
                    disabled={
                      !Boolean(owner && owner === this.context.user?.uid)
                    }
                    socket={socket}
                    userToManage={p.id}
                    trigger={
                      <IconDotsVertical
                        style={{
                          position: "absolute",
                          right: 0,
                          top: 0,
                          cursor: "pointer",
                          zIndex: 2,
                          visibility: Boolean(
                            owner && owner === this.context.user?.uid,
                          )
                            ? "visible"
                            : "hidden",
                        }}
                      />
                    }
                  />
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "center",
                      alignItems: "center",
                      gap: "4px",
                      position: "absolute",
                      top: 2,
                      left: 2,
                      zIndex: 2,
                    }}
                  >
                    {!ourStream && isSelf && (
                      <>
                        <Tooltip label="Join with camera & mic">
                          <Button
                            size="compact-xs"
                            color="purple"
                            onClick={() => this.setupWebRTC(true)}
                            leftSection={<IconVideo size={14} />}
                          >
                            Video
                          </Button>
                        </Tooltip>
                        <Tooltip label="Join voice only">
                          <Button
                            size="compact-xs"
                            color="indigo"
                            onClick={() => this.setupWebRTC(false)}
                            leftSection={<IconMicrophone size={14} />}
                          >
                            Voice
                          </Button>
                        </Tooltip>
                      </>
                    )}
                    {ourStream && isSelf && (
                      <>
                        <Button
                          size="compact-xs"
                          color="red"
                          onClick={this.stopWebRTC}
                          leftSection={<IconX size={14} />}
                        >
                          Leave
                        </Button>
                        <Tooltip
                          label={
                            this.getVideoWebRTC()
                              ? "Turn camera off"
                              : "Turn camera on"
                          }
                        >
                          <ActionIcon
                            size="sm"
                            color={this.getVideoWebRTC() ? "green" : "red"}
                            onClick={this.toggleVideoWebRTC}
                          >
                            {this.getVideoWebRTC() ? (
                              <IconVideo size={16} />
                            ) : (
                              <IconVideoOff size={16} />
                            )}
                          </ActionIcon>
                        </Tooltip>
                        <Tooltip
                          label={
                            this.getAudioWebRTC()
                              ? "Mute microphone"
                              : "Unmute microphone"
                          }
                        >
                          <ActionIcon
                            size="sm"
                            color={this.getAudioWebRTC() ? "green" : "red"}
                            onClick={this.toggleAudioWebRTC}
                          >
                            {this.getAudioWebRTC() ? (
                              <IconMicrophone size={16} />
                            ) : (
                              <IconMicrophoneOff size={16} />
                            )}
                          </ActionIcon>
                        </Tooltip>
                        <Popover
                          width={240}
                          position="bottom-start"
                          withArrow
                          shadow="md"
                          onOpen={this.refreshDevices}
                        >
                          <Popover.Target>
                            <Tooltip label="Audio & video devices">
                              <ActionIcon size="sm" variant="filled" color="dark">
                                <IconSettings size={16} />
                              </ActionIcon>
                            </Tooltip>
                          </Popover.Target>
                          <Popover.Dropdown>
                            <Stack gap="xs">
                              {this.state.audioDevices.length > 0 && (
                                <Select
                                  size="xs"
                                  label="Microphone"
                                  comboboxProps={{ withinPortal: false }}
                                  value={this.state.selectedAudioId}
                                  onChange={this.switchAudioDevice}
                                  data={this.state.audioDevices.map((d, idx) => ({
                                    value: d.deviceId,
                                    label: d.label || `Microphone ${idx + 1}`,
                                  }))}
                                />
                              )}
                              {this.state.videoDevices.length > 0 && (
                                <Select
                                  size="xs"
                                  label="Camera"
                                  comboboxProps={{ withinPortal: false }}
                                  value={this.state.selectedVideoId}
                                  onChange={this.switchVideoDevice}
                                  data={this.state.videoDevices.map((d, idx) => ({
                                    value: d.deviceId,
                                    label: d.label || `Camera ${idx + 1}`,
                                  }))}
                                />
                              )}
                              {supportsSinkId &&
                                this.state.outputDevices.length > 0 && (
                                  <Select
                                    size="xs"
                                    label="Speaker"
                                    comboboxProps={{ withinPortal: false }}
                                    value={this.state.selectedOutputId}
                                    onChange={this.switchOutputDevice}
                                    data={this.state.outputDevices.map(
                                      (d, idx) => ({
                                        value: d.deviceId,
                                        label: d.label || `Speaker ${idx + 1}`,
                                      }),
                                    )}
                                  />
                                )}
                            </Stack>
                          </Popover.Dropdown>
                        </Popover>
                      </>
                    )}
                    {!isSelf && (
                      <>
                        {p.isVideoChat &&
                          (p.isVideoMuted ? (
                            <IconVideoOff size={18} color="red" />
                          ) : (
                            <IconVideo size={18} color={softWhite} />
                          ))}
                        {p.isVideoChat &&
                          (p.isMuted ? (
                            <IconMicrophoneOff size={18} color="red" />
                          ) : (
                            <IconMicrophone size={18} color={softWhite} />
                          ))}
                        {ourStream && p.isVideoChat && (
                          <Popover
                            width={180}
                            position="bottom-start"
                            withArrow
                            shadow="md"
                          >
                            <Popover.Target>
                              <Tooltip label="Adjust user volume">
                                <ActionIcon
                                  size="sm"
                                  variant="subtle"
                                  color={peerMuted ? "red" : "gray"}
                                >
                                  {peerMuted || peerVolume === 0 ? (
                                    <IconVolumeOff size={16} />
                                  ) : (
                                    <IconVolume size={16} color={softWhite} />
                                  )}
                                </ActionIcon>
                              </Tooltip>
                            </Popover.Target>
                            <Popover.Dropdown>
                              <Stack gap={6}>
                                <div
                                  style={{
                                    display: "flex",
                                    justifyContent: "space-between",
                                    alignItems: "center",
                                  }}
                                >
                                  <Text size="xs" fw={600}>
                                    Volume
                                  </Text>
                                  <ActionIcon
                                    size="xs"
                                    variant="subtle"
                                    color={peerMuted ? "red" : "gray"}
                                    onClick={() =>
                                      this.togglePeerLocalMute(p.id)
                                    }
                                  >
                                    {peerMuted ? (
                                      <IconVolumeOff size={14} />
                                    ) : (
                                      <IconVolume size={14} />
                                    )}
                                  </ActionIcon>
                                </div>
                                <Slider
                                  size="xs"
                                  min={0}
                                  max={100}
                                  value={peerMuted ? 0 : Math.round(peerVolume * 100)}
                                  onChange={(val) =>
                                    this.setPeerVolume(p.id, val / 100)
                                  }
                                />
                              </Stack>
                            </Popover.Dropdown>
                          </Popover>
                        )}
                      </>
                    )}
                    {p.isScreenShare && <IconScreenShare size={18} color={softWhite} />}
                  </div>
                  <div
                    style={{
                      position: "absolute",
                      bottom: "4px",
                      left: "0px",
                      width: "100%",
                      backgroundColor: "rgba(0,0,0,0)",
                      color: softWhite,
                      borderRadius: "4px",
                      fontSize: "10px",
                      fontWeight: 700,
                      display: "flex",
                      zIndex: 2,
                    }}
                  >
                    <div
                      title={nameMap[p.id] || p.id}
                      style={{
                        backdropFilter: "brightness(80%)",
                        padding: "4px",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        display: "inline-block",
                      }}
                    >
                      {nameMap[p.id] || p.id}
                    </div>
                    <div
                      style={{
                        backdropFilter: "brightness(60%)",
                        padding: "4px",
                        flexGrow: 1,
                        display: "flex",
                        justifyContent: "center",
                      }}
                    >
                      {formatTimestamp(tsMap[p.id] || 0)}{" "}
                    </div>
                  </div>
                  {ourStream && p.isVideoChat && (
                    <video
                      ref={(el) => {
                        if (el) {
                          videoRefs[p.id] = el;
                          const stream = isSelf
                            ? ourStream
                            : this.remoteStreams.get(p.id);
                          if (stream && el.srcObject !== stream) {
                            el.srcObject = stream;
                          }
                          this.applyPeerAudioSettings(p.id, el);
                        } else {
                          delete videoRefs[p.id];
                        }
                      }}
                      style={{
                        ...videoChatContentStyle,
                        // Mirror self video like Zoom; keep hidden video mounted so voice-only audio still plays
                        transform: `scaleX(${isSelf ? "-1" : "1"})`,
                        ...(showVideo
                          ? {}
                          : {
                              position: "absolute",
                              opacity: 0,
                              pointerEvents: "none",
                            }),
                      }}
                      autoPlay
                      playsInline
                      muted={isSelf || peerMuted}
                      data-id={p.id}
                    />
                  )}
                  {!showVideo && (
                    <img
                      style={videoChatContentStyle}
                      src={
                        pictureMap[p.id] ||
                        getDefaultPicture(
                          nameMap[p.id],
                          getColorForStringHex(p.id),
                        )
                      }
                    />
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    );
  }
}
