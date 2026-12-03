import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import config from "../config.ts";
import type { AssignedVM } from "../vm/base.ts";

const VBROWSER_WS_PATH_RE = /^\/vbrowser\/([^/?]+)\/ws$/;
const HANDSHAKE_TIMEOUT_MS = 10_000;

export interface VBrowserTarget {
  hostname: string;
  port: number;
  tls: boolean;
}

export function isVBrowserTlsEnabled(provider?: string): boolean {
  if (provider === "Docker") {
    return Boolean(
      config.NODE_ENV === "development" &&
        config.SSL_KEY_FILE &&
        config.SSL_CRT_FILE,
    );
  }
  const flag = String(config.VBROWSER_TLS ?? "").toLowerCase();
  return flag === "1" || flag === "true";
}

let cachedCaCert: { source: string; pem: string } | null = null;

export function getVBrowserTlsOptions(): Pick<
  https.RequestOptions,
  "ca" | "rejectUnauthorized" | "servername"
> {
  const caSetting = config.VBROWSER_CA_CERT;
  if (caSetting) {
    let pem: string;
    if (cachedCaCert && cachedCaCert.source === caSetting) {
      pem = cachedCaCert.pem;
    } else {
      pem = caSetting.includes("-----BEGIN")
        ? caSetting
        : fs.readFileSync(caSetting, "utf8");
      cachedCaCert = { source: caSetting, pem };
    }
    return {
      ca: pem,
      rejectUnauthorized: true,
      servername: "vbrowser",
    };
  }
  return {
    rejectUnauthorized: false,
    servername: "vbrowser",
  };
}

export function getVBrowserProxyPath(roomId: string): string {
  const cleanRoomId = roomId.startsWith("/") ? roomId.slice(1) : roomId;
  const shardQuery = config.SHARD
    ? `?shard=${encodeURIComponent(String(config.SHARD))}`
    : "";
  return `/vbrowser/${encodeURIComponent(cleanRoomId)}/ws${shardQuery}`;
}

export function parseVBrowserTarget(
  host: string,
  provider?: string,
): VBrowserTarget | null {
  if (!host) {
    return null;
  }
  let target = host.trim();
  // Backward compatibility for any room serialized with legacy gateway/?ip=... format
  if (target.includes("?ip=")) {
    try {
      const parsed = new URL("http://" + target);
      const ip = parsed.searchParams.get("ip");
      if (!ip) {
        return null;
      }
      target = ip;
    } catch {
      return null;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL("http://" + target);
  } catch {
    return null;
  }
  if (!parsed.hostname) {
    return null;
  }

  const tls = isVBrowserTlsEnabled(provider);
  const defaultPort = tls ? 443 : 80;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }

  return {
    hostname: parsed.hostname,
    port,
    tls,
  };
}

export function vmRequestText(
  host: string,
  pathname: string,
  options?: { provider?: string; timeoutMs?: number },
): Promise<string> {
  const target = parseVBrowserTarget(host, options?.provider);
  if (!target) {
    return Promise.reject(new Error(`Invalid VM host: ${host}`));
  }
  const timeoutMs = options?.timeoutMs ?? 1000;

  return new Promise((resolve, reject) => {
    const reqOptions: https.RequestOptions = {
      hostname: target.hostname,
      port: target.port,
      path: pathname,
      method: "GET",
      timeout: timeoutMs,
      ...(target.tls ? getVBrowserTlsOptions() : {}),
    };
    const transport = target.tls ? https : http;
    const req = transport.request(reqOptions, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          reject(new Error(`HTTP ${status}`));
          return;
        }
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
      res.on("error", reject);
    });
    req.on("timeout", () => {
      req.destroy(new Error("VM HTTP request timed out"));
    });
    req.on("error", reject);
    req.end();
  });
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function writeHttpError(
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

function formatRawHeaders(rawHeaders: string[]): string {
  let out = "";
  for (let i = 0; i < rawHeaders.length; i += 2) {
    out += `${rawHeaders[i]}: ${rawHeaders[i + 1]}\r\n`;
  }
  return out;
}

const FORWARDED_UPGRADE_HEADERS = [
  "upgrade",
  "connection",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-protocol",
  "sec-websocket-extensions",
  "origin",
  "user-agent",
] as const;

export function attachVBrowserGateway(
  server: http.Server | https.Server,
  getRoomVBrowser: (roomKey: string) => AssignedVM | undefined,
): void {
  server.on("upgrade", (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    const rawUrl = req.url ?? "";
    // Leave Socket.IO upgrades untouched
    if (rawUrl.startsWith("/socket.io")) {
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, "http://localhost");
    } catch {
      writeHttpError(clientSocket, 400, "Bad Request");
      return;
    }

    const match = parsedUrl.pathname.match(VBROWSER_WS_PATH_RE);
    if (!match) {
      writeHttpError(clientSocket, 404, "Not Found");
      return;
    }

    let roomId: string;
    try {
      roomId = decodeURIComponent(match[1]);
    } catch {
      writeHttpError(clientSocket, 400, "Bad Request");
      return;
    }

    const vBrowser = getRoomVBrowser("/" + roomId);
    if (!vBrowser?.host) {
      writeHttpError(clientSocket, 404, "Not Found");
      return;
    }

    const password = parsedUrl.searchParams.get("password") ?? "";
    if (vBrowser.pass && !tokensEqual(password, vBrowser.pass)) {
      writeHttpError(clientSocket, 403, "Forbidden");
      return;
    }

    const target = parseVBrowserTarget(vBrowser.host, vBrowser.provider);
    if (!target) {
      writeHttpError(clientSocket, 502, "Bad Gateway");
      return;
    }

    const upstreamParams = new URLSearchParams(parsedUrl.searchParams);
    upstreamParams.delete("shard");
    const queryString = upstreamParams.toString();
    const upstreamPath = queryString ? `/ws?${queryString}` : "/ws";

    const headers: http.OutgoingHttpHeaders = {
      host:
        target.port === (target.tls ? 443 : 80)
          ? target.hostname
          : `${target.hostname}:${target.port}`,
    };
    for (const name of FORWARDED_UPGRADE_HEADERS) {
      const value = req.headers[name];
      if (value !== undefined) {
        headers[name] = value;
      }
    }
    const clientIp = req.socket.remoteAddress;
    if (clientIp) {
      const prior = req.headers["x-forwarded-for"];
      headers["x-forwarded-for"] = prior ? `${prior}, ${clientIp}` : clientIp;
    }

    const transport = target.tls ? https : http;
    const upstreamReq = transport.request({
      hostname: target.hostname,
      port: target.port,
      path: upstreamPath,
      method: "GET",
      headers,
      timeout: HANDSHAKE_TIMEOUT_MS,
      ...(target.tls ? getVBrowserTlsOptions() : {}),
    });

    const onClientCloseBeforeUpgrade = () => {
      upstreamReq.destroy();
    };
    clientSocket.once("close", onClientCloseBeforeUpgrade);
    clientSocket.on("error", () => {
      upstreamReq.destroy();
    });

    upstreamReq.on("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
      clientSocket.off("close", onClientCloseBeforeUpgrade);
      upstreamReq.setTimeout(0);
      upstreamSocket.setTimeout(0);
      if (
        "setTimeout" in clientSocket &&
        typeof clientSocket.setTimeout === "function"
      ) {
        clientSocket.setTimeout(0);
      }
      if ("setNoDelay" in upstreamSocket) {
        upstreamSocket.setNoDelay(true);
      }
      if (
        "setNoDelay" in clientSocket &&
        typeof clientSocket.setNoDelay === "function"
      ) {
        clientSocket.setNoDelay(true);
      }

      const statusLine = `HTTP/1.1 ${upstreamRes.statusCode ?? 101} ${upstreamRes.statusMessage || "Switching Protocols"}\r\n`;
      clientSocket.write(
        statusLine + formatRawHeaders(upstreamRes.rawHeaders) + "\r\n",
      );
      if (upstreamHead.length > 0) {
        clientSocket.write(upstreamHead);
      }
      if (head.length > 0) {
        upstreamSocket.write(head);
      }

      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);

      const teardown = () => {
        if (!upstreamSocket.destroyed) {
          upstreamSocket.destroy();
        }
        if (!clientSocket.destroyed) {
          clientSocket.destroy();
        }
      };
      upstreamSocket.on("error", teardown);
      upstreamSocket.on("close", teardown);
      clientSocket.on("error", teardown);
      clientSocket.on("close", teardown);
    });

    upstreamReq.on("response", (upstreamRes) => {
      clientSocket.off("close", onClientCloseBeforeUpgrade);
      const statusCode = upstreamRes.statusCode ?? 502;
      const statusMessage = upstreamRes.statusMessage || "Bad Gateway";
      if (clientSocket.writable) {
        clientSocket.write(
          `HTTP/1.1 ${statusCode} ${statusMessage}\r\n` +
            formatRawHeaders(upstreamRes.rawHeaders) +
            "\r\n",
        );
        upstreamRes.pipe(clientSocket);
      } else {
        upstreamRes.resume();
      }
    });

    upstreamReq.on("timeout", () => {
      upstreamReq.destroy(new Error("Upstream vBrowser upgrade timed out"));
    });

    upstreamReq.on("error", (err) => {
      clientSocket.off("close", onClientCloseBeforeUpgrade);
      console.warn(
        "[vbrowserGateway] upgrade failed for room %s (%s:%d): %s",
        roomId,
        target.hostname,
        target.port,
        err.message,
      );
      writeHttpError(clientSocket, 502, "Bad Gateway");
    });

    upstreamReq.end();
  });
}
