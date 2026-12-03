import type { Output } from "mediabunny";

export const HLS_SEGMENT_DURATION_SECONDS = 1;
const HLS_PLAYLIST_WINDOW = 6;
const MAX_VIDEO_HEIGHT = 1080;
const VIDEO_BITRATE = 2_500_000;
const AUDIO_BITRATE = 128_000;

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
export class HlsPublisher {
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
