import crypto from "node:crypto";

const MAX_SEGMENTS_PER_STREAM = 12;
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB per segment/playlist
const MAX_STREAM_BYTES = 25 * 1024 * 1024; // 25 MiB per active stream
const STREAM_IDLE_TTL_MS = 60 * 1000; // Clean up streams with no uploads for 60s
const SWEEP_INTERVAL_MS = 15 * 1000;

const ALLOWED_FILENAME_RE = /^[a-zA-Z0-9._-]+\.(m3u8|m4s|mp4|ts)$/;

interface StoredFile {
  data: Buffer;
  contentType: string;
}

interface HlsStream {
  publishToken: string;
  createdAt: number;
  lastUpdated: number;
  files: Map<string, StoredFile>;
  segmentOrder: string[];
  totalBytes: number;
}

const streams = new Map<string, HlsStream>();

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

function isInitSegment(filename: string): boolean {
  return filename.startsWith("init-");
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

export function createHlsStream(): { streamId: string; publishToken: string } {
  const streamId = crypto.randomUUID();
  const publishToken = crypto.randomBytes(24).toString("hex");
  const now = Date.now();
  streams.set(streamId, {
    publishToken,
    createdAt: now,
    lastUpdated: now,
    files: new Map(),
    segmentOrder: [],
    totalBytes: 0,
  });
  return { streamId, publishToken };
}

export function deleteHlsStream(streamId: string): void {
  streams.delete(streamId);
}

export function hasHlsStream(streamId: string): boolean {
  return streams.has(streamId);
}

export function getActiveHlsStreamCount(): number {
  return streams.size;
}

export type PutHlsFileResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

export function putHlsFile(
  streamId: string,
  filename: string,
  token: string,
  data: Buffer,
  contentType?: string,
): PutHlsFileResult {
  const stream = streams.get(streamId);
  if (!stream) {
    return { ok: false, status: 404, error: "stream not found" };
  }
  if (!token || !tokensEqual(token, stream.publishToken)) {
    return { ok: false, status: 403, error: "invalid publish token" };
  }
  if (!isValidFilename(filename)) {
    return { ok: false, status: 400, error: "invalid filename" };
  }
  if (!Buffer.isBuffer(data) || data.length === 0) {
    return { ok: false, status: 400, error: "empty body" };
  }
  if (data.length > MAX_FILE_BYTES) {
    return { ok: false, status: 413, error: "file too large" };
  }

  const prev = stream.files.get(filename);
  if (prev) {
    stream.totalBytes -= prev.data.length;
  }

  stream.files.set(filename, {
    data,
    contentType: contentType || defaultContentType(filename),
  });
  stream.totalBytes += data.length;
  stream.lastUpdated = Date.now();

  if (!isPlaylistFile(filename) && !isInitSegment(filename)) {
    if (!prev) {
      stream.segmentOrder.push(filename);
    }
    while (
      stream.segmentOrder.length > MAX_SEGMENTS_PER_STREAM ||
      (stream.totalBytes > MAX_STREAM_BYTES && stream.segmentOrder.length > 1)
    ) {
      const oldest = stream.segmentOrder.shift();
      if (oldest) {
        const evicted = stream.files.get(oldest);
        if (evicted) {
          stream.totalBytes -= evicted.data.length;
          stream.files.delete(oldest);
        }
      }
    }
  }

  return { ok: true };
}

export function getHlsFile(
  streamId: string,
  filename: string,
  shard?: string,
): { data: Buffer; contentType: string; isPlaylist: boolean } | null {
  if (!isValidFilename(filename)) {
    return null;
  }
  const stream = streams.get(streamId);
  if (!stream) {
    return null;
  }
  const file = stream.files.get(filename);
  if (!file) {
    return null;
  }
  const playlist = isPlaylistFile(filename);
  if (playlist && shard) {
    const rewritten = rewritePlaylistForShard(file.data.toString("utf8"), shard);
    return {
      data: Buffer.from(rewritten, "utf8"),
      contentType: file.contentType,
      isPlaylist: true,
    };
  }
  return {
    data: file.data,
    contentType: file.contentType,
    isPlaylist: playlist,
  };
}

export function sweepIdleHlsStreams(now = Date.now()): number {
  let removed = 0;
  for (const [streamId, stream] of streams.entries()) {
    if (now - stream.lastUpdated > STREAM_IDLE_TTL_MS) {
      streams.delete(streamId);
      removed += 1;
    }
  }
  return removed;
}

const sweepTimer = setInterval(() => {
  sweepIdleHlsStreams();
}, SWEEP_INTERVAL_MS);
sweepTimer.unref();
