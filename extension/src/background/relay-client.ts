import {
  computeHmacHex,
  type ConnectionState,
  type ExtToRelay,
  type PairingCredentials,
  type PondSettings,
  type RelayToExt,
} from "../shared/protocol";

export const RELAY_STALE_MS = 45_000;
export const HANDSHAKE_TIMEOUT_MS = 10_000;
export const MAX_WS_PAYLOAD_BYTES = 32 * 1024 * 1024;
export const RECONNECT_DELAYS_MS = [500, 1000, 2000, 3000, 5000, 8000, 10_000] as const;
const WAKE_MIN_INTERVAL_MS = 1_200;

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export const WS_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
} as const;

export interface RelayClientDeps {
  loadSettings: () => Promise<PondSettings>;
  loadCredentials: () => Promise<PairingCredentials | null>;
  saveCredentials: (creds: PairingCredentials | null) => Promise<void>;
  onSettingsLoaded: (settings: PondSettings) => void;
  onCommand: (id: string, method: string, params: Record<string, unknown>) => Promise<void>;
  onStateChange: (state: ConnectionState) => void;
  getBrowserLabel: () => string;
  extVersion: string;
  createWebSocket?: (url: string) => WebSocketLike;
  now?: () => number;
}

/**
 * Only clear stored extension credentials when the relay explicitly confirms
 * the browser is absent from a healthy paired store (e.g. revoked via CLI).
 * Never wipe credentials on disk-corruption or temporary relay errors.
 */
export function isExplicitUnpairedReason(reason: string): boolean {
  const lower = reason.trim().toLowerCase();
  if (!lower) return false;
  if (lower.includes("corrupt") || lower.includes("temporary") || lower.includes("error loading")) {
    return false;
  }
  return lower.includes("browser is not paired") || lower.includes("revoked");
}

export class RelayConnectionClient {
  private readonly deps: RelayClientDeps;
  private readonly createWs: (url: string) => WebSocketLike;
  private readonly now: () => number;

  private settings: PondSettings;
  private socket: WebSocketLike | null = null;
  private connectionState: ConnectionState = "disconnected";
  private lastError: string | undefined;
  private lastRelayRxAt = 0;
  private lastAttemptAt = 0;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  private connectEpoch = 0;
  private connectInFlight: Promise<void> | null = null;
  private pendingPairCode: string | null = null;
  private pendingPairResolve: ((res: { ok: boolean; error?: string }) => void) | null = null;

  constructor(initialSettings: PondSettings, deps: RelayClientDeps) {
    this.settings = { ...initialSettings };
    this.deps = deps;
    this.createWs =
      deps.createWebSocket ?? ((url: string) => new WebSocket(url) as unknown as WebSocketLike);
    this.now = deps.now ?? (() => Date.now());
  }

  getState(): { connectionState: ConnectionState; lastError?: string } {
    return {
      connectionState: this.connectionState,
      lastError: this.lastError,
    };
  }

  getReconnectAttempt(): number {
    return this.reconnectAttempt;
  }

  private setConnectionState(next: ConnectionState, err?: string): void {
    this.connectionState = next;
    this.lastError = err;
    this.deps.onStateChange(next);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer !== undefined) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
  }

  private resolvePendingPair(res: { ok: boolean; error?: string }): void {
    const fn = this.pendingPairResolve;
    this.pendingPairResolve = null;
    if (fn) fn(res);
  }

  private detachAndCloseSocket(): void {
    this.clearHandshakeTimer();
    const prev = this.socket;
    this.socket = null;
    if (prev) {
      try {
        prev.close();
      } catch {
        // ignore close errors on stale sockets
      }
    }
  }

  sendFrame(frame: ExtToRelay): void {
    const ws = this.socket;
    if (!ws || ws.readyState !== WS_STATE.OPEN) return;
    let serialized: string;
    try {
      serialized = JSON.stringify(frame);
    } catch (err) {
      if (frame.type === "cmd_result") {
        const reason = err instanceof Error ? err.message : String(err);
        ws.send(
          JSON.stringify({
            type: "cmd_result",
            id: frame.id,
            ok: false,
            error: `Failed to serialize result: ${reason}`,
          }),
        );
      }
      return;
    }
    if (serialized.length > MAX_WS_PAYLOAD_BYTES) {
      if (frame.type === "cmd_result") {
        ws.send(
          JSON.stringify({
            type: "cmd_result",
            id: frame.id,
            ok: false,
            error:
              "Response payload exceeds 32 MB WebSocket safety limit; use a viewport screenshot or narrower scope.",
          }),
        );
      }
      return;
    }
    ws.send(serialized);
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const idx = Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1);
    const delay = RECONNECT_DELAYS_MS[idx];
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connectIfNeeded();
    }, delay);
  }

  /**
   * Called on browser startup, alarm keepalive, or popup wake-up.
   * Immediately probes the relay if disconnected and not throttled, without
   * opening duplicate sockets when a connection is already healthy or in progress.
   */
  async wakeAndConnect(): Promise<void> {
    if (this.socket && this.socket.readyState === WS_STATE.OPEN) {
      if (this.lastRelayRxAt > 0 && this.now() - this.lastRelayRxAt > RELAY_STALE_MS) {
        this.detachAndCloseSocket();
      } else {
        return;
      }
    }
    if (this.socket && this.socket.readyState === WS_STATE.CONNECTING) {
      return;
    }
    if (this.now() - this.lastAttemptAt < WAKE_MIN_INTERVAL_MS && this.reconnectTimer !== undefined) {
      return;
    }
    this.clearReconnectTimer();
    await this.connectIfNeeded();
  }

  async forceReconnect(): Promise<void> {
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    this.detachAndCloseSocket();
    await this.connectIfNeeded({ forceReset: true });
  }

  async unpair(): Promise<void> {
    this.connectEpoch += 1;
    this.pendingPairCode = null;
    this.clearReconnectTimer();
    this.detachAndCloseSocket();
    this.resolvePendingPair({ ok: false, error: "已解除配对" });
    await this.deps.saveCredentials(null);
    this.setConnectionState("disconnected", undefined);
  }

  async pairWithCode(code: string, timeoutMs = 12_000): Promise<{ ok: boolean; error?: string }> {
    return new Promise<{ ok: boolean; error?: string }>((resolve) => {
      this.resolvePendingPair({ ok: false, error: "新的配对请求已替代旧请求" });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wrappedResolve = (res: { ok: boolean; error?: string }) => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        resolve(res);
      };
      this.pendingPairResolve = wrappedResolve;
      timer = setTimeout(() => {
        if (this.pendingPairResolve === wrappedResolve) {
          this.pendingPairResolve = null;
          this.pendingPairCode = null;
          if (this.connectionState === "connecting") {
            this.detachAndCloseSocket();
            this.setConnectionState("error", "配对请求超时，请先运行 pond pair");
          }
          resolve({ ok: false, error: "配对请求超时，请先运行 pond pair" });
        }
      }, timeoutMs);
      void this.connectIfNeeded({ forcePairCode: code, forceReset: true });
    });
  }

  async connectIfNeeded(options?: {
    forcePairCode?: string;
    forceReset?: boolean;
  }): Promise<void> {
    const forcePairCode = options?.forcePairCode;
    const forceReset = Boolean(options?.forceReset || forcePairCode);

    // Fast healthy path: open socket with recent traffic avoids redundant storage I/O.
    if (!forceReset && this.socket && this.socket.readyState === WS_STATE.OPEN) {
      if (this.lastRelayRxAt > 0 && this.now() - this.lastRelayRxAt > RELAY_STALE_MS) {
        this.detachAndCloseSocket();
      } else {
        return;
      }
    }

    if (!forceReset && this.socket && this.socket.readyState === WS_STATE.CONNECTING) {
      return;
    }

    // Coalesce concurrent non-forced connect calls while async storage reads are in flight.
    if (!forceReset && this.connectInFlight) {
      return this.connectInFlight;
    }

    const epoch = ++this.connectEpoch;
    const run = this.doConnect(epoch, forcePairCode, forceReset).finally(() => {
      if (this.connectInFlight === run) {
        this.connectInFlight = null;
      }
    });
    this.connectInFlight = run;
    return run;
  }

  private async doConnect(
    epoch: number,
    forcePairCode: string | undefined,
    forceReset: boolean,
  ): Promise<void> {
    this.clearReconnectTimer();

    const loadedSettings = await this.deps.loadSettings();
    if (epoch !== this.connectEpoch) return;
    this.settings = loadedSettings;
    this.deps.onSettingsLoaded(loadedSettings);

    const creds = await this.deps.loadCredentials();
    if (epoch !== this.connectEpoch) return;

    if (!forcePairCode && !creds) {
      this.detachAndCloseSocket();
      this.setConnectionState("disconnected", undefined);
      return;
    }

    if (!forceReset && this.socket) {
      if (
        this.socket.readyState === WS_STATE.OPEN ||
        this.socket.readyState === WS_STATE.CONNECTING
      ) {
        return;
      }
    }

    if (this.socket) {
      this.detachAndCloseSocket();
    }

    if (forcePairCode) {
      this.pendingPairCode = forcePairCode;
    }

    this.lastAttemptAt = this.now();
    this.setConnectionState("connecting", undefined);

    const wsUrl = `ws://127.0.0.1:${this.settings.relayPort}/ws`;
    let ws: WebSocketLike;
    try {
      ws = this.createWs(wsUrl);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.setConnectionState("error", `无法连接到本地中继 127.0.0.1:${this.settings.relayPort}: ${reason}`);
      this.resolvePendingPair({ ok: false, error: this.lastError });
      if (creds) {
        this.scheduleReconnect();
      }
      return;
    }

    this.socket = ws;
    this.clearHandshakeTimer();
    this.handshakeTimer = setTimeout(() => {
      if (this.socket !== ws || this.connectionState === "connected") return;
      this.detachAndCloseSocket();
      this.setConnectionState("error", `本地中继 127.0.0.1:${this.settings.relayPort} 握手超时`);
      this.resolvePendingPair({ ok: false, error: this.lastError });
      void this.deps.loadCredentials().then((c) => {
        if (c && !this.socket) this.scheduleReconnect();
      });
    }, HANDSHAKE_TIMEOUT_MS);

    ws.onopen = () => {
      if (this.socket !== ws) return;
      // Do NOT reset reconnectAttempt here; wait until auth_ok / pair_ok confirms a healthy session.
      this.lastRelayRxAt = this.now();
    };

    ws.onmessage = async (event) => {
      if (this.socket !== ws) return;
      this.lastRelayRxAt = this.now();
      let msg: RelayToExt;
      try {
        msg = JSON.parse(String(event.data)) as RelayToExt;
      } catch {
        return;
      }

      if (msg.type === "challenge") {
        if (this.pendingPairCode) {
          const codeToSend = this.pendingPairCode;
          this.pendingPairCode = null;
          this.sendFrame({
            type: "pair_request",
            code: codeToSend,
            browser_name: this.deps.getBrowserLabel(),
            extension_version: this.deps.extVersion,
          });
          return;
        }
        const latestCreds = await this.deps.loadCredentials();
        if (this.socket !== ws) return;
        if (!latestCreds) {
          this.detachAndCloseSocket();
          this.setConnectionState("disconnected", undefined);
          return;
        }
        const hmac = await computeHmacHex(latestCreds.sharedSecret, msg.nonce);
        if (this.socket !== ws) return;
        this.sendFrame({
          type: "auth",
          browser_id: latestCreds.browserId,
          hmac,
          browser_name: this.deps.getBrowserLabel(),
          extension_version: this.deps.extVersion,
        });
        return;
      }

      if (msg.type === "pair_ok") {
        this.clearHandshakeTimer();
        await this.deps.saveCredentials({
          browserId: msg.browser_id,
          browserName: this.deps.getBrowserLabel(),
          sharedSecret: msg.shared_secret,
        });
        if (this.socket !== ws) return;
        this.reconnectAttempt = 0;
        this.setConnectionState("connected", undefined);
        this.resolvePendingPair({ ok: true });
        return;
      }

      if (msg.type === "pair_err") {
        this.clearHandshakeTimer();
        this.setConnectionState("error", msg.reason);
        this.resolvePendingPair({ ok: false, error: msg.reason });
        this.detachAndCloseSocket();
        return;
      }

      if (msg.type === "auth_ok") {
        this.clearHandshakeTimer();
        this.reconnectAttempt = 0;
        this.setConnectionState("connected", undefined);
        return;
      }

      if (msg.type === "auth_err") {
        this.clearHandshakeTimer();
        this.setConnectionState("error", msg.reason);
        if (isExplicitUnpairedReason(msg.reason)) {
          await this.deps.saveCredentials(null);
          this.detachAndCloseSocket();
          return;
        }
        // Keep stored credentials for transient/corruption errors and retry with backoff.
        this.detachAndCloseSocket();
        const stillPaired = await this.deps.loadCredentials();
        if (stillPaired && !this.socket) {
          this.scheduleReconnect();
        }
        return;
      }

      if (msg.type === "ping") {
        this.sendFrame({ type: "pong", ts: msg.ts });
        return;
      }

      if (msg.type === "cmd") {
        await this.deps.onCommand(msg.id, msg.method, msg.params || {});
      }
    };

    ws.onerror = () => {
      if (this.socket !== ws) return;
      this.setConnectionState(
        "error",
        `无法连接到本地中继 127.0.0.1:${this.settings.relayPort}`,
      );
      this.resolvePendingPair({ ok: false, error: this.lastError });
    };

    ws.onclose = () => {
      if (this.socket !== ws) return;
      this.clearHandshakeTimer();
      this.socket = null;
      if (this.connectionState === "connected") {
        this.setConnectionState("disconnected", undefined);
      } else if (this.connectionState === "connecting") {
        this.setConnectionState(
          "error",
          this.lastError || "连接中断，请核对 8 位配对码或中继状态",
        );
      }
      this.resolvePendingPair({
        ok: false,
        error: this.lastError || "配对连接已断开，请核对配对码重试",
      });
      void this.deps.loadCredentials().then((c) => {
        if (c && !this.socket) {
          this.scheduleReconnect();
        }
      });
    };
  }
}
