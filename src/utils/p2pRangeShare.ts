import type { CustomSourceOptions } from "mediabunny";

export const P2P_RANGE_CHANNEL = "watchparty-file-range";

// 60 KiB payload + 8-byte header stays safely under Safari/Firefox/Chrome SCTP message limits
const CHUNK_SIZE = 60 * 1024;
const HEADER_SIZE = 8;
const FLAG_DONE = 1;
const HIGH_WATER_MARK = 1024 * 1024;
const LOW_WATER_MARK = 256 * 1024;

export interface P2PRangeMeta {
  size: number;
  name: string;
  mimeType: string;
}

type ServerControlMsg =
  | ({ type: "meta" } & P2PRangeMeta)
  | { type: "error"; reqId: number; message: string };

type ClientControlMsg = {
  type: "read";
  reqId: number;
  start: number;
  end: number;
};

function waitForDrain(dc: RTCDataChannel): Promise<void> {
  if (dc.readyState !== "open" || dc.bufferedAmount <= HIGH_WATER_MARK) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => {
      dc.removeEventListener("bufferedamountlow", done);
      dc.removeEventListener("close", done);
      resolve();
    };
    dc.addEventListener("bufferedamountlow", done);
    dc.addEventListener("close", done);
  });
}

/**
 * Serves byte ranges from a local File over WebRTC DataChannels, acting like
 * a lightweight P2P HTTP range server for connected viewers.
 */
export class P2PRangeServer {
  private readonly file: File;
  private readonly peers = new Map<string, RTCDataChannel>();
  private stopped = false;

  constructor(file: File) {
    this.file = file;
  }

  addPeer(peerId: string, dc: RTCDataChannel): void {
    if (this.stopped) {
      dc.close();
      return;
    }
    this.removePeer(peerId);
    dc.binaryType = "arraybuffer";
    dc.bufferedAmountLowThreshold = LOW_WATER_MARK;
    this.peers.set(peerId, dc);

    const sendMeta = () => {
      if (this.stopped || dc.readyState !== "open") {
        return;
      }
      const meta: ServerControlMsg = {
        type: "meta",
        size: this.file.size,
        name: this.file.name,
        mimeType: this.file.type,
      };
      dc.send(JSON.stringify(meta));
    };

    if (dc.readyState === "open") {
      sendMeta();
    } else {
      dc.addEventListener("open", sendMeta, { once: true });
    }

    // Serialize reads per peer to bound memory and keep SCTP backpressure smooth
    let queue = Promise.resolve();
    dc.addEventListener("message", (event) => {
      if (this.stopped || typeof event.data !== "string") {
        return;
      }
      let msg: ClientControlMsg;
      try {
        msg = JSON.parse(event.data) as ClientControlMsg;
      } catch {
        return;
      }
      if (msg.type !== "read") {
        return;
      }
      queue = queue.then(() => this.handleRead(dc, msg));
    });

    dc.addEventListener("close", () => {
      if (this.peers.get(peerId) === dc) {
        this.peers.delete(peerId);
      }
    });
  }

  private async handleRead(
    dc: RTCDataChannel,
    req: ClientControlMsg,
  ): Promise<void> {
    if (this.stopped || dc.readyState !== "open") {
      return;
    }
    try {
      const start = Math.max(0, Math.min(req.start, this.file.size));
      const end = Math.max(start, Math.min(req.end, this.file.size));
      const sliceBuf = new Uint8Array(
        await this.file.slice(start, end).arrayBuffer(),
      );
      if (this.stopped || dc.readyState !== "open") {
        return;
      }
      if (sliceBuf.byteLength === 0) {
        const frame = new Uint8Array(HEADER_SIZE);
        const view = new DataView(frame.buffer);
        view.setUint32(0, req.reqId);
        view.setUint32(4, FLAG_DONE);
        dc.send(frame);
        return;
      }
      for (let offset = 0; offset < sliceBuf.byteLength; offset += CHUNK_SIZE) {
        if (this.stopped || dc.readyState !== "open") {
          return;
        }
        await waitForDrain(dc);
        if (this.stopped || dc.readyState !== "open") {
          return;
        }
        const chunkEnd = Math.min(offset + CHUNK_SIZE, sliceBuf.byteLength);
        const isLast = chunkEnd >= sliceBuf.byteLength;
        const frame = new Uint8Array(HEADER_SIZE + (chunkEnd - offset));
        const view = new DataView(frame.buffer);
        view.setUint32(0, req.reqId);
        view.setUint32(4, isLast ? FLAG_DONE : 0);
        frame.set(sliceBuf.subarray(offset, chunkEnd), HEADER_SIZE);
        dc.send(frame);
      }
    } catch (err) {
      if (!this.stopped && dc.readyState === "open") {
        const errorMsg: ServerControlMsg = {
          type: "error",
          reqId: req.reqId,
          message: err instanceof Error ? err.message : "Failed to read file",
        };
        dc.send(JSON.stringify(errorMsg));
      }
    }
  }

  removePeer(peerId: string): void {
    const dc = this.peers.get(peerId);
    if (dc) {
      this.peers.delete(peerId);
      try {
        dc.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    for (const dc of this.peers.values()) {
      try {
        dc.close();
      } catch {
        // Ignore close errors
      }
    }
    this.peers.clear();
  }
}

interface PendingRead {
  chunks: Uint8Array[];
  totalBytes: number;
  resolve: (data: Uint8Array) => void;
  reject: (err: Error) => void;
}

/**
 * Connects to a sharer's P2PRangeServer over an RTCDataChannel and exposes
 * random-access byte reads compatible with mediabunny's CustomSource.
 */
export class P2PRangeClient {
  private readonly dc: RTCDataChannel;
  private nextReqId = 1;
  private readonly pending = new Map<number, PendingRead>();
  private meta?: P2PRangeMeta;
  private metaResolve?: (meta: P2PRangeMeta) => void;
  private metaReject?: (err: Error) => void;
  private readonly metaPromise: Promise<P2PRangeMeta>;
  private destroyed = false;

  constructor(dc: RTCDataChannel) {
    this.dc = dc;
    this.dc.binaryType = "arraybuffer";
    this.metaPromise = new Promise<P2PRangeMeta>((resolve, reject) => {
      this.metaResolve = resolve;
      this.metaReject = reject;
    });

    this.dc.addEventListener("message", this.onMessage);
    this.dc.addEventListener("close", this.onClose);
    this.dc.addEventListener("error", this.onClose);
  }

  private onMessage = (event: MessageEvent) => {
    if (this.destroyed) {
      return;
    }
    if (typeof event.data === "string") {
      let msg: ServerControlMsg;
      try {
        msg = JSON.parse(event.data) as ServerControlMsg;
      } catch {
        return;
      }
      if (msg.type === "meta") {
        this.meta = { size: msg.size, name: msg.name, mimeType: msg.mimeType };
        this.metaResolve?.(this.meta);
        this.metaResolve = undefined;
        this.metaReject = undefined;
      } else if (msg.type === "error") {
        const entry = this.pending.get(msg.reqId);
        if (entry) {
          this.pending.delete(msg.reqId);
          entry.reject(new Error(msg.message));
        }
      }
      return;
    }
    if (!(event.data instanceof ArrayBuffer) || event.data.byteLength < HEADER_SIZE) {
      return;
    }
    const view = new DataView(event.data);
    const reqId = view.getUint32(0);
    const flags = view.getUint32(4);
    const entry = this.pending.get(reqId);
    if (!entry) {
      return;
    }
    if (event.data.byteLength > HEADER_SIZE) {
      const payload = new Uint8Array(event.data, HEADER_SIZE);
      entry.chunks.push(payload);
      entry.totalBytes += payload.byteLength;
    }
    if ((flags & FLAG_DONE) !== 0) {
      this.pending.delete(reqId);
      const out = new Uint8Array(entry.totalBytes);
      let offset = 0;
      for (const chunk of entry.chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      entry.resolve(out);
    }
  };

  private onClose = () => {
    this.failAll(new Error("Direct file share connection closed"));
  };

  private failAll(err: Error): void {
    if (this.metaReject) {
      this.metaReject(err);
      this.metaResolve = undefined;
      this.metaReject = undefined;
    }
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
    this.pending.clear();
  }

  waitForMeta(): Promise<P2PRangeMeta> {
    if (this.meta) {
      return Promise.resolve(this.meta);
    }
    return this.metaPromise;
  }

  read(start: number, end: number): Promise<Uint8Array> {
    if (this.destroyed || this.dc.readyState !== "open") {
      return Promise.reject(new Error("Direct file share connection closed"));
    }
    if (end <= start) {
      return Promise.resolve(new Uint8Array(0));
    }
    const reqId = this.nextReqId++;
    return new Promise<Uint8Array>((resolve, reject) => {
      this.pending.set(reqId, {
        chunks: [],
        totalBytes: 0,
        resolve,
        reject,
      });
      const req: ClientControlMsg = { type: "read", reqId, start, end };
      try {
        this.dc.send(JSON.stringify(req));
      } catch (err) {
        this.pending.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  createCustomSourceOptions(): CustomSourceOptions {
    return {
      getSize: () => this.waitForMeta().then((m) => m.size),
      read: (start, end) => this.read(start, end),
      prefetchProfile: "network",
      maxCacheSize: 16 * 1024 * 1024,
      dispose: () => this.destroy(),
    };
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.dc.removeEventListener("message", this.onMessage);
    this.dc.removeEventListener("close", this.onClose);
    this.dc.removeEventListener("error", this.onClose);
    this.failAll(new Error("Direct file share stopped"));
    try {
      this.dc.close();
    } catch {
      // Ignore close errors
    }
  }
}
