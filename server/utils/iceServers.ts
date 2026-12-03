import config from "../config.ts";

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface IceServersResponse {
  iceServers: IceServer[];
  expiresAt: number;
}

export const DEFAULT_ICE_SERVERS: IceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

const TURN_TTL_SECONDS = 24 * 60 * 60; // 24 hours
const SERVER_CACHE_MS = 60 * 60 * 1000; // Refresh cached credentials hourly so every client gets >=23h validity

interface CachedIceServers {
  response: IceServersResponse;
  refreshAfter: number;
}

let cached: CachedIceServers | null = null;
let inflight: Promise<IceServersResponse> | null = null;

export function resetIceServersCache(): void {
  cached = null;
  inflight = null;
}

export async function fetchCloudflareIceServers(
  keyId: string,
  apiToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<IceServersResponse> {
  const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
  const resp = await fetchFn(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
  });
  if (!resp.ok) {
    throw new Error(`Cloudflare TURN API error: HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as { iceServers?: IceServer[] };
  if (!Array.isArray(data?.iceServers) || data.iceServers.length === 0) {
    throw new Error("Cloudflare TURN API returned empty iceServers");
  }
  return {
    iceServers: data.iceServers,
    expiresAt: Date.now() + TURN_TTL_SECONDS * 1000,
  };
}

export async function getIceServers(): Promise<IceServersResponse> {
  const keyId = config.CLOUDFLARE_TURN_KEY_ID;
  const apiToken = config.CLOUDFLARE_TURN_API_TOKEN;
  if (!keyId || !apiToken) {
    return {
      iceServers: DEFAULT_ICE_SERVERS,
      expiresAt: Date.now() + SERVER_CACHE_MS,
    };
  }

  const now = Date.now();
  if (cached && now < cached.refreshAfter) {
    return cached.response;
  }
  if (inflight) {
    return inflight;
  }

  inflight = fetchCloudflareIceServers(keyId, apiToken)
    .then((response) => {
      cached = {
        response,
        refreshAfter: Date.now() + SERVER_CACHE_MS,
      };
      return response;
    })
    .catch((err) => {
      console.warn("[iceServers] Failed to fetch Cloudflare TURN creds:", err);
      // Reuse still-valid cached credentials if available, otherwise fall back to STUN
      if (cached && Date.now() < cached.response.expiresAt - 60_000) {
        return cached.response;
      }
      return {
        iceServers: DEFAULT_ICE_SERVERS,
        expiresAt: Date.now() + 60_000,
      };
    })
    .finally(() => {
      inflight = null;
    });

  return inflight;
}
