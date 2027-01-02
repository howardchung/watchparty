const TWITCH_GQL_URL = "https://gql.twitch.tv/gql";
const TWITCH_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
const FETCH_TIMEOUT_MS = 10000;

const TWITCH_CHANNEL_RE = /^[a-zA-Z0-9_]{1,25}$/;
const ALLOWED_PLAYLIST_HOST_RE =
  /^[a-z0-9-][a-z0-9.-]*\.(ttvnw\.net|live-video\.net)$/i;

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

const PLAYBACK_ACCESS_TOKEN_QUERY = `query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!) {
  streamPlaybackAccessToken(channelName: $login, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) {
    value
    signature
  }
  videoPlaybackAccessToken(id: $vodID, params: {platform: "web", playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) {
    value
    signature
  }
}`;

export type TwitchPlaylistResult =
  | { ok: true; m3u8: string }
  | { ok: false; status: number; error: string };

export function isValidTwitchChannel(channel: string): boolean {
  const normalized = channel.toLowerCase();
  return (
    TWITCH_CHANNEL_RE.test(normalized) && !TWITCH_RESERVED_PATHS.has(normalized)
  );
}

export function getTwitchChannel(input: string): string | null {
  try {
    const url = new URL(input);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    const host = url.hostname.toLowerCase();
    if (host !== "twitch.tv" && host !== "www.twitch.tv" && host !== "m.twitch.tv") {
      return null;
    }
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments.length !== 1) {
      return null;
    }
    const channel = segments[0].toLowerCase();
    return isValidTwitchChannel(channel) ? channel : null;
  } catch {
    return null;
  }
}

export function getTwitchChannelFromProxyUrl(input: string): string | null {
  try {
    const url = new URL(input);
    const match = url.pathname.match(
      /^\/twitch\/([a-zA-Z0-9_]{1,25})\/master\.m3u8$/,
    );
    const channel = match ? match[1].toLowerCase() : null;
    return channel && isValidTwitchChannel(channel) ? channel : null;
  } catch {
    return null;
  }
}

export function isAllowedTwitchPlaylistUrl(rawUrl: string): URL | null {
  try {
    const url = new URL(rawUrl);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      !ALLOWED_PLAYLIST_HOST_RE.test(url.hostname)
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

type TokenResult =
  | { ok: true; value: string; signature: string }
  | { ok: false; notFound: boolean };

async function fetchPlaybackAccessToken(
  channel: string,
  playerType: "embed" | "site",
): Promise<TokenResult> {
  const resp = await fetch(TWITCH_GQL_URL, {
    method: "POST",
    headers: {
      "Client-Id": TWITCH_CLIENT_ID,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      operationName: "PlaybackAccessToken_Template",
      query: PLAYBACK_ACCESS_TOKEN_QUERY,
      variables: {
        isLive: true,
        login: channel,
        isVod: false,
        vodID: "",
        playerType,
      },
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!resp.ok) {
    return { ok: false, notFound: false };
  }
  const data = (await resp.json()) as {
    data?: {
      streamPlaybackAccessToken?: {
        value?: string;
        signature?: string;
      } | null;
    };
  };
  const token = data?.data?.streamPlaybackAccessToken;
  if (!token?.value || !token?.signature) {
    return { ok: false, notFound: true };
  }
  return { ok: true, value: token.value, signature: token.signature };
}

function rewriteAttributeUris(
  line: string,
  baseUrl: string,
  transform: (resolvedUrl: string) => string,
): string {
  return line.replace(/URI="([^"]+)"/g, (_match, rawUri: string) => {
    try {
      const resolved = new URL(rawUri, baseUrl).toString();
      return `URI="${transform(resolved)}"`;
    } catch {
      return `URI="${rawUri}"`;
    }
  });
}

function proxyPlaylistUrl(url: string): string {
  return `/twitch/playlist.m3u8?url=${encodeURIComponent(url)}`;
}

export function rewriteMasterPlaylist(
  playlist: string,
  baseUrl: string,
): string {
  return playlist
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return line;
      }
      if (trimmed.startsWith("#")) {
        if (trimmed.includes('URI="')) {
          return rewriteAttributeUris(trimmed, baseUrl, (resolved) =>
            isAllowedTwitchPlaylistUrl(resolved)
              ? proxyPlaylistUrl(resolved)
              : resolved,
          );
        }
        return line;
      }
      try {
        const resolved = new URL(trimmed, baseUrl).toString();
        return isAllowedTwitchPlaylistUrl(resolved)
          ? proxyPlaylistUrl(resolved)
          : resolved;
      } catch {
        return line;
      }
    })
    .join("\n");
}

export function rewriteVariantPlaylist(
  playlist: string,
  baseUrl: string,
): string {
  return playlist
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return line;
      }
      if (trimmed.startsWith("#")) {
        if (trimmed.includes('URI="')) {
          return rewriteAttributeUris(trimmed, baseUrl, (resolved) => resolved);
        }
        return line;
      }
      try {
        return new URL(trimmed, baseUrl).toString();
      } catch {
        return line;
      }
    })
    .join("\n");
}

async function fetchUsherPlaylist(
  channel: string,
  token: { value: string; signature: string },
): Promise<Response> {
  const params = new URLSearchParams({
    allow_source: "true",
    allow_audio_only: "true",
    fast_bread: "true",
    p: String(Math.floor(Math.random() * 1e7)),
    player_backend: "mediaplayer",
    playlist_include_framerate: "true",
    reassignments_supported: "true",
    sig: token.signature,
    token: token.value,
  });
  const usherUrl = `https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(channel)}.m3u8?${params}`;
  return fetch(usherUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}

export async function fetchTwitchMasterPlaylist(
  rawChannel: string,
): Promise<TwitchPlaylistResult> {
  const channel = rawChannel.trim().toLowerCase();
  if (!isValidTwitchChannel(channel)) {
    return { ok: false, status: 400, error: "Invalid Twitch channel" };
  }

  try {
    let tokenResult = await fetchPlaybackAccessToken(channel, "embed");
    let resp: Response | null = null;
    if (tokenResult.ok) {
      resp = await fetchUsherPlaylist(channel, tokenResult);
    }
    if ((!tokenResult.ok && !tokenResult.notFound) || (resp && resp.status === 403)) {
      tokenResult = await fetchPlaybackAccessToken(channel, "site");
      if (tokenResult.ok) {
        resp = await fetchUsherPlaylist(channel, tokenResult);
      }
    }
    if (!tokenResult.ok) {
      return tokenResult.notFound
        ? {
            ok: false,
            status: 404,
            error: "Twitch channel is offline or not found",
          }
        : {
            ok: false,
            status: 502,
            error: "Failed to obtain Twitch playback access token",
          };
    }
    if (!resp) {
      return {
        ok: false,
        status: 502,
        error: "Failed to fetch Twitch stream playlist",
      };
    }
    if (resp.status === 404) {
      return {
        ok: false,
        status: 404,
        error: "Twitch channel is offline or not found",
      };
    }
    if (!resp.ok) {
      return {
        ok: false,
        status: 502,
        error: `Twitch upstream error (${resp.status})`,
      };
    }
    const text = await resp.text();
    const rewritten = rewriteMasterPlaylist(text, resp.url);
    return { ok: true, m3u8: rewritten };
  } catch (e) {
    console.warn("[twitch] Failed to fetch master playlist for %s:", channel, e);
    return {
      ok: false,
      status: 502,
      error: "Failed to fetch Twitch stream playlist",
    };
  }
}

export async function fetchTwitchVariantPlaylist(
  rawUrl: string,
): Promise<TwitchPlaylistResult> {
  const url = isAllowedTwitchPlaylistUrl(rawUrl);
  if (!url) {
    return { ok: false, status: 400, error: "Invalid Twitch playlist URL" };
  }

  try {
    const resp = await fetch(url.toString(), {
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!resp.ok) {
      return {
        ok: false,
        status: resp.status === 404 || resp.status === 410 ? resp.status : 502,
        error: `Twitch variant playlist error (${resp.status})`,
      };
    }
    const text = await resp.text();
    const rewritten = rewriteVariantPlaylist(text, url.toString());
    return { ok: true, m3u8: rewritten };
  } catch (e) {
    console.warn("[twitch] Failed to fetch variant playlist:", e);
    return {
      ok: false,
      status: 502,
      error: "Failed to fetch Twitch variant playlist",
    };
  }
}
