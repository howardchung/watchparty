//@ts-expect-error
import canAutoplay from "can-autoplay";
import { MD5 } from "./md5";
import firebase from "firebase/compat/app";
import config from "../config";
import { cyrb53 } from "./hash";
import React from "react";

export function formatTimestamp(input: any, zeroTime?: number): string {
  if (
    input === null ||
    input === undefined ||
    input === false ||
    Number.isNaN(input) ||
    input === Infinity
  ) {
    return "";
  }
  if (zeroTime) {
    return new Date((zeroTime + input) * 1000).toLocaleTimeString();
  }
  let hours = Math.abs(Math.trunc(Number(input) / 3600));
  let minutes = Math.abs(Math.trunc(Number(input) / 60) % 60)
    .toString()
    .padStart(2, "0");
  let seconds = Math.abs(Math.trunc(Number(input) % 60))
    .toString()
    .padStart(2, "0");
  return `${Number(input) < 0 ? "-" : ""}${hours ? `${hours}:` : ""}${minutes}:${seconds}`;
}

export function formatSpeed(input: number) {
  if (input >= 1000000) {
    return (input / 1000000).toFixed(2) + " MB/s";
  }
  if (input >= 1000) {
    return (input / 1000).toFixed(0) + " KB/s";
  }
  return input + " B/s";
}

export function formatSize(input: number) {
  if (input >= 1000000000) {
    return (input / 1000000000).toFixed(2) + " GB";
  }
  if (input >= 1000000) {
    return (input / 1000000).toFixed(2) + " MB";
  }
  if (input >= 1000) {
    return (input / 1000).toFixed(0) + " KB";
  }
  return input + " B";
}

export const colorMappings: StringDict = {
  red: "B03060",
  orange: "FE9A76",
  yellow: "FFD700",
  olive: "32CD32",
  green: "016936",
  teal: "008080",
  blue: "0E6EB8",
  violet: "EE82EE",
  purple: "B413EC",
  pink: "FF1493",
  brown: "A52A2A",
  grey: "A0A0A0",
};

export const softWhite = "whitesmoke";

let colorCache: NumberDict = {};
export function getColorForString(id: string) {
  let colors = Object.keys(colorMappings);
  if (colorCache[id]) {
    return colors[colorCache[id]];
  }
  colorCache[id] = Math.abs(cyrb53(id)) % colors.length;
  return colors[colorCache[id]];
}

export function getColorForStringHex(id: string) {
  return colorMappings[getColorForString(id)];
}

export const getFbPhoto = (fbId: string) =>
  `https://graph.facebook.com/${fbId}/picture?type=normal`;

export const isYouTube = (input: string) => {
  return (
    input.startsWith("https://www.youtube.com/") ||
    input.startsWith("https://youtu.be/")
  );
};

export const isHttp = (input: string) => {
  return input.startsWith("http");
};

export const isMagnet = (input: string) => {
  return input.startsWith("magnet:");
};

const TWITCH_CHANNEL_RE = /^[a-zA-Z0-9_]{1,25}$/;
const TWITCH_RESERVED_PATHS = new Set([
  "activate",
  "bits",
  "broadcast",
  "communities",
  "creatorcamp",
  "dashboard",
  "directory",
  "downloads",
  "drops",
  "embed",
  "friends",
  "inventory",
  "jobs",
  "login",
  "logout",
  "messages",
  "moderator",
  "p",
  "payments",
  "popout",
  "prime",
  "privacy",
  "products",
  "safety",
  "search",
  "settings",
  "signup",
  "store",
  "subscriptions",
  "team",
  "terms",
  "turbo",
  "u",
  "videos",
  "wallet",
]);

export const getTwitchChannel = (input: string): string | null => {
  try {
    const url = new URL(input);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    const host = url.hostname.toLowerCase();
    if (
      host !== "twitch.tv" &&
      host !== "www.twitch.tv" &&
      host !== "m.twitch.tv"
    ) {
      return null;
    }
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments.length !== 1) {
      return null;
    }
    const channel = segments[0].toLowerCase();
    return TWITCH_CHANNEL_RE.test(channel) &&
      !TWITCH_RESERVED_PATHS.has(channel)
      ? channel
      : null;
  } catch {
    return null;
  }
};

export const isTwitch = (input: string) => {
  return getTwitchChannel(input) !== null;
};

export const getTwitchChannelFromProxyUrl = (input: string): string | null => {
  try {
    const url = input.startsWith("/")
      ? new URL(input, window.location.origin)
      : new URL(input);
    const match = url.pathname.match(
      /^\/twitch\/([a-zA-Z0-9_]{1,25})\/master\.m3u8$/,
    );
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
};

// Direct links to video files, i.e. things the browser can fetch and play (or convert) as a plain media file.
// Excludes pages/streams that are resolved or played by dedicated players (YouTube, Twitch, HLS, DASH, Reddit
// links that the server resolves, etc.)
export const isDirectVideoUrl = (input: string) => {
  return (
    isHttp(input) &&
    !isYouTube(input) &&
    !isTwitch(input) &&
    !isHls(input) &&
    !isDash(input) &&
    !isMpegTs(input) &&
    !/^https?:\/\/(www\.|old\.)?reddit\.com(\/|$)/.test(input)
  );
};

// Files smaller than this are assumed not to be the video we want (samples, subtitles, NFOs, etc.)
export const MIN_VIDEO_FILE_BYTES = 10 * 1024 * 1024;

export const isLargeVideoFile = (file?: { length?: number } | null) => {
  return typeof file?.length === "number" && file.length >= MIN_VIDEO_FILE_BYTES;
};

// If exactly one file in a multi-file source (e.g. a torrent) is big enough to plausibly be the video, return it
// so it can be played without asking the user to choose.
export const pickSingleLargeFile = <T extends { length: number }>(
  files: T[],
): T | undefined => {
  const large = files.filter((f) => isLargeVideoFile(f));
  return large.length === 1 ? large[0] : undefined;
};

const STREAM_FILE_SIZES_PREFIX = "watchparty-stream-sizes:";
const streamFileSizesCache = new Map<string, number[]>();

export const getStreamDataUrl = (input: string) => {
  if (!input.includes("/stream?torrent=")) {
    return undefined;
  }
  return input
    .replace("/stream?torrent=", "/data?torrent=")
    .replace(/&fileIndex=\d+$/, "");
};

export const cacheStreamFileSizes = (
  dataUrl: string,
  files: { length: number }[],
) => {
  const sizes = files.map((f) => f.length);
  streamFileSizesCache.set(dataUrl, sizes);
  try {
    window.sessionStorage.setItem(
      STREAM_FILE_SIZES_PREFIX + dataUrl,
      JSON.stringify(sizes),
    );
  } catch {
    // Ignore storage errors (e.g. quota exceeded or private browsing)
  }
};

export const getCachedStreamFileSizes = (mediaUrl: string) => {
  const dataUrl = getStreamDataUrl(mediaUrl);
  if (!dataUrl) {
    return undefined;
  }
  const cached = streamFileSizesCache.get(dataUrl);
  if (cached) {
    return cached;
  }
  try {
    const raw = window.sessionStorage.getItem(
      STREAM_FILE_SIZES_PREFIX + dataUrl,
    );
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        streamFileSizesCache.set(dataUrl, parsed);
        return parsed;
      }
    }
  } catch {
    // Ignore storage/parse errors
  }
  return undefined;
};

export const isHls = (input: string) => {
  return input.includes(".m3u8");
};

export const isDash = (input: string) => {
  return input.includes(".mpd");
};

export const isMpegTs = (input: string) => {
  return input.includes(".mpegts");
};

export const isScreenShare = (input: string) => {
  return input.startsWith("screenshare://");
};

export const isFileShare = (input: string) => {
  return input.startsWith("fileshare://");
};

export const isVBrowser = (input: string) => {
  return input.startsWith("vbrowser://");
};

export async function testAutoplay() {
  const result = await canAutoplay.video();
  return result.result;
}

export function decodeEntities(input: string) {
  const doc = new DOMParser().parseFromString(input, "text/html");
  return doc.documentElement.textContent;
}

export const debounce = (callback: Function, wait = 500) => {
  let timeoutId: any = null;
  return (...args: any[]) => {
    window.clearTimeout(timeoutId);
    timeoutId = window.setTimeout(() => {
      callback(...args);
    }, wait);
  };
};

export const getDefaultPicture = (name: string, background = "a0a0a0") => {
  return `https://ui-avatars.com/api/?name=${name}&background=${background}&size=256&color=ffffff`;
};

export const isMobile = () => {
  return window.screen.width <= 600;
};

export function shuffle(array: any[]) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * i);
    const temp = array[i];
    array[i] = array[j];
    array[j] = temp;
  }
}

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

const ICE_REFRESH_BUFFER_MS = 5 * 60 * 1000;

let currentIceRoomId: string | null = null;
let cachedIceServers: {
  roomId: string | null;
  servers: RTCIceServer[];
  expiresAt: number;
} | null = null;
let inflightIceServers: Promise<RTCIceServer[]> | null = null;

export const setIceServersRoomId = (roomId: string | null) => {
  if (currentIceRoomId !== roomId) {
    currentIceRoomId = roomId;
    cachedIceServers = null;
    inflightIceServers = null;
  }
};

export const iceServers = (): RTCIceServer[] =>
  cachedIceServers?.roomId === currentIceRoomId
    ? cachedIceServers.servers
    : DEFAULT_ICE_SERVERS;

export const getIceServers = async (): Promise<RTCIceServer[]> => {
  const roomId = currentIceRoomId;
  if (
    cachedIceServers &&
    cachedIceServers.roomId === roomId &&
    Date.now() < cachedIceServers.expiresAt - ICE_REFRESH_BUFFER_MS
  ) {
    return cachedIceServers.servers;
  }
  if (inflightIceServers) {
    return inflightIceServers;
  }
  const query = roomId ? `?roomId=${encodeURIComponent(roomId)}` : "";
  inflightIceServers = fetch(serverPath + "/iceServers" + query)
    .then(async (resp) => {
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as {
        iceServers?: RTCIceServer[];
        expiresAt?: number;
      };
      if (!Array.isArray(data?.iceServers) || data.iceServers.length === 0) {
        throw new Error("Empty iceServers response");
      }
      const expiresAt =
        typeof data.expiresAt === "number"
          ? data.expiresAt
          : Date.now() + 60 * 60 * 1000;
      if (currentIceRoomId === roomId) {
        cachedIceServers = { roomId, servers: data.iceServers, expiresAt };
      }
      return data.iceServers;
    })
    .catch((err) => {
      console.warn("Failed to fetch /iceServers, falling back to STUN:", err);
      return cachedIceServers?.roomId === roomId
        ? cachedIceServers.servers
        : DEFAULT_ICE_SERVERS;
    })
    .finally(() => {
      inflightIceServers = null;
    });
  return inflightIceServers;
};

export const serverPath =
  config.VITE_SERVER_HOST ||
  `${window.location.protocol}//${
    config.NODE_ENV === "development"
      ? `${window.location.hostname}:8080`
      : window.location.host
  }`;

export async function getMediaPathResults(
  mediaPath: string,
  query: string,
): Promise<SearchResult[]> {
  let results: SearchResult[] = [];
  // if (mediaPath.includes('s3.')) {
  //   const response = await fetch(mediaPath);
  //   // S3-style buckets return data in XML
  //   const xml = await response.text();
  //   const parser = new XMLParser();
  //   const data = parser.parse(xml);
  //   let filtered = data.ListBucketResult.Contents.filter(
  //     // Exclude subdirectories
  //     (file: any) => !file.Key.includes('/'),
  //   );
  //   results = filtered.map((file: any) => ({
  //     url: mediaPath + '/' + file.Key,
  //     name: mediaPath + '/' + file.Key,
  //   }));
  // } else
  if (mediaPath.startsWith("https://www.youtube.com/playlist?list=")) {
    // https://www.youtube.com/playlist?list=<playlist ID>
    const playlistID = mediaPath.split(
      "https://www.youtube.com/playlist?list=",
    )[1];
    const response = await fetch(serverPath + "/youtubePlaylist/" + playlistID);
    results = await response.json();
  } else {
    // Assume it's a text list of URLs
    const response = await fetch(mediaPath);
    const text = await response.text();
    results = text
      .split("\n")
      .map((line) => ({ url: line, name: line, duration: 0, type: "file" }));
  }
  return results.filter((res) => res.url);
}

export async function getStreamPathResults(
  streamPath: string,
  query: string,
): Promise<SearchResult[]> {
  const response = await fetch(
    streamPath + `/${query ? "search" : "top"}?q=` + encodeURIComponent(query),
  );
  const data = await response.json();
  return data.map((d: any, i: number) => ({
    ...d,
    url: d.magnet ?? String(i),
  }));
}

export async function getYouTubeResults(
  query: string,
): Promise<SearchResult[]> {
  const response = await fetch(
    serverPath + "/youtube?q=" + encodeURIComponent(query),
  );
  const data = await response.json();
  return data.map((d: any) => ({ ...d, type: "youtube" }));
}

export async function openFileSelector(accept?: string) {
  return new Promise<FileList | null>((resolve) => {
    // Create an input element
    const inputElement = document.createElement("input");

    // Set its type to file
    inputElement.type = "file";

    // Set accept to the file types you want the user to select.
    // Include both the file extension and the mime type
    if (accept) {
      inputElement.accept = accept;
    }

    // set onchange event to call callback when user has selected file
    inputElement.addEventListener("change", () => {
      resolve(inputElement.files);
    });

    // dispatch a click event to open the file dialog
    inputElement.dispatchEvent(new MouseEvent("click"));
  });
}

export function getOrCreateClientToken() {
  let token = window.localStorage.getItem("watchparty-clienttoken");
  if (!token) {
    // Reuse existing private sessionId if present so returning users keep a stable token
    token =
      window.localStorage.getItem("watchparty-sessionid") || createUuid();
    window.localStorage.setItem("watchparty-clienttoken", token);
  }
  return token;
}

export function addAndSavePassword(roomId: string, password: string) {
  const newPasswords = {
    ...getSavedPasswords(),
    [roomId]: password,
  };
  window.localStorage.setItem(
    "watchparty-passwords",
    JSON.stringify(newPasswords),
  );
}

export function getSavedPasswords(): Record<string, string> {
  try {
    const savedPasswordsString =
      window.localStorage.getItem("watchparty-passwords") ?? "{}";
    const savedPasswords = JSON.parse(savedPasswordsString);
    return savedPasswords;
  } catch (e) {
    console.warn("[ALERT] Could not parse saved passwords");
  }
  return {};
}

export function createUuid() {
  return crypto.randomUUID ? crypto.randomUUID() : uuidv4();
}

export function calculateMedian(array: number[]): number {
  // Check If Data Exists
  if (array.length >= 1) {
    // Sort Array
    array = array.sort((a: number, b: number) => {
      return a - b;
    });

    // Array Length: Even
    if (array.length % 2 === 0) {
      // Average Of Two Middle Numbers
      return (array[array.length / 2 - 1] + array[array.length / 2]) / 2;
    }
    // Array Length: Odd
    else {
      // Middle Number
      return array[(array.length - 1) / 2];
    }
  }
  return 0;
}

export async function getUserImage(
  user: firebase.User,
): Promise<string | null> {
  // Check if user has a Gravatar
  const hash = user.email ? MD5.hash(user.email) : "";
  if (user.email) {
    const gravatar = `https://www.gravatar.com/avatar/${hash}?d=404&s=256`;
    const response = await fetch(gravatar);
    if (response.ok) {
      return gravatar;
    }
  }
  if (user.photoURL) {
    return user.photoURL + "?height=256&width=256";
  }
  return `https://www.gravatar.com/avatar/${hash}?d=identicon`;
}

export const getFileName = (input: string) => {
  return input.split("/").slice(-1)[0];
};

export const isEmojiString = (input?: string): boolean => {
  return /^(\u00a9|\u00ae|[\u2000-\u3300]|\ud83c[\ud000-\udfff]|\ud83d[\ud000-\udfff]|\ud83e[\ud000-\udfff])+$/g.test(
    input ?? "",
  );
};

function uuidv4() {
  return "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
    (
      +c ^
      (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (+c / 4)))
    ).toString(16),
  );
}

// Subtract header, URL row, button row, 3 gaps, controls
export const VIDEO_MAX_HEIGHT_CSS =
  "calc(100vh - 64px - 36px - 36px - 4px - 4px - 4px - 32px)";
