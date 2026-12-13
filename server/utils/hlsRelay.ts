import crypto from "node:crypto";
import { redis } from "./redis.ts";

const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB per segment/playlist
const REDIS_TOKEN_PREFIX = "hls:token:";
const REDIS_FILE_PREFIX = "hls:file:";
const TOKEN_TTL_SECONDS = 120; // Sliding TTL refreshed on uploads
const SEGMENT_TTL_SECONDS = 15; // Auto-evict old media segments (live window is 6x1s)
const STICKY_TTL_SECONDS = 12 * 60 * 60; // 12h for tiny master.m3u8 & init-*.m4s

// Fallback in-memory store when Redis is not configured (e.g. local dev)
const memTokens = new Map<string, string>();
const memFiles = new Map<string, { data: Buffer; expiresAt: number }>();

const ALLOWED_FILENAME_RE = /^[a-zA-Z0-9._-]+\.(m3u8|m4s|mp4|ts)$/;

function isValidFilename(filename: string): boolean {
  return (
    ALLOWED_FILENAME_RE.test(filename) &&
    !filename.includes("..") &&
    filename.length <= 128
  );
}

function isPlaylistFile(filename: string): boolean {
  return filename.endsWith(".m3u8");
}

function isStickyFile(filename: string): boolean {
  return filename === "master.m3u8" || filename.startsWith("init-");
}

function defaultContentType(filename: string): string {
  if (filename.endsWith(".m3u8")) {
    return "application/vnd.apple.mpegurl";
  }
  if (filename.endsWith(".ts")) {
    return "video/mp2t";
  }
  return "video/mp4";
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function appendShardQuery(uri: string, shard: string): string {
  const sep = uri.includes("?") ? "&" : "?";
  return `${uri}${sep}shard=${encodeURIComponent(shard)}`;
}

export function rewritePlaylistForShard(content: string, shard: string): string {
  return content
    .split("\n")
    .map((line) => {
      if (!line) {
        return line;
      }
      if (line.startsWith("#")) {
        // Rewrite URI="..." attributes (e.g. #EXT-X-MAP:URI="init-1.m4s" or #EXT-X-MEDIA:...URI="...")
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
          return `URI="${appendShardQuery(uri, shard)}"`;
        });
      }
      return appendShardQuery(line, shard);
    })
    .join("\n");
}

function fileKey(streamId: string, filename: string): string {
  return `${REDIS_FILE_PREFIX}${streamId}:${filename}`;
}

export function createHlsStream(): { streamId: string; publishToken: string } {
  const streamId = crypto.randomUUID();
  const publishToken = crypto.randomBytes(24).toString("hex");
  if (redis) {
    void redis
      .set(REDIS_TOKEN_PREFIX + streamId, publishToken, "EX", TOKEN_TTL_SECONDS)
      .catch(() => {});
  } else {
    memTokens.set(streamId, publishToken);
  }
  return { streamId, publishToken };
}

export function deleteHlsStream(streamId: string): void {
  if (redis) {
    void redis.del(REDIS_TOKEN_PREFIX + streamId).catch(() => {});
  } else {
    memTokens.delete(streamId);
    const prefix = `${REDIS_FILE_PREFIX}${streamId}:`;
    for (const key of memFiles.keys()) {
      if (key.startsWith(prefix)) {
        memFiles.delete(key);
      }
    }
  }
}

export type PutHlsFileResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

export async function putHlsFile(
  streamId: string,
  filename: string,
  token: string,
  data: Buffer,
): Promise<PutHlsFileResult> {
  if (!isValidFilename(filename)) {
    return { ok: false, status: 400, error: "invalid filename" };
  }
  if (!Buffer.isBuffer(data) || data.length === 0) {
    return { ok: false, status: 400, error: "empty body" };
  }
  if (data.length > MAX_FILE_BYTES) {
    return { ok: false, status: 413, error: "file too large" };
  }

  const storedToken = redis
    ? await redis.get(REDIS_TOKEN_PREFIX + streamId)
    : (memTokens.get(streamId) ?? null);
  if (!storedToken) {
    return { ok: false, status: 404, error: "stream not found" };
  }
  if (!token || !tokensEqual(token, storedToken)) {
    return { ok: false, status: 403, error: "invalid publish token" };
  }

  const ttlSeconds = isStickyFile(filename)
    ? STICKY_TTL_SECONDS
    : isPlaylistFile(filename)
      ? TOKEN_TTL_SECONDS
      : SEGMENT_TTL_SECONDS;
  const key = fileKey(streamId, filename);

  if (redis) {
    const pipeline = redis.pipeline();
    pipeline.set(key, data, "EX", ttlSeconds);
    pipeline.expire(REDIS_TOKEN_PREFIX + streamId, TOKEN_TTL_SECONDS);
    await pipeline.exec();
  } else {
    memFiles.set(key, { data, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  return { ok: true };
}

export async function getHlsFile(
  streamId: string,
  filename: string,
  shard?: string,
): Promise<{ data: Buffer; contentType: string; isPlaylist: boolean } | null> {
  if (!isValidFilename(filename)) {
    return null;
  }
  const key = fileKey(streamId, filename);
  let data: Buffer | null = null;
  if (redis) {
    data = await redis.getBuffer(key);
  } else {
    const entry = memFiles.get(key);
    if (entry && entry.expiresAt > Date.now()) {
      data = entry.data;
    } else if (entry) {
      memFiles.delete(key);
    }
  }
  if (!data) {
    return null;
  }
  const contentType = defaultContentType(filename);
  const playlist = isPlaylistFile(filename);
  if (playlist && shard) {
    const rewritten = rewritePlaylistForShard(data.toString("utf8"), shard);
    return {
      data: Buffer.from(rewritten, "utf8"),
      contentType,
      isPlaylist: true,
    };
  }
  return {
    data,
    contentType,
    isPlaylist: playlist,
  };
}
