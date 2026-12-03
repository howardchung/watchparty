import type { Conversion, Input } from "mediabunny";

export const P2P_FILESHARE_CHANNEL = "fileshare";
const MAX_DC_CHUNK_BYTES = 16 * 1024;
const HIGH_WATER_MARK = 1024 * 1024;
const LOW_WATER_MARK = 256 * 1024;
const LOOKAHEAD_SECONDS = 8;
const KEEP_BEHIND_SECONDS = 30;
const SEEK_DEBOUNCE_MS = 200;
const SYNC_INTERVAL_MS = 2000;
const MAX_CACHED_FRAGMENTS = 12;
const MAX_VIDEO_HEIGHT = 1080;

export type P2PControlMessage =
  | {
      type: "init";
      epoch: number;
      mimeType: string;
      startTime: number;
      duration?: number;
      size: number;
    }
  | {
      type: "fragment";
      epoch: number;
      timestamp: number;
      size: number;
    }
  | {
      type: "sync";
      time: number;
      paused: boolean;
      playbackRate: number;
    }
  | {
      type: "eos";
      epoch: number;
    };

export const isP2PFileShareSupported = (): boolean => {
  return typeof window !== "undefined" && typeof window.MediaSource !== "undefined";
};

let ac3Registered = false;
async function ensureAc3Decoder(): Promise<void> {
  if (ac3Registered) {
    return;
  }
  ac3Registered = true;
  try {
    const { registerAc3Decoder } = await import("@mediabunny/ac3");
    registerAc3Decoder();
  } catch (e) {
    console.warn("[p2pFileShare] AC-3 decoder unavailable", e);
  }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function waitForBufferedAmountLow(dc: RTCDataChannel): Promise<void> {
  if (dc.readyState !== "open" || dc.bufferedAmount <= HIGH_WATER_MARK) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const cleanup = () => {
      dc.removeEventListener("bufferedamountlow", onLow);
      dc.removeEventListener("close", onClose);
      dc.removeEventListener("error", onClose);
    };
    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      resolve();
    };
    dc.addEventListener("bufferedamountlow", onLow);
    dc.addEventListener("close", onClose);
    dc.addEventListener("error", onClose);
  });
}

async function sendBinaryPayload(
  dc: RTCDataChannel,
  header: P2PControlMessage,
  payload: Uint8Array,
): Promise<void> {
  if (dc.readyState !== "open") {
    return;
  }
  await waitForBufferedAmountLow(dc);
  if (dc.readyState !== "open") {
    return;
  }
  dc.send(JSON.stringify(header));
  for (let offset = 0; offset < payload.byteLength; offset += MAX_DC_CHUNK_BYTES) {
    if (dc.readyState !== "open") {
      return;
    }
    await waitForBufferedAmountLow(dc);
    if (dc.readyState !== "open") {
      return;
    }
    const end = Math.min(offset + MAX_DC_CHUNK_BYTES, payload.byteLength);
    dc.send(payload.slice(offset, end));
  }
}

interface PeerState {
  dc: RTCDataChannel;
  queue: Promise<void>;
  initializedEpoch: number;
}

interface CachedFragment {
  epoch: number;
  timestamp: number;
  data: Uint8Array;
}

export interface P2PFileBroadcasterOptions {
  file: File;
  video: HTMLMediaElement;
  onLocalReady?: () => void;
  onError?: (err: Error) => void;
}

/**
 * Demuxes/remuxes (or transcodes when needed) a local File into fragmented MP4
 * using mediabunny + WebCodecs and broadcasts atomic init + media fragments over
 * WebRTC RTCDataChannels to all connected peers.
 */
export class P2PFileBroadcaster {
  private readonly options: P2PFileBroadcasterOptions;
  private peers = new Map<string, PeerState>();
  private localReceiver: P2PFileReceiver | null = null;
  private input: Input | null = null;
  private fileDuration: number | undefined = undefined;
  private activeConversion: Conversion | null = null;
  private runAbort: AbortController | null = null;
  private seekTimer: number | undefined = undefined;
  private syncTimer: number | undefined = undefined;
  private stopped = false;

  private epoch = 0;
  private runStartTime = 0;
  private currentMimeType = "";
  private currentInitSegment: Uint8Array | null = null;
  private cachedFragments: CachedFragment[] = [];

  private onSeekingBound: () => void;
  private onPlaybackEventBound: () => void;

  constructor(options: P2PFileBroadcasterOptions) {
    this.options = options;
    this.onSeekingBound = () => this.handleSeeking();
    this.onPlaybackEventBound = () => this.broadcastSync();
  }

  addPeer(peerId: string, dc: RTCDataChannel): void {
    if (this.stopped) {
      dc.close();
      return;
    }
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = LOW_WATER_MARK;
    const peer: PeerState = {
      dc,
      queue: Promise.resolve(),
      initializedEpoch: 0,
    };
    this.peers.set(peerId, peer);

    const onOpen = () => {
      this.catchUpPeer(peerId);
    };
    if (dc.readyState === "open") {
      onOpen();
    } else {
      dc.addEventListener("open", onOpen, { once: true });
    }
    dc.addEventListener(
      "close",
      () => {
        if (this.peers.get(peerId) === peer) {
          this.peers.delete(peerId);
        }
      },
      { once: true },
    );
  }

  removePeer(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (peer) {
      this.peers.delete(peerId);
      try {
        peer.dc.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  private enqueuePeer(peer: PeerState, task: () => Promise<void>): void {
    peer.queue = peer.queue
      .then(async () => {
        if (this.stopped || peer.dc.readyState !== "open") {
          return;
        }
        await task();
      })
      .catch((err) => {
        console.warn("[p2pFileShare] peer send error:", err);
      });
  }

  private catchUpPeer(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (!peer || !this.currentInitSegment || !this.currentMimeType) {
      return;
    }
    const epoch = this.epoch;
    if (peer.initializedEpoch === epoch) {
      return;
    }
    peer.initializedEpoch = epoch;
    const initSeg = this.currentInitSegment;
    const mimeType = this.currentMimeType;
    const startTime = this.runStartTime;
    const duration = this.fileDuration;
    const backlog = this.cachedFragments.filter((f) => f.epoch === epoch);

    this.enqueuePeer(peer, async () => {
      await sendBinaryPayload(
        peer.dc,
        {
          type: "init",
          epoch,
          mimeType,
          startTime,
          duration,
          size: initSeg.byteLength,
        },
        initSeg,
      );
      for (const frag of backlog) {
        await sendBinaryPayload(
          peer.dc,
          {
            type: "fragment",
            epoch: frag.epoch,
            timestamp: frag.timestamp,
            size: frag.data.byteLength,
          },
          frag.data,
        );
      }
      this.sendSyncToPeer(peer);
    });
  }

  private sendSyncToPeer(peer: PeerState): void {
    if (peer.dc.readyState !== "open") {
      return;
    }
    const v = this.options.video;
    const msg: P2PControlMessage = {
      type: "sync",
      time: v.currentTime || 0,
      paused: v.paused,
      playbackRate: v.playbackRate || 1,
    };
    try {
      peer.dc.send(JSON.stringify(msg));
    } catch {
      // Ignore send errors on closing channels
    }
  }

  private broadcastSync(): void {
    for (const peer of this.peers.values()) {
      if (peer.initializedEpoch === this.epoch) {
        this.sendSyncToPeer(peer);
      }
    }
  }

  private broadcastInit(
    epoch: number,
    mimeType: string,
    startTime: number,
    initSeg: Uint8Array,
  ): void {
    this.currentMimeType = mimeType;
    this.currentInitSegment = initSeg;
    this.cachedFragments = [];
    this.localReceiver?.feedInit(
      {
        type: "init",
        epoch,
        mimeType,
        startTime,
        duration: this.fileDuration,
        size: initSeg.byteLength,
      },
      initSeg,
    );
    for (const [peerId, peer] of this.peers.entries()) {
      if (peer.dc.readyState === "open") {
        this.catchUpPeer(peerId);
      }
    }
  }

  private broadcastFragment(
    epoch: number,
    timestamp: number,
    data: Uint8Array,
  ): void {
    this.cachedFragments.push({ epoch, timestamp, data });
    if (this.cachedFragments.length > MAX_CACHED_FRAGMENTS) {
      this.cachedFragments.shift();
    }
    this.localReceiver?.feedFragment(
      {
        type: "fragment",
        epoch,
        timestamp,
        size: data.byteLength,
      },
      data,
    );
    for (const peer of this.peers.values()) {
      if (peer.dc.readyState === "open" && peer.initializedEpoch === epoch) {
        this.enqueuePeer(peer, () =>
          sendBinaryPayload(
            peer.dc,
            {
              type: "fragment",
              epoch,
              timestamp,
              size: data.byteLength,
            },
            data,
          ),
        );
      }
    }
  }

  private broadcastEos(epoch: number): void {
    this.localReceiver?.feedEos(epoch);
    const msg = JSON.stringify({ type: "eos", epoch } satisfies P2PControlMessage);
    for (const peer of this.peers.values()) {
      if (peer.dc.readyState === "open" && peer.initializedEpoch === epoch) {
        this.enqueuePeer(peer, async () => {
          if (peer.dc.readyState === "open") {
            peer.dc.send(msg);
          }
        });
      }
    }
  }

  private handleSeeking(): void {
    if (this.stopped) {
      return;
    }
    window.clearTimeout(this.seekTimer);
    this.seekTimer = window.setTimeout(() => {
      if (this.stopped) {
        return;
      }
      const targetTime = this.options.video.currentTime || 0;
      const buffered = this.options.video.buffered;
      let inBuffered = false;
      if (buffered.length === 0) {
        // Avoid restarting on the programmatic seek right after feedInit before the first fragment arrives
        inBuffered = Math.abs(targetTime - this.runStartTime) <= 1;
      } else {
        for (let i = 0; i < buffered.length; i++) {
          if (
            targetTime >= buffered.start(i) - 0.5 &&
            targetTime <= buffered.end(i) + 2
          ) {
            inBuffered = true;
            break;
          }
        }
      }
      if (!inBuffered) {
        void this.startRun(targetTime).catch((err) => {
          if (!this.stopped) {
            const error = err instanceof Error ? err : new Error(String(err));
            console.error("[p2pFileShare] seek restart failed:", error);
            this.options.onError?.(error);
            void this.stop();
          }
        });
      } else {
        this.broadcastSync();
      }
    }, SEEK_DEBOUNCE_MS);
  }

  private async cancelCurrentRun(): Promise<void> {
    if (this.runAbort) {
      this.runAbort.abort();
      this.runAbort = null;
    }
    const conv = this.activeConversion;
    this.activeConversion = null;
    if (conv) {
      try {
        await conv.cancel();
      } catch {
        // Ignore cancel errors
      }
    }
  }

  private async waitForPlayhead(
    targetFileTime: number,
    signal: AbortSignal,
  ): Promise<void> {
    while (
      !this.stopped &&
      !signal.aborted &&
      targetFileTime > (this.options.video.currentTime || 0) + LOOKAHEAD_SECONDS
    ) {
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, 150);
        const onAbort = () => {
          window.clearTimeout(timer);
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  private async startRun(startTime: number): Promise<void> {
    await this.cancelCurrentRun();
    if (this.stopped || !this.input) {
      return;
    }

    const epoch = ++this.epoch;
    const runAbort = new AbortController();
    this.runAbort = runAbort;
    const signal = runAbort.signal;

    this.runStartTime = Math.max(0, startTime);
    this.currentInitSegment = null;
    this.currentMimeType = "";
    this.cachedFragments = [];

    const mb = await import("mediabunny");
    if (this.stopped || signal.aborted) {
      return;
    }

    const primaryVideo = await this.input.getPrimaryVideoTrack();
    if (!primaryVideo) {
      throw new Error("No video track found in this file.");
    }
    const primaryAudio = await this.input.getPrimaryAudioTrack();
    if (
      primaryAudio &&
      (primaryAudio.codec === "ac3" || primaryAudio.codec === "eac3")
    ) {
      await ensureAc3Decoder();
    }

    // Stream-copy (remux) whenever the track is already MSE-compatible; otherwise transcode via WebCodecs
    const canCopyVideo =
      primaryVideo.codec === "avc" ||
      primaryVideo.codec === "vp9" ||
      primaryVideo.codec === "av1";
    let videoOpts: Record<string, unknown> = {};
    if (!canCopyVideo) {
      const h = Math.min(primaryVideo.displayHeight || 720, MAX_VIDEO_HEIGHT);
      const scale =
        primaryVideo.displayHeight > MAX_VIDEO_HEIGHT
          ? MAX_VIDEO_HEIGHT / primaryVideo.displayHeight
          : 1;
      const evenW = Math.max(
        2,
        Math.floor(((primaryVideo.displayWidth || 1280) * scale) / 2) * 2,
      );
      const evenH = Math.max(2, Math.floor(h / 2) * 2);
      const codec = await mb.getFirstEncodableVideoCodec(
        ["avc", "vp9", "av1"],
        { width: evenW, height: evenH },
      );
      if (!codec) {
        throw new Error("No supported video encoder found for P2P file share.");
      }
      videoOpts = {
        codec,
        width: evenW,
        height: evenH,
        fit: "contain",
        quality: new mb.Quality("high"),
      };
    }

    let audioOpts: Record<string, unknown> = { discard: true };
    if (primaryAudio) {
      const canCopyAudio =
        (primaryAudio.codec === "aac" || primaryAudio.codec === "opus") &&
        (primaryAudio.numberOfChannels ?? 2) <= 2;
      if (canCopyAudio) {
        audioOpts = {};
      } else if (typeof AudioEncoder !== "undefined") {
        const audioCodec = await mb.getFirstEncodableAudioCodec(
          ["aac", "opus"],
          {
            numberOfChannels: Math.min(2, primaryAudio.numberOfChannels || 2),
            sampleRate: primaryAudio.sampleRate || 48000,
          },
        );
        if (audioCodec) {
          audioOpts = {
            codec: audioCodec,
            numberOfChannels: Math.min(2, primaryAudio.numberOfChannels || 2),
            quality: new mb.Quality({ bitrate: 128_000 }),
          };
        }
      }
    }

    let ftypBox: Uint8Array | null = null;
    let pendingMoof: { data: Uint8Array; timestamp: number } | null = null;
    let pendingInit: Uint8Array | null = null;
    let pendingFragments: CachedFragment[] = [];

    const writable = new WritableStream<Uint8Array>({
      write: async () => {
        if (this.stopped || signal.aborted) {
          return;
        }
        if (pendingInit) {
          const initData = pendingInit;
          pendingInit = null;
          const mimeType = await output.getMimeType();
          if (this.stopped || signal.aborted) {
            return;
          }
          this.broadcastInit(epoch, mimeType, this.runStartTime, initData);
        }
        while (pendingFragments.length > 0) {
          const frag = pendingFragments.shift()!;
          const fileTime = this.runStartTime + frag.timestamp;
          await this.waitForPlayhead(fileTime, signal);
          if (this.stopped || signal.aborted) {
            return;
          }
          this.broadcastFragment(epoch, frag.timestamp, frag.data);
        }
      },
    });

    const output = new mb.Output({
      format: new mb.Mp4OutputFormat({
        fastStart: "fragmented",
        minimumFragmentDuration: 1,
        onFtyp: (data) => {
          ftypBox = data.slice();
        },
        onMoov: (data) => {
          if (ftypBox) {
            pendingInit = concatBytes(ftypBox, data);
            ftypBox = null;
          }
        },
        onMoof: (data, _pos, timestamp) => {
          pendingMoof = { data: data.slice(), timestamp };
        },
        onMdat: (data) => {
          if (pendingMoof) {
            pendingFragments.push({
              epoch,
              timestamp: pendingMoof.timestamp,
              data: concatBytes(pendingMoof.data, data),
            });
            pendingMoof = null;
          }
        },
      }),
      target: new mb.AppendOnlyStreamTarget(writable),
    });

    const conversion = await mb.Conversion.init({
      input: this.input,
      output,
      tracks: "primary",
      trim: this.runStartTime > 0 ? { start: this.runStartTime } : undefined,
      video: videoOpts,
      audio: audioOpts,
      showWarnings: false,
    });

    if (!conversion.isValid) {
      throw new Error("Unable to process this file for P2P sharing.");
    }

    if (this.stopped || signal.aborted) {
      await conversion.cancel();
      return;
    }

    this.activeConversion = conversion;
    void conversion
      .execute()
      .then(() => {
        if (!this.stopped && !signal.aborted && this.epoch === epoch) {
          this.broadcastEos(epoch);
        }
      })
      .catch((err) => {
        if (
          this.stopped ||
          signal.aborted ||
          err instanceof mb.ConversionCanceledError ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        const error = err instanceof Error ? err : new Error(String(err));
        console.error("[p2pFileShare] conversion error:", error);
        this.options.onError?.(error);
        void this.stop();
      });
  }

  async start(): Promise<void> {
    if (!isP2PFileShareSupported()) {
      throw new Error("MediaSource is not supported in this browser.");
    }
    const mb = await import("mediabunny");
    if (this.stopped) {
      return;
    }
    this.input = new mb.Input({
      formats: mb.ALL_FORMATS,
      source: new mb.BlobSource(this.options.file),
    });
    try {
      const dur = await this.input.computeDuration();
      if (Number.isFinite(dur) && dur > 0) {
        this.fileDuration = dur;
      }
    } catch {
      // Duration optional
    }
    if (this.stopped) {
      return;
    }

    const v = this.options.video;
    this.localReceiver = new P2PFileReceiver(
      v,
      undefined,
      this.options.onLocalReady,
    );
    v.addEventListener("seeking", this.onSeekingBound);
    v.addEventListener("play", this.onPlaybackEventBound);
    v.addEventListener("pause", this.onPlaybackEventBound);
    v.addEventListener("ratechange", this.onPlaybackEventBound);
    this.syncTimer = window.setInterval(
      () => this.broadcastSync(),
      SYNC_INTERVAL_MS,
    );

    await this.startRun(0);
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    window.clearTimeout(this.seekTimer);
    window.clearInterval(this.syncTimer);
    const v = this.options.video;
    v.removeEventListener("seeking", this.onSeekingBound);
    v.removeEventListener("play", this.onPlaybackEventBound);
    v.removeEventListener("pause", this.onPlaybackEventBound);
    v.removeEventListener("ratechange", this.onPlaybackEventBound);

    await this.cancelCurrentRun();
    this.localReceiver?.destroy();
    this.localReceiver = null;
    for (const peer of this.peers.values()) {
      try {
        peer.dc.close();
      } catch {
        // Ignore close errors
      }
    }
    this.peers.clear();
    if (this.input) {
      this.input.dispose();
      this.input = null;
    }
  }
}

/**
 * Receives fragmented MP4 chunks over an RTCDataChannel and appends them
 * into a MediaSource attached to the viewer's <video> element.
 */
export class P2PFileReceiver {
  private readonly video: HTMLMediaElement;
  private readonly dc?: RTCDataChannel;
  private readonly onReady?: () => void;

  private mediaSource: MediaSource | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private objectUrl: string | null = null;
  private opChain: Promise<void> = Promise.resolve();
  private currentEpoch = 0;
  private destroyed = false;

  private pendingHeader:
    | Extract<P2PControlMessage, { type: "init" | "fragment" }>
    | null = null;
  private pendingChunks: Uint8Array[] = [];
  private pendingBytes = 0;

  constructor(
    video: HTMLMediaElement,
    dc?: RTCDataChannel,
    onReady?: () => void,
  ) {
    this.video = video;
    this.dc = dc;
    this.onReady = onReady;
    if (this.dc) {
      this.dc.binaryType = "arraybuffer";
      this.dc.onmessage = (event) => this.handleMessage(event.data);
    }
  }

  private handleMessage(data: unknown): void {
    if (this.destroyed) {
      return;
    }
    if (typeof data === "string") {
      let msg: P2PControlMessage;
      try {
        msg = JSON.parse(data) as P2PControlMessage;
      } catch {
        return;
      }
      if (msg.type === "init" || msg.type === "fragment") {
        this.pendingHeader = msg;
        this.pendingChunks = [];
        this.pendingBytes = 0;
      } else if (msg.type === "sync") {
        this.applySync(msg);
      } else if (msg.type === "eos") {
        this.feedEos(msg.epoch);
      }
      return;
    }

    if (data instanceof ArrayBuffer && this.pendingHeader) {
      const chunk = new Uint8Array(data);
      this.pendingChunks.push(chunk);
      this.pendingBytes += chunk.byteLength;
      if (this.pendingBytes >= this.pendingHeader.size) {
        const header = this.pendingHeader;
        const assembled = new Uint8Array(this.pendingBytes);
        let offset = 0;
        for (const c of this.pendingChunks) {
          assembled.set(c, offset);
          offset += c.byteLength;
        }
        this.pendingHeader = null;
        this.pendingChunks = [];
        this.pendingBytes = 0;

        if (header.type === "init") {
          this.feedInit(header, assembled);
        } else {
          this.feedFragment(header, assembled);
        }
      }
    }
  }

  private enqueueOp(op: () => Promise<void>): void {
    this.opChain = this.opChain
      .then(async () => {
        if (!this.destroyed) {
          await op();
        }
      })
      .catch((err) => {
        console.warn("[p2pFileShare] receiver MSE error:", err);
      });
  }

  private waitForUpdateEnd(sb: SourceBuffer): Promise<void> {
    if (!sb.updating) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      sb.addEventListener("updateend", () => resolve(), { once: true });
    });
  }

  feedInit(
    header: Extract<P2PControlMessage, { type: "init" }>,
    initBytes: Uint8Array,
  ): void {
    this.currentEpoch = header.epoch;
    this.enqueueOp(async () => {
      if (!MediaSource.isTypeSupported(header.mimeType)) {
        console.error(
          "[p2pFileShare] Unsupported MSE MIME type:",
          header.mimeType,
        );
        return;
      }
      this.teardownMediaSource();

      const ms = new MediaSource();
      this.mediaSource = ms;
      const url = URL.createObjectURL(ms);
      this.objectUrl = url;

      await new Promise<void>((resolve) => {
        ms.addEventListener("sourceopen", () => resolve(), { once: true });
        this.video.srcObject = null;
        this.video.src = url;
      });
      if (this.destroyed || this.mediaSource !== ms) {
        return;
      }

      if (
        header.duration &&
        Number.isFinite(header.duration) &&
        header.duration > 0
      ) {
        try {
          ms.duration = header.duration;
        } catch {
          // Ignore if duration can't be set yet
        }
      }

      const sb = ms.addSourceBuffer(header.mimeType);
      this.sourceBuffer = sb;
      if (header.startTime > 0) {
        sb.timestampOffset = header.startTime;
      }
      sb.appendBuffer(initBytes as BufferSource);
      await this.waitForUpdateEnd(sb);
      if (this.destroyed || this.mediaSource !== ms) {
        return;
      }
      if (header.startTime > 0) {
        this.video.currentTime = header.startTime;
      }
      this.onReady?.();
    });
  }

  feedFragment(
    header: Extract<P2PControlMessage, { type: "fragment" }>,
    fragBytes: Uint8Array,
  ): void {
    this.enqueueOp(async () => {
      if (
        header.epoch !== this.currentEpoch ||
        !this.sourceBuffer ||
        this.mediaSource?.readyState !== "open"
      ) {
        return;
      }
      const sb = this.sourceBuffer;
      // Evict old buffered data behind playhead to keep memory bounded
      const evictEnd = (this.video.currentTime || 0) - KEEP_BEHIND_SECONDS;
      if (sb.buffered.length > 0 && evictEnd > sb.buffered.start(0) + 5) {
        await this.waitForUpdateEnd(sb);
        try {
          sb.remove(0, evictEnd);
          await this.waitForUpdateEnd(sb);
        } catch {
          // Ignore remove race
        }
      }
      await this.waitForUpdateEnd(sb);
      if (
        this.destroyed ||
        header.epoch !== this.currentEpoch ||
        this.mediaSource?.readyState !== "open"
      ) {
        return;
      }
      sb.appendBuffer(fragBytes as BufferSource);
      await this.waitForUpdateEnd(sb);
    });
  }

  feedEos(eosEpoch: number): void {
    this.enqueueOp(async () => {
      if (
        this.currentEpoch === eosEpoch &&
        this.mediaSource?.readyState === "open"
      ) {
        try {
          this.mediaSource.endOfStream();
        } catch {
          // Ignore if already ended or updating
        }
      }
    });
  }

  private applySync(
    msg: Extract<P2PControlMessage, { type: "sync" }>,
  ): void {
    const v = this.video;
    if (msg.playbackRate > 0 && v.playbackRate !== msg.playbackRate) {
      v.playbackRate = msg.playbackRate;
    }
    // Seek if drifted > 1.5s and target time is within buffered range
    if (Math.abs((v.currentTime || 0) - msg.time) > 1.5) {
      for (let i = 0; i < v.buffered.length; i++) {
        if (msg.time >= v.buffered.start(i) && msg.time <= v.buffered.end(i)) {
          v.currentTime = msg.time;
          break;
        }
      }
    }
    if (msg.paused && !v.paused) {
      v.pause();
    } else if (!msg.paused && v.paused) {
      void v.play().catch(() => {});
    }
  }

  private teardownMediaSource(): void {
    this.sourceBuffer = null;
    this.mediaSource = null;
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    if (this.dc) {
      this.dc.onmessage = null;
      try {
        this.dc.close();
      } catch {
        // Ignore close errors
      }
    }
    this.teardownMediaSource();
  }
}
