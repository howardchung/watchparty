import type { Conversion, Input, Output } from "mediabunny";

export const HLS_SEGMENT_DURATION_SECONDS = 1;
const HLS_PLAYLIST_WINDOW = 6;
const FILE_LOOKAHEAD_SECONDS = 5;
const SEEK_DEBOUNCE_MS = 200;
const MAX_VIDEO_HEIGHT = 1080;
const VIDEO_BITRATE = 2_500_000;
const AUDIO_BITRATE = 128_000;

export interface RelayPublisher {
  start(): Promise<void>;
  stop(): Promise<void>;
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

function waitForVideoTrack(
  stream: MediaStream,
  signal: AbortSignal,
  timeoutMs = 10_000,
): Promise<MediaStreamTrack> {
  const existing = stream.getVideoTracks()[0];
  if (existing) {
    return Promise.resolve(existing);
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      stream.removeEventListener("addtrack", onAddTrack);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const onAddTrack = (e: MediaStreamTrackEvent) => {
      if (e.track.kind === "video") {
        cleanup();
        resolve(e.track);
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for video track"));
    }, timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    stream.addEventListener("addtrack", onAddTrack);
  });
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

    const videoTrack = await waitForVideoTrack(stream, signal);
    if (this.stopped) {
      return;
    }

    // Brief yield so captureStream() can attach its audio track alongside the video track
    if (stream.getAudioTracks().length === 0) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (this.stopped) {
      return;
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

    const uploadFile = async (
      filePath: string,
      buffer: ArrayBuffer,
      mimeType: string,
    ) => {
      if (this.stopped) {
        return;
      }
      const cleanName = filePath.replace(/^\.?\//, "");
      const uploadUrl = `${baseDir}/${encodeURIComponent(cleanName)}${query}`;
      const resp = await fetch(uploadUrl, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${publishToken}`,
          "Content-Type": mimeType,
        },
        body: buffer,
        signal,
      });
      if (!resp.ok) {
        if (resp.status === 404 || resp.status === 403) {
          // Stream was ended on the server
          await this.stop();
          return;
        }
        throw new Error(
          `HLS relay upload failed for ${cleanName}: HTTP ${resp.status}`,
        );
      }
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
 * Processes a local File directly with WebCodecs + mediabunny (no video.captureStream()),
 * producing 1-second CMAF HLS segments paced ahead of the sharer's playhead and restarting
 * cleanly on seeks.
 */
export class HlsFilePublisher implements RelayPublisher {
  private readonly options: HlsFilePublisherOptions;
  private input: Input | null = null;
  private activeConversion: Conversion | null = null;
  private runAbortController: AbortController | null = null;
  private seekDebounceTimer: number | undefined = undefined;
  private stopped = false;
  private epoch = 0;
  private mediaSequenceOffset = 0;
  private maxMediaSequenceSeen = 0;
  private runStartTime = 0;
  private runPublishedUntil = 0;
  private onSeekingBound: () => void;

  constructor(options: HlsFilePublisherOptions) {
    this.options = options;
    this.onSeekingBound = () => this.handleSeeking();
  }

  private handleSeeking(): void {
    if (this.stopped) {
      return;
    }
    window.clearTimeout(this.seekDebounceTimer);
    this.seekDebounceTimer = window.setTimeout(() => {
      if (this.stopped) {
        return;
      }
      const targetTime = this.options.video.currentTime || 0;
      // Only restart if seeking outside the window already published by the current run
      const withinWindow =
        targetTime >= this.runStartTime - 1 &&
        targetTime <= this.runPublishedUntil + 2;
      if (!withinWindow) {
        void this.startRun(targetTime).catch((err) => {
          if (!this.stopped) {
            const error = err instanceof Error ? err : new Error(String(err));
            console.error("[hlsFilePublisher] seek restart failed:", error);
            this.options.onError?.(error);
            void this.stop();
          }
        });
      }
    }, SEEK_DEBOUNCE_MS);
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
  ): string {
    let out = text.replace(/#EXT-X-MEDIA-SEQUENCE:(\d+)/, (_m, seqStr) => {
      const adjusted = Number(seqStr) + seqOffset;
      this.maxMediaSequenceSeen = Math.max(this.maxMediaSequenceSeen, adjusted);
      return `#EXT-X-MEDIA-SEQUENCE:${adjusted}`;
    });
    if (epoch > 1) {
      out = out.replace("#EXTINF:", "#EXT-X-DISCONTINUITY\n#EXTINF:");
    }
    return out;
  }

  private async waitForPlayhead(
    targetFileTime: number,
    signal: AbortSignal,
  ): Promise<void> {
    while (
      !this.stopped &&
      !signal.aborted &&
      targetFileTime > (this.options.video.currentTime || 0) + FILE_LOOKAHEAD_SECONDS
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
    if (epoch > 1) {
      this.mediaSequenceOffset = this.maxMediaSequenceSeen + HLS_PLAYLIST_WINDOW + 1;
    }
    const seqOffset = this.mediaSequenceOffset;
    const runAbort = new AbortController();
    this.runAbortController = runAbort;
    const signal = runAbort.signal;

    this.runStartTime = Math.max(0, startTime);
    this.runPublishedUntil = this.runStartTime;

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

    const primaryAudio = await this.input.getPrimaryAudioTrack();
    const audioQuality = new mb.Quality({ bitrate: AUDIO_BITRATE });
    let audioCodec: "aac" | "opus" | null = null;
    if (primaryAudio && typeof AudioEncoder !== "undefined") {
      audioCodec = (await mb.getFirstEncodableAudioCodec(["aac", "opus"], {
        numberOfChannels: Math.min(2, primaryAudio.numberOfChannels || 2),
        sampleRate: primaryAudio.sampleRate || 48000,
        quality: audioQuality,
      })) as "aac" | "opus" | null;
    }

    let uploadedSegmentCount = 0;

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
        uploadedSegmentCount += 1;
        const segmentEndTime =
          this.runStartTime + uploadedSegmentCount * HLS_SEGMENT_DURATION_SECONDS;
        await this.waitForPlayhead(segmentEndTime, signal);
        if (this.stopped || signal.aborted) {
          return;
        }
        this.runPublishedUntil = segmentEndTime;
      }

      let body: BodyInit = buffer;
      if (cleanName.endsWith(".m3u8") && cleanName !== "master.m3u8") {
        const text = new TextDecoder().decode(buffer);
        const adjusted = this.rewriteDiscontinuityPlaylist(
          text,
          epoch,
          seqOffset,
        );
        body = new TextEncoder().encode(adjusted);
      }

      const uploadUrl = `${baseDir}/${encodeURIComponent(cleanName)}${query}`;
      const resp = await fetch(uploadUrl, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${publishToken}`,
          "Content-Type": mimeType,
        },
        body,
        signal,
      });
      if (!resp.ok) {
        if (resp.status === 404 || resp.status === 403) {
          await this.stop();
          return;
        }
        throw new Error(
          `HLS relay upload failed for ${cleanName}: HTTP ${resp.status}`,
        );
      }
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
      video: {
        codec: videoCodec,
        quality: videoQuality,
        keyFrameInterval: HLS_SEGMENT_DURATION_SECONDS,
        width,
        height,
        fit: "contain",
      },
      audio: primaryAudio
        ? primaryAudio.codec === "aac" &&
          (primaryAudio.numberOfChannels ?? 2) <= 2
          ? {}
          : audioCodec
            ? {
                codec: audioCodec,
                quality: audioQuality,
                numberOfChannels: Math.min(2, primaryAudio.numberOfChannels || 2),
              }
            : { discard: true }
        : { discard: true },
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
    if (!isHlsPublishSupported()) {
      throw new Error(
        "Your browser doesn't support WebCodecs, which is required for HLS relay publishing.",
      );
    }

    await ensureAc3Decoder();
    if (this.stopped) {
      return;
    }

    const mb = await import("mediabunny");
    if (this.stopped) {
      return;
    }

    this.input = new mb.Input({
      formats: mb.ALL_FORMATS,
      source: new mb.BlobSource(this.options.file),
    });

    this.options.video.addEventListener("seeking", this.onSeekingBound);
    await this.startRun(this.options.video.currentTime || 0);
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    window.clearTimeout(this.seekDebounceTimer);
    this.options.video.removeEventListener("seeking", this.onSeekingBound);
    await this.cancelCurrentRun();
    if (this.input) {
      this.input.dispose();
      this.input = null;
    }
  }
}
