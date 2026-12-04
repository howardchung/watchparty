import type { InputAudioTrack } from "mediabunny";

export type Mediabunny = typeof import("mediabunny");

const MAX_VIDEO_HEIGHT = 1080;

let ac3Promise: Promise<void> | undefined;
export function ensureAc3Decoder(): Promise<void> {
  if (!ac3Promise) {
    ac3Promise = import("@mediabunny/ac3")
      .then(({ registerAc3Decoder }) => {
        registerAc3Decoder();
      })
      .catch((e) => {
        console.warn("[mediaTracks] AC-3 decoder unavailable", e);
      });
  }
  return ac3Promise;
}

/** An audio track in the source file that can be selected for playback. */
export interface AudioTrackInfo {
  /** Identifies the track within the file. Pass to selectAudioTrack() */
  id: number;
  /** Human readable description, unique among the file's tracks, e.g. "Japanese · Commentary · AC-3 5.1" */
  label: string;
  /** ISO 639-2 language code from the file, "und" if unknown */
  languageCode: string;
  /** The track's title from the file, if any */
  name: string | null;
  codec: string | null;
  channels: number;
}

const CODEC_NAMES: Record<string, string> = {
  aac: "AAC",
  mp3: "MP3",
  opus: "Opus",
  vorbis: "Vorbis",
  flac: "FLAC",
  ac3: "AC-3",
  eac3: "E-AC-3",
  dts: "DTS",
};

const channelLabel = (channels: number): string => {
  switch (channels) {
    case 0:
      return "";
    case 1:
      return "Mono";
    case 2:
      return "Stereo";
    case 6:
      return "5.1";
    case 8:
      return "7.1";
    default:
      return `${channels}ch`;
  }
};

/** Turns a language code from a media file (usually ISO 639-2, e.g. "jpn") into a name like "Japanese". */
export const languageName = (code: string): string | undefined => {
  if (!code || code === "und") {
    return undefined;
  }
  try {
    return new Intl.DisplayNames(undefined, {
      type: "language",
      fallback: "none",
    }).of(code);
  } catch {
    return undefined;
  }
};

/** Builds the list shown to the user, with labels made unique so identical-looking tracks can still be told apart. */
export const describeAudioTracks = (
  tracks: Pick<
    InputAudioTrack,
    "id" | "languageCode" | "name" | "codec" | "numberOfChannels"
  >[],
): AudioTrackInfo[] => {
  const infos = tracks.map((track, index): AudioTrackInfo => {
    const language =
      languageName(track.languageCode) ??
      (track.languageCode && track.languageCode !== "und"
        ? track.languageCode.toUpperCase()
        : undefined);
    const name = track.name?.trim() || undefined;
    const format = [
      track.codec
        ? (CODEC_NAMES[track.codec] ?? track.codec.toUpperCase())
        : "",
      channelLabel(track.numberOfChannels),
    ]
      .filter(Boolean)
      .join(" ");
    const parts = [
      language,
      // Titles often just repeat the language ("English")
      name && name.toLowerCase() !== language?.toLowerCase() ? name : undefined,
      format || undefined,
    ].filter(Boolean);
    return {
      id: track.id,
      label: parts.length ? parts.join(" · ") : `Track ${index + 1}`,
      languageCode: track.languageCode,
      name: track.name,
      codec: track.codec,
      channels: track.numberOfChannels,
    };
  });
  // e.g. two plain "English · AAC Stereo" tracks
  const seen = new Map<string, number>();
  infos.forEach((info) =>
    seen.set(info.label, (seen.get(info.label) ?? 0) + 1),
  );
  return infos.map((info, index) => {
    if ((seen.get(info.label) ?? 0) < 2) {
      return info;
    }
    return { ...info, label: `${info.label} (#${index + 1})` };
  });
};

export function toEven(n: number): number {
  return Math.max(2, Math.floor(n / 2) * 2);
}

export function computeTargetDimensions(
  width: number | undefined,
  height: number | undefined,
  maxHeight = MAX_VIDEO_HEIGHT,
): { width: number; height: number } {
  if (!width || !height || width <= 0 || height <= 0) {
    return { width: 1280, height: 720 };
  }
  let w = width;
  let h = height;
  if (h > maxHeight) {
    const scale = maxHeight / h;
    w = w * scale;
    h = maxHeight;
  }
  return { width: toEven(w), height: toEven(h) };
}
