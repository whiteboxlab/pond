import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HANDSHAKE_TIMEOUT_MS,
  isExplicitUnpairedReason,
  MAX_WS_PAYLOAD_BYTES,
  RECONNECT_DELAYS_MS,
  RELAY_STALE_MS,
  RelayConnectionClient,
  WS_STATE,
  type WebSocketLike,
} from "../src/background/relay-client";
import { loadCredentials } from "../src/shared/storage";
import type { ConnectionState, PairingCredentials, PondSettings } from "../src/shared/protocol";

class FakeWebSocket implements WebSocketLike {
  readyState: number = WS_STATE.CONNECTING;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  sent: string[] = [];
  closed = false;
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = WS_STATE.CLOSED;
    this.onclose?.({});
  }

  emitOpen(): void {
    this.readyState = WS_STATE.OPEN;
    this.onopen?.({});
  }

  emitMessage(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  emitConnectionRefused(): void {
    this.readyState = WS_STATE.CLOSED;
    this.onerror?.({});
    this.onclose?.({});
  }
}

const DEFAULT_SETTINGS: PondSettings = {
  relayPort: 19816,
  theme: "auto",
  locale: "en",
  groupColor: "green",
  autoCollapseGroup: true,
  idleMinutes: 10,
};

const SAMPLE_CREDS: PairingCredentials = {
  browserId: "br-9c72d2a9b28a",
  browserName: "Google Chrome",
  sharedSecret: "a1".repeat(32),
};

const realSetTimeout = globalThis.setTimeout.bind(globalThis);

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function waitForCondition(check: () => boolean, maxTicks = 50): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (check()) return;
    await new Promise<void>((resolve) => {
      realSetTimeout(resolve, 1);
    });
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("RelayConnectionClient resilience & auto-reconnect", () => {
  it("distinguishes explicit unpaired/revoked errors from storage corruption notices", () => {
    expect(isExplicitUnpairedReason("Browser is not paired")).toBe(true);
    expect(isExplicitUnpairedReason("Browser pairing was revoked")).toBe(true);
    expect(
      isExplicitUnpairedReason(
        "Local paired browser store is corrupted (347-byte zero-filled file). Run `pond pair` to repair.",
      ),
    ).toBe(false);
    expect(isExplicitUnpairedReason("Temporary error loading paired browser store")).toBe(false);
    expect(isExplicitUnpairedReason("HMAC signature mismatch")).toBe(false);
  });

  it("retries with backoff after reboot until a late-starting relay comes online and authenticates", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const sockets: FakeWebSocket[] = [];
    const states: ConnectionState[] = [];
    let creds: PairingCredentials | null = { ...SAMPLE_CREDS };

    const client = new RelayConnectionClient(DEFAULT_SETTINGS, {
      loadSettings: async () => DEFAULT_SETTINGS,
      loadCredentials: async () => creds,
      saveCredentials: async (next) => {
        creds = next;
      },
      onSettingsLoaded: () => {},
      onCommand: async () => {},
      onStateChange: (s) => states.push(s),
      getBrowserLabel: () => "Google Chrome",
      extVersion: "0.2.2",
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      now: () => Date.now(),
    });

    // Startup attempt #1..#3: relay has not started yet (ECONNREFUSED)
    await client.connectIfNeeded();
    expect(sockets).toHaveLength(1);
    sockets[0].emitConnectionRefused();
    await flushMicrotasks();
    expect(client.getState().connectionState).toBe("error");
    expect(client.getReconnectAttempt()).toBe(1);

    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();
    expect(sockets).toHaveLength(2);
    sockets[1].emitConnectionRefused();
    await flushMicrotasks();
    expect(client.getReconnectAttempt()).toBe(2);

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(sockets).toHaveLength(3);
    sockets[2].emitConnectionRefused();
    await flushMicrotasks();
    expect(client.getReconnectAttempt()).toBe(3);

    // Attempt #4: relay is now online!
    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();
    expect(sockets).toHaveLength(4);
    const liveWs = sockets[3];
    liveWs.emitOpen();
    liveWs.emitMessage({ type: "challenge", nonce: "boot-nonce-1" });
    await waitForCondition(() => liveWs.sent.length > 0);

    expect(liveWs.sent).toHaveLength(1);
    const authFrame = JSON.parse(liveWs.sent[0]) as { type: string; browser_id: string; hmac: string };
    expect(authFrame.type).toBe("auth");
    expect(authFrame.browser_id).toBe(SAMPLE_CREDS.browserId);
    expect(authFrame.hmac).toMatch(/^[0-9a-f]{64}$/);

    liveWs.emitMessage({ type: "auth_ok", browser_id: SAMPLE_CREDS.browserId });
    await flushMicrotasks();
    expect(client.getState().connectionState).toBe("connected");
    expect(client.getReconnectAttempt()).toBe(0);
    expect(creds).not.toBeNull();
    expect(states[states.length - 1]).toBe("connected");
  });

  it("coalesces concurrent startup, alarm, and top-level connect calls into one WebSocket", async () => {
    const sockets: FakeWebSocket[] = [];
    let releaseSettings!: () => void;
    const settingsGate = new Promise<void>((resolve) => {
      releaseSettings = resolve;
    });

    const client = new RelayConnectionClient(DEFAULT_SETTINGS, {
      loadSettings: async () => {
        await settingsGate;
        return DEFAULT_SETTINGS;
      },
      loadCredentials: async () => SAMPLE_CREDS,
      saveCredentials: async () => {},
      onSettingsLoaded: () => {},
      onCommand: async () => {},
      onStateChange: () => {},
      getBrowserLabel: () => "Google Chrome",
      extVersion: "0.2.2",
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const p1 = client.connectIfNeeded();
    const p2 = client.connectIfNeeded();
    const p3 = client.wakeAndConnect();
    releaseSettings();
    await Promise.all([p1, p2, p3]);

    expect(sockets).toHaveLength(1);
  });

  it("ignores stale socket close events after forceReconnect or pairWithCode", async () => {
    const sockets: FakeWebSocket[] = [];
    let creds: PairingCredentials | null = { ...SAMPLE_CREDS };

    const client = new RelayConnectionClient(DEFAULT_SETTINGS, {
      loadSettings: async () => DEFAULT_SETTINGS,
      loadCredentials: async () => creds,
      saveCredentials: async (next) => {
        creds = next;
      },
      onSettingsLoaded: () => {},
      onCommand: async () => {},
      onStateChange: () => {},
      getBrowserLabel: () => "Google Chrome",
      extVersion: "0.2.2",
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    await client.connectIfNeeded();
    const staleWs = sockets[0];
    staleWs.emitOpen();
    // Simulate a delayed onclose firing after the new pair socket is already active
    const savedOnClose = staleWs.onclose;
    staleWs.close = () => {
      staleWs.closed = true;
      staleWs.readyState = WS_STATE.CLOSED;
      // Intentionally defer invoking savedOnClose
    };

    const pairPromise = client.pairWithCode("ABCD-2345");
    await flushMicrotasks();
    expect(sockets).toHaveLength(2);
    const pairWs = sockets[1];

    // Stale socket finally emits close — must NOT fail the new pairing request!
    savedOnClose?.({});
    await flushMicrotasks();
    expect(client.getState().connectionState).toBe("connecting");

    pairWs.emitOpen();
    pairWs.emitMessage({ type: "challenge", nonce: "pair-nonce" });
    await flushMicrotasks();
    pairWs.emitMessage({
      type: "pair_ok",
      browser_id: "br-new123456",
      shared_secret: "b2".repeat(32),
    });
    const res = await pairPromise;
    expect(res).toEqual({ ok: true });
    expect(client.getState().connectionState).toBe("connected");
    expect(creds?.browserId).toBe("br-new123456");
  });

  it("aborts stalled CONNECTING handshakes on timeout and recovers on retry", async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];

    const client = new RelayConnectionClient(DEFAULT_SETTINGS, {
      loadSettings: async () => DEFAULT_SETTINGS,
      loadCredentials: async () => SAMPLE_CREDS,
      saveCredentials: async () => {},
      onSettingsLoaded: () => {},
      onCommand: async () => {},
      onStateChange: () => {},
      getBrowserLabel: () => "Google Chrome",
      extVersion: "0.2.2",
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      now: () => Date.now(),
    });

    await client.connectIfNeeded();
    expect(sockets).toHaveLength(1);
    // Socket stays stuck in CONNECTING forever (e.g. half-open loopback during OS boot)
    await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS + 10);
    await flushMicrotasks();
    expect(sockets[0].closed).toBe(true);
    expect(client.getState().connectionState).toBe("error");

    // Backoff triggers a clean retry socket
    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();
    expect(sockets).toHaveLength(2);
  });

  it("preserves credentials on storage-corruption auth_err and wipes only on explicit unpaired", async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    let creds: PairingCredentials | null = { ...SAMPLE_CREDS };

    const client = new RelayConnectionClient(DEFAULT_SETTINGS, {
      loadSettings: async () => DEFAULT_SETTINGS,
      loadCredentials: async () => creds,
      saveCredentials: async (next) => {
        creds = next;
      },
      onSettingsLoaded: () => {},
      onCommand: async () => {},
      onStateChange: () => {},
      getBrowserLabel: () => "Google Chrome",
      extVersion: "0.2.2",
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      now: () => Date.now(),
    });

    await client.connectIfNeeded();
    sockets[0].emitOpen();
    sockets[0].emitMessage({
      type: "auth_err",
      reason: "Local paired browser store is corrupted (347-byte zero-filled file).",
    });
    await flushMicrotasks();
    // Credentials MUST survive corruption notice and schedule retry
    expect(creds).not.toBeNull();

    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();
    expect(sockets).toHaveLength(2);

    // Explicit revocation/unpaired notice clears stored credentials and stops reconnecting
    sockets[1].emitOpen();
    sockets[1].emitMessage({
      type: "auth_err",
      reason: "Browser is not paired",
    });
    await flushMicrotasks();
    expect(creds).toBeNull();

    await vi.advanceTimersByTimeAsync(20_000);
    await flushMicrotasks();
    expect(sockets).toHaveLength(2);
  });

  it("does not reset reconnect backoff on raw TCP open without auth_ok and replaces stale sockets on wake", async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];

    const client = new RelayConnectionClient(DEFAULT_SETTINGS, {
      loadSettings: async () => DEFAULT_SETTINGS,
      loadCredentials: async () => SAMPLE_CREDS,
      saveCredentials: async () => {},
      onSettingsLoaded: () => {},
      onCommand: async () => {},
      onStateChange: () => {},
      getBrowserLabel: () => "Google Chrome",
      extVersion: "0.2.2",
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      now: () => Date.now(),
    });

    // Open then drop immediately without auth_ok -> reconnectAttempt must keep growing (no 500ms storm)
    await client.connectIfNeeded();
    sockets[0].emitOpen();
    sockets[0].close();
    await flushMicrotasks();
    expect(client.getReconnectAttempt()).toBe(1);

    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();
    sockets[1].emitOpen();
    sockets[1].close();
    await flushMicrotasks();
    expect(client.getReconnectAttempt()).toBe(2);

    // Succeed on attempt #3 -> backoff resets to 0
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    sockets[2].emitOpen();
    sockets[2].emitMessage({ type: "auth_ok", browser_id: SAMPLE_CREDS.browserId });
    await flushMicrotasks();
    expect(client.getState().connectionState).toBe("connected");
    expect(client.getReconnectAttempt()).toBe(0);

    // Simulate OS sleep leaving socket silent beyond RELAY_STALE_MS -> wakeAndConnect tears it down
    await vi.advanceTimersByTimeAsync(RELAY_STALE_MS + 5_000);
    await client.wakeAndConnect();
    await flushMicrotasks();
    expect(sockets[2].closed).toBe(true);
    expect(sockets).toHaveLength(4);
  });

  it("caps reconnect backoff across 20 consecutive boot failures and resets cleanly once relay arrives", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const sockets: FakeWebSocket[] = [];
    const client = new RelayConnectionClient(DEFAULT_SETTINGS, {
      loadSettings: async () => DEFAULT_SETTINGS,
      loadCredentials: async () => SAMPLE_CREDS,
      saveCredentials: async () => {},
      onSettingsLoaded: () => {},
      onCommand: async () => {},
      onStateChange: () => {},
      getBrowserLabel: () => "Google Chrome",
      extVersion: "0.2.2",
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      now: () => Date.now(),
    });

    await client.connectIfNeeded();
    for (let i = 0; i < 20; i += 1) {
      sockets[sockets.length - 1].emitConnectionRefused();
      await flushMicrotasks();
      const expectedDelay = RECONNECT_DELAYS_MS[Math.min(i, RECONNECT_DELAYS_MS.length - 1)];
      await vi.advanceTimersByTimeAsync(expectedDelay);
      await flushMicrotasks();
    }
    expect(sockets).toHaveLength(21);
    expect(client.getReconnectAttempt()).toBe(20);

    const liveWs = sockets[20];
    liveWs.emitOpen();
    liveWs.emitMessage({ type: "auth_ok", browser_id: SAMPLE_CREDS.browserId });
    await flushMicrotasks();
    expect(client.getState().connectionState).toBe("connected");
    expect(client.getReconnectAttempt()).toBe(0);
  });

  it("handles rapid double pairWithCode calls and timeout cleanup without leaking pendingPairCode", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const sockets: FakeWebSocket[] = [];
    let creds: PairingCredentials | null = { ...SAMPLE_CREDS };

    const client = new RelayConnectionClient(DEFAULT_SETTINGS, {
      loadSettings: async () => DEFAULT_SETTINGS,
      loadCredentials: async () => creds,
      saveCredentials: async (next) => {
        creds = next;
      },
      onSettingsLoaded: () => {},
      onCommand: async () => {},
      onStateChange: () => {},
      getBrowserLabel: () => "Google Chrome",
      extVersion: "0.2.2",
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      now: () => Date.now(),
    });

    // Rapid double pair call: first must reject cleanly, second times out cleanly
    const p1 = client.pairWithCode("AAAA-1111", 500);
    const p2 = client.pairWithCode("BBBB-2222", 500);
    const r1 = await p1;
    expect(r1.ok).toBe(false);

    await vi.advanceTimersByTimeAsync(600);
    const r2 = await p2;
    expect(r2.ok).toBe(false);
    expect(r2.error).toContain("超时");

    // Subsequent normal auth connect must NOT send stale pair_request ("BBBB-2222")
    await client.forceReconnect();
    const ws = sockets[sockets.length - 1];
    ws.emitOpen();
    ws.emitMessage({ type: "challenge", nonce: "after-timeout-nonce" });
    await waitForCondition(() => ws.sent.length > 0);
    const frame = JSON.parse(ws.sent[0]) as { type: string };
    expect(frame.type).toBe("auth");
  });

  it("cancels in-flight connect cleanly if unpair() runs during async settings load", async () => {
    const sockets: FakeWebSocket[] = [];
    let releaseSettings!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSettings = resolve;
    });
    let creds: PairingCredentials | null = { ...SAMPLE_CREDS };

    const client = new RelayConnectionClient(DEFAULT_SETTINGS, {
      loadSettings: async () => {
        await gate;
        return DEFAULT_SETTINGS;
      },
      loadCredentials: async () => creds,
      saveCredentials: async (next) => {
        creds = next;
      },
      onSettingsLoaded: () => {},
      onCommand: async () => {},
      onStateChange: () => {},
      getBrowserLabel: () => "Google Chrome",
      extVersion: "0.2.2",
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const connectP = client.connectIfNeeded();
    await client.unpair();
    releaseSettings();
    await connectP;

    expect(creds).toBeNull();
    expect(sockets).toHaveLength(0);
    expect(client.getState().connectionState).toBe("disconnected");
  });

  it("guards against >32 MB cmd_result frames and ignores malformed non-JSON relay frames", async () => {
    const sockets: FakeWebSocket[] = [];
    const client = new RelayConnectionClient(DEFAULT_SETTINGS, {
      loadSettings: async () => DEFAULT_SETTINGS,
      loadCredentials: async () => SAMPLE_CREDS,
      saveCredentials: async () => {},
      onSettingsLoaded: () => {},
      onCommand: async () => {},
      onStateChange: () => {},
      getBrowserLabel: () => "Google Chrome",
      extVersion: "0.2.2",
      createWebSocket: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    await client.connectIfNeeded();
    const ws = sockets[0];
    ws.emitOpen();
    ws.emitMessage({ type: "auth_ok", browser_id: SAMPLE_CREDS.browserId });
    await flushMicrotasks();

    // Malformed non-JSON frame must not throw or disconnect
    ws.onmessage?.({ data: "{not valid json" });
    expect(client.getState().connectionState).toBe("connected");

    // Oversized >32 MB cmd_result must be replaced with a clean error frame
    client.sendFrame({
      type: "cmd_result",
      id: "c-huge",
      ok: true,
      result: "x".repeat(MAX_WS_PAYLOAD_BYTES + 128),
    });
    expect(ws.sent).toHaveLength(1);
    const sent = JSON.parse(ws.sent[0]) as { id: string; ok: boolean; error?: string };
    expect(sent.id).toBe("c-huge");
    expect(sent.ok).toBe(false);
    expect(sent.error).toContain("32 MB");
  });

  it("loadCredentials safely rejects malformed or partial credential objects in chrome.storage.local", async () => {
    const badEntries = [
      undefined,
      null,
      {},
      { browserId: "", sharedSecret: "a".repeat(64) },
      { browserId: "br-1", sharedSecret: "   " },
      { browserId: 12345, sharedSecret: "a".repeat(64) },
    ];
    for (const entry of badEntries) {
      vi.stubGlobal("chrome", {
        storage: {
          local: {
            get: vi.fn(async () => ({ pond_credentials: entry })),
          },
        },
      });
      expect(await loadCredentials()).toBeNull();
    }

    vi.stubGlobal("chrome", {
      storage: {
        local: {
          get: vi.fn(async () => ({
            pond_credentials: { browserId: "br-valid", sharedSecret: "ab".repeat(32) },
          })),
        },
      },
    });
    expect(await loadCredentials()).toEqual({
      browserId: "br-valid",
      browserName: "Google Chrome",
      sharedSecret: "ab".repeat(32),
    });
  });
});
