const TWITCH_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
const PLAYBACK_ACCESS_TOKEN_HASH =
  "0828119ded1c13477966434e15800ff57ddacf13ba1911c129dc2200705b0712";

const MASTER_CACHE_TTL_MS = 20 * 1000;

const CHANNEL_RE = /^[a-zA-Z0-9_]{1,32}$/;
const VOD_ID_RE = /^[0-9]{1,20}$/;

const RESERVED_TWITCH_PATHS = new Set([
  "directory",
  "downloads",
  "drops",
  "embed",
  "friends",
  "inventory",
  "jobs",
  "login",
  "messages",
  "moderator",
  "p",
  "popout",
  "search",
  "settings",
  "signup",
  "subscriptions",
  "turbo",
  "videos",
  "wallet",
]);

const PROXY_HOST_RE =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

const ALLOWED_PROXY_HOST_SUFFIXES = [
  ".ttvnw.net",
  ".jtvnw.net",
  ".cloudfront.net",
  ".akamaized.net",
  ".twitchcdn.net",
];

export type ParsedTwitchTarget =
  | { kind: "live"; channel: string }
  | { kind: "vod"; vodId: string; startSeconds?: number };

export function parseTwitchTimestamp(raw: string | null): number | undefined {
  if (!raw) {
    return undefined;
  }
  if (/^\d+$/.test(raw)) {
    return Number(raw);
  }
  const match = raw.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
  if (!match || (!match[1] && !match[2] && !match[3])) {
    return undefined;
  }
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  return hours * 3600 + minutes * 60 + seconds;
}

export function parseTwitchUrl(input: string): ParsedTwitchTarget | null {
  if (!input) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return null;
  }
  const hostname = url.hostname.toLowerCase();
  if (
    hostname !== "twitch.tv" &&
    hostname !== "www.twitch.tv" &&
    hostname !== "m.twitch.tv"
  ) {
    return null;
  }

  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) {
    return null;
  }

  // VOD: /videos/<id> or /<channel>/video/<id> or /<channel>/v/<id>
  if (segments[0] === "videos" && segments.length === 2) {
    if (!VOD_ID_RE.test(segments[1])) {
      return null;
    }
    return {
      kind: "vod",
      vodId: segments[1],
      startSeconds: parseTwitchTimestamp(url.searchParams.get("t")),
    };
  }
  if (
    segments.length === 3 &&
    (segments[1] === "video" || segments[1] === "v") &&
    VOD_ID_RE.test(segments[2])
  ) {
    return {
      kind: "vod",
      vodId: segments[2],
      startSeconds: parseTwitchTimestamp(url.searchParams.get("t")),
    };
  }

  // Live channel: /<channel>
  if (segments.length === 1) {
    const channel = segments[0].toLowerCase();
    if (RESERVED_TWITCH_PATHS.has(channel) || !CHANNEL_RE.test(channel)) {
      return null;
    }
    return { kind: "live", channel };
  }

  return null;
}

export function isValidTwitchChannel(channel: string): boolean {
  const lower = channel.toLowerCase();
  return CHANNEL_RE.test(lower) && !RESERVED_TWITCH_PATHS.has(lower);
}

export function isValidTwitchVodId(vodId: string): boolean {
  return VOD_ID_RE.test(vodId);
}

export function isAllowedTwitchProxyHost(host: string): boolean {
  if (!PROXY_HOST_RE.test(host)) {
    return false;
  }
  const lower = host.toLowerCase();
  return ALLOWED_PROXY_HOST_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function buildProxyUri(target: URL, proxyPrefix = ""): string {
  const params = new URLSearchParams(target.search);
  params.set("host", target.hostname.toLowerCase());
  const prefix = proxyPrefix.replace(/\/$/, "");
  return `${prefix}/proxy${target.pathname}?${params.toString()}`;
}

export function rewriteHlsPlaylist(
  playlist: string,
  upstreamUrl: URL,
  options?: { proxyPrefix?: string; ensureEndlist?: boolean },
): string {
  const proxyPrefix = options?.proxyPrefix ?? "";

  const rewriteUri = (rawUri: string): string => {
    try {
      const resolved = new URL(rawUri, upstreamUrl);
      if (
        (resolved.protocol === "https:" || resolved.protocol === "http:") &&
        isAllowedTwitchProxyHost(resolved.hostname)
      ) {
        return buildProxyUri(resolved, proxyPrefix);
      }
    } catch {
      // Leave unparseable URIs untouched
    }
    return rawUri;
  };

  let rewritten = playlist
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return line;
      }
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
          return `URI="${rewriteUri(uri)}"`;
        });
      }
      return rewriteUri(trimmed);
    })
    .join("\n");

  if (options?.ensureEndlist && !rewritten.includes("#EXT-X-ENDLIST")) {
    if (!rewritten.endsWith("\n")) {
      rewritten += "\n";
    }
    rewritten += "#EXT-X-ENDLIST\n";
  }

  return rewritten;
}

interface PlaybackAccessToken {
  value: string;
  signature: string;
}

export async function getTwitchPlaybackAccessToken(
  id: string,
  isVod: boolean,
  fetchFn: typeof fetch = fetch,
): Promise<PlaybackAccessToken> {
  const resp = await fetchFn("https://gql.twitch.tv/gql", {
    method: "POST",
    headers: {
      "Client-ID": TWITCH_CLIENT_ID,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      operationName: "PlaybackAccessToken",
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash: PLAYBACK_ACCESS_TOKEN_HASH,
        },
      },
      variables: {
        isLive: !isVod,
        login: isVod ? "" : id,
        isVod,
        vodID: isVod ? id : "",
        playerType: "embed",
      },
    }),
  });

  if (!resp.ok) {
    throw new Error(`Twitch GQL returned HTTP ${resp.status}`);
  }
  const body = (await resp.json()) as {
    data?: {
      streamPlaybackAccessToken?: PlaybackAccessToken | null;
      videoPlaybackAccessToken?: PlaybackAccessToken | null;
    };
  };
  const token = isVod
    ? body?.data?.videoPlaybackAccessToken
    : body?.data?.streamPlaybackAccessToken;
  if (!token?.value || !token?.signature) {
    throw new Error("Twitch stream or VOD is unavailable");
  }
  return token;
}

interface CachedPlaylist {
  playlist: string;
  expiresAt: number;
}

const masterCache = new Map<string, CachedPlaylist>();
const masterInflight = new Map<string, Promise<string>>();

export function resetTwitchCache(): void {
  masterCache.clear();
  masterInflight.clear();
}

export async function fetchTwitchMasterPlaylist(
  kind: "live" | "vod",
  id: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const isVod = kind === "vod";
  const token = await getTwitchPlaybackAccessToken(id, isVod, fetchFn);
  const usherUrl = new URL(
    `https://usher.ttvnw.net/${isVod ? "vod" : "api/channel/hls"}/${encodeURIComponent(id)}.m3u8`,
  );
  usherUrl.searchParams.set("client_id", TWITCH_CLIENT_ID);
  usherUrl.searchParams.set("token", token.value);
  usherUrl.searchParams.set("sig", token.signature);
  usherUrl.searchParams.set("allow_source", "true");
  usherUrl.searchParams.set("allow_audio_only", "true");
  usherUrl.searchParams.set("fast_bread", "true");
  usherUrl.searchParams.set("p", String(Math.floor(Math.random() * 1e7)));

  const resp = await fetchFn(usherUrl.toString());
  if (resp.status === 404) {
    throw new Error("Twitch stream is offline or VOD not found");
  }
  if (!resp.ok) {
    throw new Error(`Twitch usher returned HTTP ${resp.status}`);
  }
  const rawPlaylist = await resp.text();
  return rewriteHlsPlaylist(rawPlaylist, usherUrl);
}

export async function getTwitchMasterPlaylist(
  kind: "live" | "vod",
  id: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const cacheKey = `${kind}:${id}`;
  const now = Date.now();
  const hit = masterCache.get(cacheKey);
  if (hit && now < hit.expiresAt) {
    return hit.playlist;
  }

  const existing = masterInflight.get(cacheKey);
  if (existing) {
    return existing;
  }

  const promise = fetchTwitchMasterPlaylist(kind, id, fetchFn)
    .then((playlist) => {
      masterCache.set(cacheKey, {
        playlist,
        expiresAt: Date.now() + MASTER_CACHE_TTL_MS,
      });
      return playlist;
    })
    .finally(() => {
      masterInflight.delete(cacheKey);
    });

  masterInflight.set(cacheKey, promise);
  return promise;
}
