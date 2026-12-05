import type { Output } from "mediabunny";
import { computeTargetDimensions } from "./mediaTracks";

export const HLS_SEGMENT_DURATION_SECONDS = 1;
const HLS_PLAYLIST_WINDOW = 6;
const VIDEO_BITRATE = 2_500_000;
const AUDIO_BITRATE = 128_000;

export interface RelayPublisher {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export const isHlsPublishSupported = (): boolean => {
  const w = window as unknown as Record<string, unknown>;
  return typeof w.VideoEncoder !== "undefined";
};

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
  eventPlaylist?: boolean;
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

    const { stream, masterUrl, publishToken, eventPlaylist } = this.options;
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
      let payload: ArrayBuffer | Uint8Array = buffer;
      if (
        eventPlaylist &&
        cleanName.endsWith(".m3u8") &&
        cleanName !== "master.m3u8"
      ) {
        const text = new TextDecoder().decode(buffer);
        if (!text.includes("#EXT-X-PLAYLIST-TYPE:")) {
          const updated = text.replace(
            "#EXT-X-TARGETDURATION:",
            "#EXT-X-PLAYLIST-TYPE:EVENT\n#EXT-X-TARGETDURATION:",
          );
          payload = new TextEncoder().encode(updated);
        }
      }
      await sendFile(cleanName, payload, mimeType);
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
        maxLiveSegmentCount: eventPlaylist ? Infinity : HLS_PLAYLIST_WINDOW,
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
