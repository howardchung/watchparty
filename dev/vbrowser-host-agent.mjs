#!/usr/bin/env node
// Lightweight host-side agent for 2-tier VBrowser bin-packing.
// Runs on each host VM and manages local Docker vbrowser containers over HTTP.

import http from "node:http";
import crypto from "node:crypto";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.BINPACK_HOST_AGENT_PORT || 4000);
const ADMIN_KEY = process.env.VBROWSER_ADMIN_KEY || "";
const DEFAULT_IMAGE = process.env.VBROWSER_IMAGE || "howardc93/vbrowser";
const MAX_SLOTS = Number(process.env.BINPACK_MAX_SLOTS || 64);
const BASE_HTTP_PORT = 5000;
const BASE_UDP_PORT = 59000;
const UDP_PORTS_PER_SLOT = 100;

const CONTAINER_LABEL = "vbrowser_binpack=1";
const VALID_ID_RE = /^[a-zA-Z0-9_.-]+$/;

// Serialize slot allocation so concurrent POST /containers requests never collide on ports
let allocateQueue = Promise.resolve();

function isAuthorized(req, url) {
  if (!ADMIN_KEY) {
    return true;
  }
  const provided =
    String(req.headers["x-admin-key"] || "") ||
    url.searchParams.get("key") ||
    "";
  const a = Buffer.from(provided);
  const b = Buffer.from(ADMIN_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  if (chunks.length === 0) {
    return {};
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function listContainers() {
  const { stdout: idsOut } = await execFileAsync("docker", [
    "ps",
    "--filter",
    `label=${CONTAINER_LABEL}`,
    "--quiet",
    "--no-trunc",
  ]);
  const ids = idsOut
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) {
    return [];
  }
  const { stdout: inspectOut } = await execFileAsync("docker", [
    "inspect",
    ...ids,
  ]);
  const parsed = JSON.parse(inspectOut);
  return parsed.map((c) => {
    const labels = c.Config?.Labels || {};
    const index = Number(labels.vbrowser_index ?? -1);
    return {
      id: c.Id,
      index,
      port: index >= 0 ? BASE_HTTP_PORT + index : 0,
      cpus: Number(labels.vbrowser_cpus || 0),
      memMb: Number(labels.vbrowser_mem_mb || 0),
      createdAt: c.Created,
    };
  });
}

async function createContainer(opts) {
  const cpus = Math.max(1, Number(opts.cpus) || 2);
  const memMb = Math.max(512, Number(opts.memMb) || 2048);
  const resolution =
    typeof opts.resolution === "string" && /^\d+x\d+@\d+$/.test(opts.resolution)
      ? opts.resolution
      : "1280x720@30";
  const image =
    typeof opts.image === "string" && opts.image.trim()
      ? opts.image.trim()
      : DEFAULT_IMAGE;

  const existing = await listContainers();
  const usedIndices = new Set(existing.map((c) => c.index));

  let index = -1;
  for (let i = 0; i < MAX_SLOTS; i++) {
    if (!usedIndices.has(i)) {
      index = i;
      break;
    }
  }
  if (index === -1) {
    throw Object.assign(new Error("no free container slots on host"), {
      status: 503,
    });
  }

  const port = BASE_HTTP_PORT + index;
  const udpStart = BASE_UDP_PORT + index * UDP_PORTS_PER_SLOT;
  const udpEnd = udpStart + UDP_PORTS_PER_SLOT - 1;
  const pass = crypto.randomUUID();
  const shortId = pass.slice(0, 8);
  const name = `vbrowser-${index}-${shortId}`;

  const args = [
    "run",
    "-d",
    "--rm",
    `--name=${name}`,
    `--cpus=${cpus}`,
    `--memory=${memMb}m`,
    "--shm-size=1g",
    "--cap-add=SYS_ADMIN",
    "--log-opt",
    "max-size=1g",
    "-p",
    `${port}:${port}`,
    "-p",
    `${udpStart}-${udpEnd}:${udpStart}-${udpEnd}/udp`,
    "-l",
    CONTAINER_LABEL,
    "-l",
    `vbrowser_index=${index}`,
    "-l",
    `vbrowser_cpus=${cpus}`,
    "-l",
    `vbrowser_mem_mb=${memMb}`,
    "-e",
    "DISPLAY=:99.0",
    "-e",
    `NEKO_SCREEN=${resolution}`,
    "-e",
    `NEKO_PASSWORD=${pass}`,
    "-e",
    `NEKO_PASSWORD_ADMIN=${pass}`,
    "-e",
    `NEKO_ADMIN_KEY=${ADMIN_KEY}`,
    "-e",
    `NEKO_BIND=:${port}`,
    "-e",
    `NEKO_EPR=:${udpStart}-${udpEnd}`,
    "-e",
    "NEKO_H264=1",
    image,
  ];

  const { stdout } = await execFileAsync("docker", args);
  const id = stdout.trim();
  return { id, index, port, pass, cpus, memMb };
}

async function removeContainer(id) {
  if (!VALID_ID_RE.test(id)) {
    throw Object.assign(new Error("invalid container id"), { status: 400 });
  }
  try {
    await execFileAsync("docker", ["rm", "-fv", id]);
  } catch (e) {
    if (String(e?.stderr || "").includes("No such container")) {
      return;
    }
    throw e;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (!isAuthorized(req, url)) {
    sendJson(res, 403, { error: "forbidden" });
    return;
  }

  try {
    if (req.method === "GET" && url.pathname === "/health") {
      const containers = await listContainers();
      sendJson(res, 200, {
        ok: true,
        totalCpus: os.cpus().length,
        totalMemMb: Math.floor(os.totalmem() / (1024 * 1024)),
        maxSlots: MAX_SLOTS,
        containers,
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/containers") {
      const containers = await listContainers();
      sendJson(res, 200, { containers });
      return;
    }

    if (req.method === "POST" && url.pathname === "/containers") {
      const body = await readJsonBody(req);
      const result = await new Promise((resolve, reject) => {
        allocateQueue = allocateQueue.then(() =>
          createContainer(body).then(resolve, reject),
        );
      });
      sendJson(res, 201, result);
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/containers/")) {
      const id = decodeURIComponent(url.pathname.slice("/containers/".length));
      await removeContainer(id);
      sendJson(res, 200, { deleted: id });
      return;
    }

    if (req.method === "POST" && url.pathname === "/pull") {
      const body = await readJsonBody(req);
      const image =
        typeof body.image === "string" && body.image.trim()
          ? body.image.trim()
          : DEFAULT_IMAGE;
      await execFileAsync("docker", ["pull", image]);
      sendJson(res, 200, { pulled: image });
      return;
    }

    sendJson(res, 404, { error: "not found" });
  } catch (e) {
    const status = Number(e?.status) || 500;
    console.warn("[host-agent]", req.method, url.pathname, e);
    sendJson(res, status, { error: e?.message || "internal error" });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("[vbrowser-host-agent] listening on :%d", PORT);
});
