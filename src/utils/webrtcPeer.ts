export interface SignalMessage {
  ice?: RTCIceCandidateInit;
  sdp?: RTCSessionDescriptionInit;
}

export interface WebRTCPeerOptions {
  iceServers: RTCIceServer[];
  /** Whether this side sends offers on negotiationneeded and triggers ICE restarts */
  isOfferer: boolean;
  /** Polite peer rolls back on offer glare; impolite peer ignores colliding offers */
  isPolite: boolean;
  sendSignal: (msg: SignalMessage) => void;
  transformRemoteOffer?: (sdp: string) => string;
  transformLocalAnswer?: (sdp: string) => string;
  onBeforeAnswer?: (pc: RTCPeerConnection) => Promise<void> | void;
  onNegotiated?: (pc: RTCPeerConnection) => void;
  onTrack?: (event: RTCTrackEvent) => void;
  onDataChannel?: (event: RTCDataChannelEvent) => void;
  onFailed?: () => void;
}

/**
 * Shared WebRTC peer connection wrapper implementing serialized signaling,
 * trickle ICE candidate queueing, Perfect Negotiation glare handling, and ICE restart.
 */
export class WebRTCPeer {
  readonly pc: RTCPeerConnection;
  private readonly opts: WebRTCPeerOptions;
  private pendingIce: RTCIceCandidateInit[] = [];
  private signalQueue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(opts: WebRTCPeerOptions) {
    this.opts = opts;
    this.pc = new RTCPeerConnection({ iceServers: opts.iceServers });

    this.pc.onicecandidate = (event) => {
      if (!this.closed && event.candidate) {
        this.opts.sendSignal({ ice: event.candidate });
      }
    };

    if (opts.onTrack) {
      this.pc.ontrack = opts.onTrack;
    }

    if (opts.onDataChannel) {
      this.pc.ondatachannel = opts.onDataChannel;
    }

    this.pc.oniceconnectionstatechange = () => {
      if (this.closed) {
        return;
      }
      if (this.pc.iceConnectionState === "failed") {
        if (this.opts.isOfferer && this.pc.signalingState === "stable") {
          this.enqueue(() => this.sendOffer(true));
        } else if (this.pc.connectionState === "failed") {
          this.opts.onFailed?.();
        }
      }
    };

    if (opts.isOfferer) {
      this.pc.onnegotiationneeded = () => {
        this.enqueue(async () => {
          if (this.closed || this.pc.signalingState !== "stable") {
            return;
          }
          await this.sendOffer(false);
        });
      };
    }
  }

  private enqueue(task: () => Promise<void>): void {
    this.signalQueue = this.signalQueue
      .then(async () => {
        if (!this.closed) {
          await task();
        }
      })
      .catch((err) => {
        console.warn("[WebRTCPeer] signaling error:", err);
      });
  }

  private async flushPendingIce(): Promise<void> {
    if (this.pendingIce.length === 0) {
      return;
    }
    const queued = this.pendingIce;
    this.pendingIce = [];
    for (const candidate of queued) {
      if (this.closed) {
        return;
      }
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (e) {
        console.warn("[WebRTCPeer] addIceCandidate failed:", e);
      }
    }
  }

  async sendOffer(iceRestart = false): Promise<void> {
    if (this.closed || this.pc.signalingState !== "stable") {
      return;
    }
    try {
      const offer = await this.pc.createOffer(
        iceRestart ? { iceRestart: true } : undefined,
      );
      if (this.closed || this.pc.signalingState !== "stable") {
        return;
      }
      await this.pc.setLocalDescription(offer);
      if (this.pc.localDescription) {
        this.opts.sendSignal({ sdp: this.pc.localDescription });
      }
    } catch (e) {
      console.warn("[WebRTCPeer] createOffer failed:", e);
    }
  }

  handleSignal(msg: SignalMessage): void {
    if (this.closed || !msg) {
      return;
    }
    this.enqueue(async () => {
      if (this.closed) {
        return;
      }
      if (msg.ice !== undefined) {
        if (this.pc.remoteDescription && this.pc.remoteDescription.type) {
          try {
            await this.pc.addIceCandidate(new RTCIceCandidate(msg.ice));
          } catch (e) {
            console.warn("[WebRTCPeer] addIceCandidate failed:", e);
          }
        } else {
          this.pendingIce.push(msg.ice);
        }
        return;
      }

      if (msg.sdp?.type === "offer") {
        if (this.pc.signalingState !== "stable") {
          if (!this.opts.isPolite) {
            return;
          }
          await this.pc.setLocalDescription({ type: "rollback" });
        }
        const remoteOffer: RTCSessionDescriptionInit =
          msg.sdp.sdp && this.opts.transformRemoteOffer
            ? { ...msg.sdp, sdp: this.opts.transformRemoteOffer(msg.sdp.sdp) }
            : msg.sdp;
        await this.pc.setRemoteDescription(
          new RTCSessionDescription(remoteOffer),
        );
        await this.flushPendingIce();
        if (this.opts.onBeforeAnswer) {
          await this.opts.onBeforeAnswer(this.pc);
        }
        const answer = await this.pc.createAnswer();
        if (answer.sdp && this.opts.transformLocalAnswer) {
          answer.sdp = this.opts.transformLocalAnswer(answer.sdp);
        }
        await this.pc.setLocalDescription(answer);
        if (this.pc.localDescription) {
          this.opts.sendSignal({ sdp: this.pc.localDescription });
        }
        this.opts.onNegotiated?.(this.pc);
        return;
      }

      if (msg.sdp?.type === "answer") {
        if (this.pc.signalingState !== "have-local-offer") {
          return;
        }
        await this.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        await this.flushPendingIce();
        this.opts.onNegotiated?.(this.pc);
      }
    });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.pendingIce = [];
    try {
      this.pc.close();
    } catch {
      // Ignore close errors
    }
  }
}
