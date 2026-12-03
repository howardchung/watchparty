import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import config from "./config.ts";

export interface ShardTarget {
  id: string;
  host: string;
  port: number;
}

const DEFAULT_SHARD_TARGETS = "1=127.0.0.1:3001,2=127.0.0.1:3002";

export function parseShardTargets(raw: string): ShardTarget[] {
  const targets: ShardTarget[] = [];
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const id = trimmed.slice(0, eqIdx).trim();
    const hostPort = trimmed.slice(eqIdx + 1).trim();
    const lastColon = hostPort.lastIndexOf(":");
    if (lastColon <= 0) {
      continue;
    }
    const host = hostPort.slice(0, lastColon).trim();
    const port = Number(hostPort.slice(lastColon + 1).trim());
    if (!id || !host || !Number.isInteger(port) || port < 1 || port > 65535) {
      continue;
    }
    targets.push({ id, host, port });
  }
  return targets;
}

function extractShardParam(rawUrl: string): string | null {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx < 0) {
    return null;
  }
  const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
  return params.get("shard");
}

function formatRawHeaders(rawHeaders: string[]): string {
  let out = "";
  for (let i = 0; i < rawHeaders.length; i += 2) {
    out += `${rawHeaders[i]}: ${rawHeaders[i + 1]}\r\n`;
  }
  return out;
}

function buildForwardHeaders(
  req: IncomingMessage,
  isTls: boolean,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  const remoteAddr = req.socket.remoteAddress ?? "";
  const existingXff = req.headers["x-forwarded-for"];
  if (remoteAddr) {
    headers["x-forwarded-for"] = existingXff
      ? `${existingXff}, ${remoteAddr}`
      : remoteAddr;
    headers["x-real-ip"] = remoteAddr;
  }
  if (!headers["x-forwarded-proto"]) {
    headers["x-forwarded-proto"] = isTls ? "https" : "http";
  }
  return headers;
}

function writeSocketHttpError(
  socket: Duplex,
  statusCode: number,
  statusText: string,
): void {
  if (socket.writable) {
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  }
  socket.destroy();
}

export function createShardProxyServer(
  targets: ShardTarget[],
  options?: { key?: Buffer; cert?: Buffer },
): http.Server | https.Server {
  if (targets.length === 0) {
    throw new Error("shardProxy requires at least one valid target in SHARD_TARGETS");
  }

  const byId = new Map<string, ShardTarget>();
  for (const t of targets) {
    byId.set(t.id, t);
  }
  let rrIndex = 0;
  const pickTarget = (rawUrl: string): ShardTarget => {
    const shard = extractShardParam(rawUrl);
    if (shard) {
      const matched = byId.get(shard);
      if (matched) {
        return matched;
      }
    }
    const target = targets[rrIndex % targets.length];
    rrIndex = (rrIndex + 1) % targets.length;
    return target;
  };

  const agent = new http.Agent({
    keepAlive: true,
    maxSockets: 1024,
  });

  const isTls = Boolean(options?.key && options?.cert);

  const handleRequest = (req: IncomingMessage, res: ServerResponse) => {
    const rawUrl = req.url ?? "/";
    const target = pickTarget(rawUrl);
    const headers = buildForwardHeaders(req, isTls);

    const upstreamReq = http.request(
      {
        hostname: target.host,
        port: target.port,
        path: rawUrl,
        method: req.method,
        headers,
        agent,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("error", (err) => {
      console.error(
        `[shardProxy] HTTP error -> shard ${target.id} (${target.host}:${target.port}) ${req.method} ${rawUrl}:`,
        err.message,
      );
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Bad Gateway");
      } else {
        res.destroy();
      }
    });

    req.on("aborted", () => {
      upstreamReq.destroy();
    });

    req.pipe(upstreamReq);
  };

  const server = isTls
    ? https.createServer({ key: options!.key!, cert: options!.cert! }, handleRequest)
    : http.createServer(handleRequest);

  server.on("upgrade", (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    const rawUrl = req.url ?? "/";
    const target = pickTarget(rawUrl);
    const headers = buildForwardHeaders(req, isTls);

    const upstreamReq = http.request({
      hostname: target.host,
      port: target.port,
      path: rawUrl,
      method: req.method ?? "GET",
      headers,
    });

    let settled = false;
    const cleanup = (upstreamSocket?: Duplex) => {
      if (settled) {
        return;
      }
      settled = true;
      upstreamReq.destroy();
      if (upstreamSocket && !upstreamSocket.destroyed) {
        upstreamSocket.destroy();
      }
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    };

    upstreamReq.on("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
      if (settled || clientSocket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      const statusCode = upstreamRes.statusCode ?? 101;
      const statusMessage = upstreamRes.statusMessage || "Switching Protocols";
      clientSocket.write(
        `HTTP/1.1 ${statusCode} ${statusMessage}\r\n${formatRawHeaders(upstreamRes.rawHeaders)}\r\n`,
      );
      if (upstreamHead.length > 0) {
        clientSocket.write(upstreamHead);
      }
      if (head.length > 0) {
        upstreamSocket.write(head);
      }

      upstreamSocket.on("error", () => cleanup(upstreamSocket));
      upstreamSocket.on("close", () => cleanup(upstreamSocket));
      clientSocket.on("error", () => cleanup(upstreamSocket));
      clientSocket.on("close", () => cleanup(upstreamSocket));

      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });

    upstreamReq.on("response", (upstreamRes) => {
      if (settled) {
        upstreamRes.resume();
        return;
      }
      settled = true;
      const statusCode = upstreamRes.statusCode ?? 502;
      const statusMessage = upstreamRes.statusMessage || "Bad Gateway";
      if (clientSocket.writable) {
        clientSocket.write(
          `HTTP/1.1 ${statusCode} ${statusMessage}\r\n${formatRawHeaders(upstreamRes.rawHeaders)}\r\n`,
        );
        upstreamRes.pipe(clientSocket);
      } else {
        upstreamRes.resume();
        clientSocket.destroy();
      }
    });

    upstreamReq.on("error", (err) => {
      console.error(
        `[shardProxy] WS upgrade error -> shard ${target.id} (${target.host}:${target.port}) ${rawUrl}:`,
        err.message,
      );
      if (!settled) {
        settled = true;
        writeSocketHttpError(clientSocket, 502, "Bad Gateway");
      }
    });

    clientSocket.on("error", () => cleanup());
    upstreamReq.end();
  });

  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.on("unhandledRejection", (reason) => {
    console.error("[shardProxy unhandledRejection]", reason);
  });

  const rawTargets = process.env.SHARD_TARGETS || DEFAULT_SHARD_TARGETS;
  const targets = parseShardTargets(rawTargets);
  const port = Number(process.env.PORT) || 80;
  const host = process.env.HOST || config.HOST || "0.0.0.0";

  const tlsOptions =
    config.SSL_KEY_FILE && config.SSL_CRT_FILE
      ? {
          key: fs.readFileSync(config.SSL_KEY_FILE),
          cert: fs.readFileSync(config.SSL_CRT_FILE),
        }
      : undefined;

  const server = createShardProxyServer(targets, tlsOptions);
  server.listen(port, host, () => {
    console.log(
      `[shardProxy] listening on ${host}:${port} -> ${targets
        .map((t) => `${t.id}=${t.host}:${t.port}`)
        .join(", ")}`,
    );
  });
}
