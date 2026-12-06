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
import { WebRTCPeer, type SignalMessage } from "../../utils/webrtcPeer";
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
const PEER_PRUNE_GRACE_MS = 8_000;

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

  private peers = new Map<string, WebRTCPeer>();
  private pruneTimers = new Map<string, number>();
  private remoteAudioStreams = new Map<string, MediaStream>();
  private remoteVideoStreams = new Map<string, MediaStream>();
  private audioRefs = new Map<string, HTMLAudioElement>();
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
    this.socket.on("connect", this.handleSocketReconnect);
    navigator.mediaDevices?.addEventListener?.(
      "devicechange",
      this.refreshDevices,
    );
  }

  componentWillUnmount() {
    this.socket.off("signal", this.handleSignal);
    this.socket.off("connect", this.handleSocketReconnect);
    navigator.mediaDevices?.removeEventListener?.(
      "devicechange",
      this.refreshDevices,
    );
    this.clearPruneTimers();
    if (window.watchparty.ourStream) {
      this.stopWebRTC();
    } else {
      this.teardownAudioMonitor();
    }
  }

  private handleSocketReconnect = () => {
    if (window.watchparty.ourStream) {
      this.emitUserMute();
    }
  };

  private clearPruneTimers = () => {
    for (const timer of this.pruneTimers.values()) {
      window.clearTimeout(timer);
    }
    this.pruneTimers.clear();
  };

  private removePeer = (key: string) => {
    const timer = this.pruneTimers.get(key);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.pruneTimers.delete(key);
    }
    const peer = this.peers.get(key);
    if (peer) {
      peer.close();
      this.peers.delete(key);
    }
    delete window.watchparty.videoPCs[key];
    this.remoteAudioStreams.delete(key);
    this.remoteVideoStreams.delete(key);
    this.untrackAudioForSpeaking(key);
  };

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

  private applyPeerAudioSettings = (id: string, el?: HTMLAudioElement) => {
    const audioEl = el ?? this.audioRefs.get(id);
    if (!audioEl) {
      return;
    }
    const selfId = getOrCreateClientId();
    if (id === selfId) {
      if (!audioEl.muted) {
        audioEl.muted = true;
      }
      return;
    }
    const localMuted = Boolean(this.state.peerLocalMuted[id]);
    const volume = Math.max(0, Math.min(1, this.state.peerVolumes[id] ?? 1));
    if (audioEl.muted !== localMuted) {
      audioEl.muted = localMuted;
    }
    if (Math.abs(audioEl.volume - volume) > 0.001) {
      audioEl.volume = volume;
    }
    if (
      this.state.selectedOutputId &&
      typeof (audioEl as any).setSinkId === "function" &&
      (audioEl as any).sinkId !== this.state.selectedOutputId
    ) {
      void (audioEl as any)
        .setSinkId(this.state.selectedOutputId)
        .catch(() => {});
    }
  };

  private attachAudioToElement = (id: string, stream: MediaStream) => {
    const el = this.audioRefs.get(id);
    if (el) {
      if (el.srcObject !== stream) {
        el.srcObject = stream;
      }
      if (el.paused) {
        void el.play().catch(() => {});
      }
    }
    this.applyPeerAudioSettings(id, el);
  };

  private attachVideoToElement = (id: string, stream: MediaStream) => {
    const el = window.watchparty.videoRefs[id];
    if (el) {
      if (!el.muted) {
        el.muted = true;
      }
      if (el.srcObject !== stream) {
        el.srcObject = stream;
      }
      if (el.paused) {
        void el.play().catch(() => {});
      }
    }
  };

  private startAudioMonitor = () => {
    if (this.speakingInterval !== null) {
      return;
    }
    this.speakingInterval = window.setInterval(() => {
      const nextSpeaking: Record<string, boolean> = {};
      const selfId = getOrCreateClientId();
      // Local mic speaking detection via AudioContext analyser
      const localEntry = this.analysers.get(selfId);
      if (localEntry && this.getAudioWebRTC()) {
        localEntry.analyser.getByteTimeDomainData(localEntry.data);
        let sumSq = 0;
        for (let i = 0; i < localEntry.data.length; i++) {
          const v = (localEntry.data[i] - 128) / 128;
          sumSq += v * v;
        }
        const rms = Math.sqrt(sumSq / localEntry.data.length);
        if (rms > SPEAKING_THRESHOLD) {
          nextSpeaking[selfId] = true;
        }
      }
      // Remote peer speaking detection via WebRTC receiver synchronization sources
      // (avoids attaching remote WebRTC streams to AudioContext, which can break AEC/audio playback)
      for (const [id, peer] of this.peers.entries()) {
        const audioReceiver = peer.pc
          .getReceivers()
          .find((r) => r.track?.kind === "audio");
        const sources = audioReceiver?.getSynchronizationSources?.();
        const level = sources?.[0]?.audioLevel ?? 0;
        if (level > SPEAKING_THRESHOLD) {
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

  private ensurePeer = async (
    id: string,
    cachedIceServers?: RTCIceServer[],
  ): Promise<WebRTCPeer | null> => {
    const ourStream = window.watchparty.ourStream;
    if (!ourStream) {
      return null;
    }
    const videoPCs = window.watchparty.videoPCs;
    const existing = this.peers.get(id);
    if (
      existing &&
      existing.pc.connectionState !== "failed" &&
      existing.pc.connectionState !== "closed"
    ) {
      return existing;
    }
    if (existing) {
      existing.close();
      this.peers.delete(id);
      delete videoPCs[id];
    }

    const iceServers = cachedIceServers ?? (await getIceServers());
    if (!window.watchparty.ourStream) {
      return null;
    }
    const concurrent = this.peers.get(id);
    if (concurrent) {
      return concurrent;
    }

    const selfId = getOrCreateClientId();
    const isOfferer = selfId < id;
    const peer = new WebRTCPeer({
      iceServers,
      isOfferer,
      isPolite: !isOfferer,
      sendSignal: (msg) => this.sendSignal(id, msg),
      onTrack: (event: RTCTrackEvent) => {
        // Keep remote audio and video in separate MediaStreams so an idle/muted video track
        // (e.g. voice-only calls) never stalls audio playback on a <video> element
        const track = event.track;
        const streamMap =
          track.kind === "audio"
            ? this.remoteAudioStreams
            : this.remoteVideoStreams;
        let stream = streamMap.get(id);
        if (!stream) {
          stream = new MediaStream();
          streamMap.set(id, stream);
        }
        stream.getTracks().forEach((existing) => {
          if (existing.kind === track.kind && existing.id !== track.id) {
            stream!.removeTrack(existing);
          }
        });
        if (!stream.getTracks().includes(track)) {
          stream.addTrack(track);
        }
        if (track.kind === "audio") {
          this.attachAudioToElement(id, stream);
          track.onunmute = () => {
            const current = this.remoteAudioStreams.get(id);
            if (current) {
              this.attachAudioToElement(id, current);
            }
          };
          this.startAudioMonitor();
        } else if (track.kind === "video") {
          this.attachVideoToElement(id, stream);
          track.onunmute = () => {
            const current = this.remoteVideoStreams.get(id);
            if (current) {
              this.attachVideoToElement(id, current);
            }
          };
        }
      },
      onBeforeAnswer: async (pc) => {
        // Attach our local tracks to the transceivers created by the remote offer
        const currentStream = window.watchparty.ourStream;
        if (!currentStream) {
          return;
        }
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
      },
      onNegotiated: (pc) => {
        const videoSender = pc
          .getSenders()
          .find((s) => s.track?.kind === "video");
        if (videoSender) {
          void this.capVideoBitrate(videoSender);
        }
      },
      onFailed: () => {
        if (this.peers.get(id) === peer) {
          peer.close();
          this.peers.delete(id);
          delete videoPCs[id];
          void this.updateWebRTC();
        }
      },
    });
    this.peers.set(id, peer);
    videoPCs[id] = peer.pc;

    if (isOfferer) {
      const currentStream = window.watchparty.ourStream;
      const audioTrack = currentStream.getAudioTracks()[0] ?? null;
      const videoTrack = currentStream.getVideoTracks()[0] ?? null;

      peer.pc.addTransceiver(audioTrack ?? "audio", {
        direction: "sendrecv",
        streams: [currentStream],
      });
      const videoTransceiver = peer.pc.addTransceiver(videoTrack ?? "video", {
        direction: "sendrecv",
        streams: [currentStream],
      });
      if (videoTrack) {
        void this.capVideoBitrate(videoTransceiver.sender);
      }
    }

    return peer;
  };

  handleSignal = (data: { msg?: SignalMessage; from?: string }) => {
    const msg = data?.msg;
    const from = data?.from;
    if (!msg || !from || !window.watchparty.ourStream) {
      return;
    }
    void this.ensurePeer(from).then((peer) => {
      peer?.handleSignal(msg);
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
      this.attachVideoToElement(selfId, stream);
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
    this.clearPruneTimers();
    this.peers.forEach((peer) => peer.close());
    this.peers.clear();
    Object.keys(videoPCs).forEach((key) => {
      delete videoPCs[key];
    });
    this.remoteAudioStreams.clear();
    this.remoteVideoStreams.clear();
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
          this.attachVideoToElement(selfId, ourStream);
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

  toggleAudioWebRTC = async () => {
    const ourStream = window.watchparty.ourStream;
    if (!ourStream) {
      return;
    }
    const track = ourStream.getAudioTracks()[0];
    if (track && track.readyState === "live") {
      track.enabled = !track.enabled;
    } else {
      try {
        const audioReq: MediaTrackConstraints = this.state.selectedAudioId
          ? {
              ...AUDIO_CONSTRAINTS,
              deviceId: { ideal: this.state.selectedAudioId },
            }
          : AUDIO_CONSTRAINTS;
        const micStream = await navigator.mediaDevices.getUserMedia({
          audio: audioReq,
          video: false,
        });
        const newTrack = micStream.getAudioTracks()[0];
        if (newTrack) {
          if (track) {
            track.stop();
            ourStream.removeTrack(track);
          }
          ourStream.addTrack(newTrack);
          await this.replaceTrackOnAllPeers("audio", newTrack);
          const selfId = getOrCreateClientId();
          this.untrackAudioForSpeaking(selfId);
          this.trackAudioForSpeaking(selfId, ourStream);
          void this.refreshDevices();
        }
      } catch (e) {
        console.warn("[VideoChat] unable to enable microphone:", e);
      }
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
      this.attachVideoToElement(selfId, ourStream);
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
    for (const [id, el] of this.audioRefs.entries()) {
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

    // Grace-period prune for users who temporarily disappear during a server restart
    const activeIds = new Set(
      this.props.participants.filter((p) => p.isVideoChat).map((p) => p.id),
    );
    for (const [key, peer] of this.peers.entries()) {
      if (activeIds.has(key)) {
        const pending = this.pruneTimers.get(key);
        if (pending !== undefined) {
          window.clearTimeout(pending);
          this.pruneTimers.delete(key);
        }
      } else if (
        peer.pc.iceConnectionState === "failed" ||
        peer.pc.iceConnectionState === "closed"
      ) {
        this.removePeer(key);
      } else if (!this.pruneTimers.has(key)) {
        const timer = window.setTimeout(() => {
          this.pruneTimers.delete(key);
          const stillActive = this.props.participants.some(
            (p) => p.id === key && p.isVideoChat,
          );
          if (!stillActive) {
            this.removePeer(key);
          }
        }, PEER_PRUNE_GRACE_MS);
        this.pruneTimers.set(key, timer);
      }
    }

    for (const user of this.props.participants) {
      const id = user.id;
      if (!user.isVideoChat) {
        continue;
      }
      if (id === selfId) {
        this.attachVideoToElement(selfId, ourStream);
        continue;
      }
      if (!this.peers.has(id)) {
        await this.ensurePeer(id, rtcIceServers);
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
                  {ourStream && p.isVideoChat && !isSelf && (
                    <audio
                      ref={(el) => {
                        if (el) {
                          this.audioRefs.set(p.id, el);
                          const stream = this.remoteAudioStreams.get(p.id);
                          if (stream) {
                            if (el.srcObject !== stream) {
                              el.srcObject = stream;
                            }
                            if (el.paused) {
                              void el.play().catch(() => {});
                            }
                          }
                          this.applyPeerAudioSettings(p.id, el);
                        } else {
                          this.audioRefs.delete(p.id);
                        }
                      }}
                      autoPlay
                      playsInline
                      muted={peerMuted}
                      data-id={p.id}
                    />
                  )}
                  {showVideo && (
                    <video
                      ref={(el) => {
                        if (el) {
                          videoRefs[p.id] = el;
                          const stream = isSelf
                            ? ourStream
                            : this.remoteVideoStreams.get(p.id);
                          if (stream) {
                            if (el.srcObject !== stream) {
                              el.srcObject = stream;
                            }
                            if (el.paused) {
                              void el.play().catch(() => {});
                            }
                          }
                        } else {
                          delete videoRefs[p.id];
                        }
                      }}
                      style={{
                        ...videoChatContentStyle,
                        // Mirror self video like Zoom
                        transform: `scaleX(${isSelf ? "-1" : "1"})`,
                      }}
                      autoPlay
                      playsInline
                      muted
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
