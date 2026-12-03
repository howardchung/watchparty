import type { Conversion, Input, Output } from "mediabunny";

export const HLS_SEGMENT_DURATION_SECONDS = 1;
const HLS_PLAYLIST_WINDOW = 6;
const FILE_LOOKAHEAD_SECONDS = 8;
const MAX_VIDEO_HEIGHT = 1080;
const VIDEO_BITRATE = 2_500_000;
const AUDIO_BITRATE = 128_000;

export interface RelayPublisher {
  start(): Promise<void>;
  stop(): Promise<void>;
  getDuration?(): number;
  seekTo?(time: number): void;
}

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
    console.warn("[hlsPublisher] AC-3 decoder unavailable", e);
  }
}

export const isHlsPublishSupported = (): boolean => {
  const w = window as unknown as Record<string, unknown>;
  return typeof w.VideoEncoder !== "undefined";
};

function toEven(n: number): number {
  return Math.max(2, Math.floor(n / 2) * 2);
}

function computeTargetDimensions(
  width: number | undefined,
  height: number | undefined,
): { width: number; height: number } {
  if (!width || !height || width <= 0 || height <= 0) {
    return { width: 1280, height: 720 };
  }
  let w = width;
  let h = height;
  if (h > MAX_VIDEO_HEIGHT) {
    const scale = MAX_VIDEO_HEIGHT / h;
    w = w * scale;
    h = MAX_VIDEO_HEIGHT;
  }
  return { width: toEven(w), height: toEven(h) };
}

function parseMasterUrl(masterUrl: string): {
  baseDir: string;
  query: string;
} {
  const url = new URL(masterUrl, window.location.origin);
  const lastSlash = url.pathname.lastIndexOf("/");
  const dirPath = lastSlash >= 0 ? url.pathname.slice(0, lastSlash) : "";
  return {
    baseDir: `${url.origin}${dirPath}`,
    query: url.search,
  };
}

const UPLOAD_RETRY_DELAYS_MS = [400, 800, 1500, 2000, 2000, 2000];

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function toUint8Array(body: ArrayBuffer | Uint8Array): Uint8Array {
  return body instanceof Uint8Array ? body : new Uint8Array(body);
}

/**
 * Uploads HLS files with retry on transient server-restart errors (502/503/504/network).
 */
function createResilientHlsUploader(opts: {
  baseDir: string;
  query: string;
  publishToken: string;
  signal: AbortSignal;
  isStopped: () => boolean;
  onAuthLost: () => Promise<void>;
}) {
  return async (
    cleanName: string,
    rawBody: ArrayBuffer | Uint8Array,
    mimeType: string,
  ): Promise<void> => {
    const body = toUint8Array(rawBody);
    const uploadUrl = `${opts.baseDir}/${encodeURIComponent(cleanName)}${opts.query}`;
    for (let attempt = 0; attempt <= UPLOAD_RETRY_DELAYS_MS.length; attempt++) {
      if (opts.isStopped() || opts.signal.aborted) {
        return;
      }
      try {
        const resp = await fetch(uploadUrl, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${opts.publishToken}`,
            "Content-Type": mimeType,
          },
          body: body as BodyInit,
          signal: opts.signal,
        });
        if (resp.ok) {
          return;
        }
        if (resp.status === 404 || resp.status === 403) {
          await opts.onAuthLost();
          return;
        }
        const isTransient =
          resp.status === 502 || resp.status === 503 || resp.status === 504;
        if (!isTransient || attempt === UPLOAD_RETRY_DELAYS_MS.length) {
          throw new Error(
            `HLS relay upload failed for ${cleanName}: HTTP ${resp.status}`,
          );
        }
      } catch (err) {
        if (
          opts.isStopped() ||
          opts.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        if (attempt === UPLOAD_RETRY_DELAYS_MS.length) {
          throw err;
        }
      }
      await sleepAbortable(UPLOAD_RETRY_DELAYS_MS[attempt], opts.signal);
    }
  };
}

export interface HlsPublisherOptions {
  stream: MediaStream;
  masterUrl: string;
  publishToken: string;
  onError?: (err: Error) => void;
}

/**
 * Encodes a live MediaStream in the browser using WebCodecs + mediabunny into
 * 1-second CMAF HLS segments and uploads them to WatchParty's Express HLS relay.
 */
export class HlsPublisher implements RelayPublisher {
  private readonly options: HlsPublisherOptions;
  private abortController = new AbortController();
  private output: Output | null = null;
  private stopped = false;

  constructor(options: HlsPublisherOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (!isHlsPublishSupported()) {
      throw new Error(
        "Your browser doesn't support WebCodecs, which is required for HLS relay publishing.",
      );
    }

    const { stream, masterUrl, publishToken } = this.options;
    const { baseDir, query } = parseMasterUrl(masterUrl);
    const signal = this.abortController.signal;

    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) {
      throw new Error("No video track found in stream.");
    }
    const audioTrack = stream.getAudioTracks()[0];
    const videoSettings = videoTrack.getSettings();
    const { width, height } = computeTargetDimensions(
      videoSettings.width,
      videoSettings.height,
    );
    const targetFps = Math.min(
      30,
      Math.max(15, Math.round(videoSettings.frameRate || 30)),
    );

    const mb = await import("mediabunny");
    if (this.stopped) {
      return;
    }

    const videoQuality = new mb.Quality({ bitrate: VIDEO_BITRATE });
    const videoCodec = await mb.getFirstEncodableVideoCodec(
      ["avc", "vp9", "av1"],
      {
        width,
        height,
        quality: videoQuality,
        frameRate: targetFps,
      },
    );
    if (!videoCodec) {
      throw new Error("No supported video encoder found for HLS relay.");
    }

    const audioQuality = new mb.Quality({ bitrate: AUDIO_BITRATE });
    let audioCodec: "aac" | "opus" | null = null;
    if (audioTrack && typeof AudioEncoder !== "undefined") {
      const audioSettings = audioTrack.getSettings();
      audioCodec = (await mb.getFirstEncodableAudioCodec(["aac", "opus"], {
        numberOfChannels: audioSettings.channelCount || 2,
        sampleRate: audioSettings.sampleRate || 48000,
        quality: audioQuality,
      })) as "aac" | "opus" | null;
    }

    const sendFile = createResilientHlsUploader({
      baseDir,
      query,
      publishToken,
      signal,
      isStopped: () => this.stopped,
      onAuthLost: () => this.stop(),
    });

    const uploadFile = async (
      filePath: string,
      buffer: ArrayBuffer,
      mimeType: string,
    ) => {
      if (this.stopped) {
        return;
      }
      const cleanName = filePath.replace(/^\.?\//, "");
      await sendFile(cleanName, buffer, mimeType);
    };

    const target = new mb.PathedTarget(
      "master.m3u8",
      (req) =>
        new mb.BufferTarget({
          onFinalize: (buffer) => uploadFile(req.path, buffer, req.mimeType),
        }),
    );

    const output = new mb.Output({
      format: new mb.HlsOutputFormat({
        segmentFormat: new mb.CmafOutputFormat(),
        targetDuration: HLS_SEGMENT_DURATION_SECONDS,
        live: true,
        maxLiveSegmentCount: HLS_PLAYLIST_WINDOW,
      }),
      target,
    });
    this.output = output;

    const videoSource = new mb.MediaStreamVideoTrackSource(
      videoTrack as MediaStreamVideoTrack,
      {
        codec: videoCodec,
        quality: videoQuality,
        keyFrameInterval: HLS_SEGMENT_DURATION_SECONDS,
        sizeChangeBehavior: "contain",
        transform: { width, height },
      },
      { frameRate: targetFps },
    );
    const handleSourceError = (err: unknown) => {
      if (this.stopped) {
        return;
      }
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      const error = err instanceof Error ? err : new Error(String(err));
      console.error("[hlsPublisher] source error:", error);
      this.options.onError?.(error);
      void this.stop();
    };
    videoSource.errorPromise.catch(handleSourceError);
    output.addVideoTrack(videoSource, { frameRate: targetFps });

    if (audioTrack && audioCodec) {
      const audioSource = new mb.MediaStreamAudioTrackSource(
        audioTrack as MediaStreamAudioTrack,
        {
          codec: audioCodec,
          quality: audioQuality,
        },
      );
      audioSource.errorPromise.catch(handleSourceError);
      output.addAudioTrack(audioSource);
    }

    await output.start();
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.abortController.abort();
    const output = this.output;
    this.output = null;
    if (output) {
      try {
        await output.cancel();
      } catch {
        // Ignore cancel errors during teardown
      }
    }
  }
}

export interface HlsFilePublisherOptions {
  file: File;
  video: HTMLMediaElement;
  masterUrl: string;
  publishToken: string;
  onError?: (err: Error) => void;
}

/**
 * Processes a local File directly with WebCodecs + mediabunny,
 * producing 1-second CMAF HLS segments paced ahead of the sharer's playhead and restarting
 * cleanly on seeks.
 */
export class HlsFilePublisher implements RelayPublisher {
  private readonly options: HlsFilePublisherOptions;
  private input: Input | null = null;
  private fileDuration = 0;
  private activeConversion: Conversion | null = null;
  private runAbortController: AbortController | null = null;
  private stopped = false;
  private epoch = 0;
  private mediaSequenceOffset = 0;
  private maxMediaSequenceSeen = 0;
  private runStartTime = 0;
  private videoTimeAtRunStart = 0;
  private maxSegmentDuration = HLS_SEGMENT_DURATION_SECONDS;

  constructor(options: HlsFilePublisherOptions) {
    this.options = options;
  }

  getDuration(): number {
    return this.fileDuration;
  }

  seekTo(time: number): void {
    if (this.stopped) {
      return;
    }
    const targetTime = Math.max(0, time);
    void this.startRun(targetTime).catch((err) => {
      if (!this.stopped) {
        const error = err instanceof Error ? err : new Error(String(err));
        console.error("[hlsFilePublisher] seek restart failed:", error);
        this.options.onError?.(error);
        void this.stop();
      }
    });
  }

  private async cancelCurrentRun(): Promise<void> {
    if (this.runAbortController) {
      this.runAbortController.abort();
      this.runAbortController = null;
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

  private rewriteDiscontinuityPlaylist(
    text: string,
    epoch: number,
    seqOffset: number,
    seenSegments: Set<string>,
    onNewSegmentDuration: (duration: number) => void,
  ): string {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const match = /^#EXTINF:([0-9.]+),/.exec(lines[i]);
      if (match) {
        const dur = Number(match[1]);
        const uri = lines[i + 1]?.trim();
        if (Number.isFinite(dur) && dur > 0) {
          this.maxSegmentDuration = Math.max(this.maxSegmentDuration, dur);
          if (uri && !seenSegments.has(uri)) {
            seenSegments.add(uri);
            onNewSegmentDuration(dur);
          }
        }
      }
    }
    let out = text.replace(/#EXT-X-MEDIA-SEQUENCE:(\d+)/, (_m, seqStr) => {
      const adjusted = Number(seqStr) + seqOffset;
      this.maxMediaSequenceSeen = Math.max(this.maxMediaSequenceSeen, adjusted);
      return `#EXT-X-MEDIA-SEQUENCE:${adjusted}`;
    });
    const targetDuration = Math.ceil(this.maxSegmentDuration);
    out = out.replace(
      /#EXT-X-TARGETDURATION:\d+/,
      `#EXT-X-TARGETDURATION:${targetDuration}`,
    );
    if (epoch > 1) {
      out = out.replace("#EXTINF:", "#EXT-X-DISCONTINUITY\n#EXTINF:");
    }
    return out;
  }

  private async waitForPlayhead(
    runElapsedTarget: number,
    signal: AbortSignal,
  ): Promise<void> {
    while (!this.stopped && !signal.aborted) {
      const playedSinceRunStart = Math.max(
        0,
        (this.options.video.currentTime || 0) - this.videoTimeAtRunStart,
      );
      if (runElapsedTarget <= playedSinceRunStart + FILE_LOOKAHEAD_SECONDS) {
        return;
      }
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
    if (epoch > 1) {
      this.mediaSequenceOffset = this.maxMediaSequenceSeen + HLS_PLAYLIST_WINDOW + 1;
    }
    const seqOffset = this.mediaSequenceOffset;
    const runAbort = new AbortController();
    this.runAbortController = runAbort;
    const signal = runAbort.signal;

    this.runStartTime = Math.max(0, startTime);
    this.videoTimeAtRunStart = this.options.video.currentTime || 0;

    const { masterUrl, publishToken } = this.options;
    const { baseDir, query } = parseMasterUrl(masterUrl);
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

    // Stream-copy (remux) whenever the track is already CMAF/MSE-compatible;
    // preserve source keyframe intervals and only transcode unsupported codecs.
    const canCopyVideo =
      primaryVideo.codec === "avc" ||
      primaryVideo.codec === "vp9" ||
      primaryVideo.codec === "av1";
    let videoOpts: Record<string, unknown> = {};
    if (!canCopyVideo) {
      const { width, height } = computeTargetDimensions(
        primaryVideo.displayWidth,
        primaryVideo.displayHeight,
      );
      const videoQuality = new mb.Quality({ bitrate: VIDEO_BITRATE });
      const videoCodec = await mb.getFirstEncodableVideoCodec(
        ["avc", "vp9", "av1"],
        {
          width,
          height,
          quality: videoQuality,
        },
      );
      if (!videoCodec) {
        throw new Error("No supported video encoder found for HLS relay.");
      }
      videoOpts = {
        codec: videoCodec,
        quality: videoQuality,
        width,
        height,
        fit: "contain",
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
        const audioQuality = new mb.Quality({ bitrate: AUDIO_BITRATE });
        const audioCodec = await mb.getFirstEncodableAudioCodec(["aac", "opus"], {
          numberOfChannels: Math.min(2, primaryAudio.numberOfChannels || 2),
          sampleRate: primaryAudio.sampleRate || 48000,
          quality: audioQuality,
        });
        if (audioCodec) {
          audioOpts = {
            codec: audioCodec,
            quality: audioQuality,
            numberOfChannels: Math.min(2, primaryAudio.numberOfChannels || 2),
          };
        }
      }
    }

    const seenSegments = new Set<string>();
    const publishedDurationByPlaylist = new Map<string, number>();
    const sendFile = createResilientHlsUploader({
      baseDir,
      query,
      publishToken,
      signal,
      isStopped: () => this.stopped,
      onAuthLost: () => this.stop(),
    });

    const uploadFile = async (
      filePath: string,
      buffer: ArrayBuffer,
      mimeType: string,
    ) => {
      if (this.stopped || signal.aborted) {
        return;
      }
      const cleanName = filePath.replace(/^\.?\//, "");
      const isMediaSegment =
        cleanName.endsWith(".m4s") && !cleanName.startsWith("init-");

      if (isMediaSegment) {
        const segMatch = /^segment-e\d+-(\d+)-/.exec(cleanName);
        const playlistKey = segMatch ? segMatch[1] : "1";
        const publishedDuration =
          publishedDurationByPlaylist.get(playlistKey) ?? 0;
        await this.waitForPlayhead(publishedDuration, signal);
        if (this.stopped || signal.aborted) {
          return;
        }
      }

      let body: ArrayBuffer | Uint8Array = buffer;
      if (cleanName.endsWith(".m3u8") && cleanName !== "master.m3u8") {
        const plMatch = /(\d+)\.m3u8$/.exec(cleanName);
        const playlistKey = plMatch ? plMatch[1] : "1";
        const text = new TextDecoder().decode(buffer);
        const adjusted = this.rewriteDiscontinuityPlaylist(
          text,
          epoch,
          seqOffset,
          seenSegments,
          (dur) => {
            publishedDurationByPlaylist.set(
              playlistKey,
              (publishedDurationByPlaylist.get(playlistKey) ?? 0) + dur,
            );
          },
        );
        body = new TextEncoder().encode(adjusted);
      }

      await sendFile(cleanName, body, mimeType);
    };

    const output = new mb.Output({
      format: new mb.HlsOutputFormat({
        segmentFormat: new mb.CmafOutputFormat(),
        targetDuration: HLS_SEGMENT_DURATION_SECONDS,
        live: true,
        maxLiveSegmentCount: HLS_PLAYLIST_WINDOW,
        getInitPath: ({ n }) => `init-e${epoch}-${n}.m4s`,
        getSegmentPath: ({ playlist, n }) =>
          `segment-e${epoch}-${playlist.n}-${n}.m4s`,
      }),
      target: new mb.PathedTarget(
        "master.m3u8",
        (req) =>
          new mb.BufferTarget({
            onFinalize: (buffer) => uploadFile(req.path, buffer, req.mimeType),
          }),
      ),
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
      throw new Error(
        "Unable to process this file for HLS relay (unsupported track format).",
      );
    }

    if (this.stopped || signal.aborted) {
      await conversion.cancel();
      return;
    }

    this.activeConversion = conversion;
    void conversion.execute().catch((err) => {
      if (
        this.stopped ||
        signal.aborted ||
        err instanceof mb.ConversionCanceledError ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      const error = err instanceof Error ? err : new Error(String(err));
      console.error("[hlsFilePublisher] conversion error:", error);
      this.options.onError?.(error);
      void this.stop();
    });
  }

  async start(): Promise<void> {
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

    await this.startRun(0);
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    await this.cancelCurrentRun();
    if (this.input) {
      this.input.dispose();
      this.input = null;
    }
  }
}
