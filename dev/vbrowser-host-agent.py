#!/usr/bin/env python3
"""Lightweight host-side agent for 2-tier VBrowser bin-packing.

Runs on each host VM using only the Python 3 standard library (no Node.js or
third-party packages required) and manages local Docker vbrowser containers
over HTTP.
"""

import hmac
import json
import os
import re
import subprocess
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

PORT = int(os.environ.get("BINPACK_HOST_AGENT_PORT", "4000"))
ADMIN_KEY = os.environ.get("VBROWSER_ADMIN_KEY", "")
DEFAULT_IMAGE = os.environ.get("VBROWSER_IMAGE", "howardc93/vbrowser")
MAX_SLOTS = int(os.environ.get("BINPACK_MAX_SLOTS", "64"))
RESERVED_CPUS = int(os.environ.get("BINPACK_RESERVED_CPUS", "1"))
RESERVED_MEM_MB = int(os.environ.get("BINPACK_RESERVED_MEM_MB", "1024"))
QUICKSYNC_MODE = os.environ.get("BINPACK_QUICKSYNC", "auto").lower()
VAAPI_DRIVER = os.environ.get("BINPACK_VAAPI_DRIVER", "iHD")
DRI_RENDER_NODE = "/dev/dri/renderD128"
BASE_HTTP_PORT = 5000
BASE_UDP_PORT = 59000

CONTAINER_LABEL = "vbrowser_binpack=1"
VALID_ID_RE = re.compile(r"^[a-zA-Z0-9_.-]+$")
VALID_RESOLUTION_RE = re.compile(r"^\d+x\d+@\d+$")

# Serialize slot allocation so concurrent POST /containers requests never collide on ports
allocate_lock = threading.Lock()


class HttpError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def has_quicksync() -> bool:
    if QUICKSYNC_MODE in ("0", "false", "no", "off"):
        return False
    return os.path.exists(DRI_RENDER_NODE)


def get_total_mem_mb() -> int:
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    kb = int(line.split()[1])
                    return kb // 1024
    except OSError:
        pass
    try:
        pages = os.sysconf("SC_PHYS_PAGES")
        page_size = os.sysconf("SC_PAGE_SIZE")
        return (pages * page_size) // (1024 * 1024)
    except (ValueError, OSError, AttributeError):
        return 0


def run_docker(args: list[str]) -> str:
    proc = subprocess.run(
        ["docker", *args],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or proc.stdout.strip() or f"docker exited {proc.returncode}")
    return proc.stdout


def list_containers() -> list[dict]:
    ids_out = run_docker([
        "ps",
        "--filter",
        f"label={CONTAINER_LABEL}",
        "--quiet",
        "--no-trunc",
    ])
    ids = [line.strip() for line in ids_out.splitlines() if line.strip()]
    if not ids:
        return []
    inspect_out = run_docker(["inspect", *ids])
    parsed = json.loads(inspect_out)
    result = []
    for c in parsed:
        labels = (c.get("Config") or {}).get("Labels") or {}
        index = int(labels.get("vbrowser_index", -1))
        result.append({
            "id": c.get("Id", ""),
            "index": index,
            "port": BASE_HTTP_PORT + index if index >= 0 else 0,
            "cpus": int(labels.get("vbrowser_cpus", 0) or 0),
            "memMb": int(labels.get("vbrowser_mem_mb", 0) or 0),
            "pool": labels.get("vbrowser_pool", ""),
            "createdAt": c.get("Created", ""),
        })
    return result


def create_container(opts: dict) -> dict:
    cpus = max(1, int(opts.get("cpus") or 2))
    mem_mb = max(512, int(opts.get("memMb") or 2048))
    raw_res = opts.get("resolution")
    resolution = (
        raw_res
        if isinstance(raw_res, str) and VALID_RESOLUTION_RE.match(raw_res)
        else "1280x720@30"
    )
    raw_image = opts.get("image")
    image = (
        raw_image.strip()
        if isinstance(raw_image, str) and raw_image.strip()
        else DEFAULT_IMAGE
    )
    raw_pool = opts.get("pool")
    pool = (
        raw_pool.strip()
        if isinstance(raw_pool, str) and VALID_ID_RE.match(raw_pool.strip())
        else ""
    )

    with allocate_lock:
        existing = list_containers()
        used_cpus = sum(c["cpus"] for c in existing)
        used_mem_mb = sum(c["memMb"] for c in existing)
        usable_cpus = max(0, (os.cpu_count() or 0) - RESERVED_CPUS)
        usable_mem_mb = max(0, get_total_mem_mb() - RESERVED_MEM_MB)
        if used_cpus + cpus > usable_cpus or used_mem_mb + mem_mb > usable_mem_mb:
            raise HttpError(503, "insufficient host capacity")

        used_indices = {c["index"] for c in existing}
        index = next((i for i in range(MAX_SLOTS) if i not in used_indices), -1)
        if index == -1:
            raise HttpError(503, "no free container slots on host")

        port = BASE_HTTP_PORT + index
        udp_port = BASE_UDP_PORT + index
        password = str(uuid.uuid4())
        short_id = password[:8]
        name = f"vbrowser-{index}-{short_id}"

        args = [
            "run",
            "-d",
            "--rm",
            f"--name={name}",
            f"--cpus={cpus}",
            f"--memory={mem_mb}m",
            "--shm-size=1g",
            "--cap-add=SYS_ADMIN",
            "--log-opt",
            "max-size=1g",
            "-p",
            f"{port}:{port}",
            "-p",
            f"{udp_port}:{udp_port}/udp",
            "-l",
            CONTAINER_LABEL,
            "-l",
            f"vbrowser_index={index}",
            "-l",
            f"vbrowser_cpus={cpus}",
            "-l",
            f"vbrowser_mem_mb={mem_mb}",
            "-l",
            f"vbrowser_pool={pool}",
            "-e",
            "DISPLAY=:99.0",
            "-e",
            f"NEKO_SCREEN={resolution}",
            "-e",
            f"NEKO_PASSWORD={password}",
            "-e",
            f"NEKO_PASSWORD_ADMIN={password}",
            "-e",
            f"NEKO_ADMIN_KEY={ADMIN_KEY}",
            "-e",
            f"NEKO_BIND=:{port}",
            "-e",
            f"NEKO_UDPMUX={udp_port}",
            "-e",
            "NEKO_H264=1",
        ]
        if has_quicksync():
            args.extend([
                "--device=/dev/dri:/dev/dri",
                "-e",
                f"LIBVA_DRIVER_NAME={VAAPI_DRIVER}",
            ])
        args.append(image)
        container_id = run_docker(args).strip()
        return {
            "id": container_id,
            "index": index,
            "port": port,
            "pass": password,
            "cpus": cpus,
            "memMb": mem_mb,
        }


def remove_container(container_id: str) -> None:
    if not VALID_ID_RE.match(container_id):
        raise HttpError(400, "invalid container id")
    proc = subprocess.run(
        ["docker", "rm", "-fv", container_id],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0 and "No such container" not in proc.stderr:
        raise RuntimeError(proc.stderr.strip() or f"docker rm exited {proc.returncode}")


class AgentHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:
        # Keep stdout logs concise
        pass

    def _send_json(self, status: int, body: dict) -> None:
        payload = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _is_authorized(self, query: dict[str, list[str]]) -> bool:
        if not ADMIN_KEY:
            return True
        provided = self.headers.get("x-admin-key") or (query.get("key") or [""])[0]
        return hmac.compare_digest(provided, ADMIN_KEY)

    def _read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _dispatch(self, method: str) -> None:
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        if not self._is_authorized(query):
            self._send_json(403, {"error": "forbidden"})
            return

        try:
            if method == "GET" and parsed.path == "/health":
                containers = list_containers()
                self._send_json(200, {
                    "ok": True,
                    "totalCpus": os.cpu_count() or 0,
                    "totalMemMb": get_total_mem_mb(),
                    "maxSlots": MAX_SLOTS,
                    "quickSync": has_quicksync(),
                    "containers": containers,
                })
                return

            if method == "GET" and parsed.path == "/containers":
                self._send_json(200, {"containers": list_containers()})
                return

            if method == "POST" and parsed.path == "/containers":
                body = self._read_json_body()
                result = create_container(body)
                self._send_json(201, result)
                return

            if method == "DELETE" and parsed.path.startswith("/containers/"):
                container_id = unquote(parsed.path[len("/containers/"):])
                remove_container(container_id)
                self._send_json(200, {"deleted": container_id})
                return

            if method == "POST" and parsed.path == "/pull":
                body = self._read_json_body()
                raw_image = body.get("image")
                image = (
                    raw_image.strip()
                    if isinstance(raw_image, str) and raw_image.strip()
                    else DEFAULT_IMAGE
                )
                run_docker(["pull", image])
                self._send_json(200, {"pulled": image})
                return

            self._send_json(404, {"error": "not found"})
        except HttpError as e:
            self._send_json(e.status, {"error": e.message})
        except Exception as e:
            print(f"[host-agent] {method} {parsed.path}: {e}", flush=True)
            self._send_json(500, {"error": str(e) or "internal error"})

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")


def main() -> None:
    server = ThreadingHTTPServer(("0.0.0.0", PORT), AgentHandler)
    print(f"[vbrowser-host-agent] listening on :{PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
