import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

export interface StaticServerHandle {
  url: string;
  close: () => Promise<void>;
}

function getContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || "application/octet-stream";
}

function isMissingAssetRequest(requestPath: string): boolean {
  if (requestPath.startsWith("/assets/")) {
    return true;
  }
  const ext = path.extname(requestPath).toLowerCase();
  return Boolean(ext && ext !== ".html" && MIME_TYPES[ext]);
}

function listenOnPort(
  server: http.Server,
  port: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      const address = server.address();
      if (address && typeof address === "object") {
        resolve(address.port);
      } else {
        reject(new Error("Static server failed to bind address"));
      }
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

export async function startStaticServer(
  buildDir: string,
  preferredPort = 45780,
): Promise<StaticServerHandle> {
  const resolvedRoot = path.resolve(buildDir);
  const indexHtmlPath = path.join(resolvedRoot, "index.html");

  const server = http.createServer((req, res) => {
    const method = req.method || "GET";
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    let requestPath = "/";
    try {
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      requestPath = decodeURIComponent(parsed.pathname);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }

    const relativePath = requestPath === "/" ? "index.html" : requestPath.replace(/^\/+/, "");
    const candidatePath = path.resolve(resolvedRoot, relativePath);

    // Block path traversal outside buildDir
    const isInsideRoot =
      candidatePath === resolvedRoot ||
      candidatePath.startsWith(resolvedRoot + path.sep);
    if (!isInsideRoot) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    let targetFile: string | null = null;
    try {
      const stat = fs.statSync(candidatePath);
      if (stat.isFile()) {
        targetFile = candidatePath;
      } else if (stat.isDirectory()) {
        const dirIndex = path.join(candidatePath, "index.html");
        if (fs.existsSync(dirIndex) && fs.statSync(dirIndex).isFile()) {
          targetFile = dirIndex;
        }
      }
    } catch {
      // File doesn't exist; handled below
    }

    if (!targetFile) {
      if (isMissingAssetRequest(requestPath)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }
      targetFile = indexHtmlPath;
    }

    try {
      const stat = fs.statSync(targetFile);
      const headers: http.OutgoingHttpHeaders = {
        "Content-Type": getContentType(targetFile),
        "Content-Length": stat.size,
        "Cache-Control": targetFile === indexHtmlPath ? "no-cache" : "public, max-age=3600",
      };
      res.writeHead(200, headers);
      if (method === "HEAD") {
        res.end();
        return;
      }
      const stream = fs.createReadStream(targetFile);
      stream.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        }
        res.end("Internal Server Error");
      });
      stream.pipe(res);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    }
  });

  let boundPort: number;
  try {
    boundPort = await listenOnPort(server, preferredPort);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EADDRINUSE" || code === "EACCES") {
      boundPort = await listenOnPort(server, 0);
    } else {
      throw err;
    }
  }

  return {
    url: `http://127.0.0.1:${boundPort}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
