import {
  computeHmacHex,
  type ConnectionState,
  type ExtToRelay,
  type PondRuntimeStatus,
  type PondSettings,
  type RelayToExt,
} from "../shared/protocol";
import {
  appendActivityLog,
  loadCredentials,
  loadSettings,
  saveCredentials,
} from "../shared/storage";
import { dispatchAction } from "./actions";
import { DebuggerHub } from "./debugger";

const EXT_VERSION =
  (typeof chrome !== "undefined" && chrome.runtime?.getManifest?.().version) || "0.2.0";
const KEEPALIVE_ALARM = "pond-keepalive";
const RELAY_STALE_MS = 45_000;

let settings: PondSettings = {
  relayPort: 19816,
  theme: "auto",
  locale: "auto",
  groupColor: "green",
  autoCollapseGroup: true,
  idleMinutes: 10,
};
let hub = new DebuggerHub(settings);
let socket: WebSocket | null = null;
let connectionState: ConnectionState = "disconnected";
let lastError: string | undefined;
let lastRelayRxAt = 0;
let inFlightCount = 0;
let handoffCount = 0;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let pendingPairResolve: ((res: { ok: boolean; error?: string }) => void) | null = null;
let pendingPairCode: string | null = null;

function browserLabel(): string {
  const ua = navigator.userAgent;
  if (ua.includes("Edg/")) return "Microsoft Edge";
  return "Google Chrome";
}

function updateBadge(mode: "off" | "on" | "run" | "wait"): void {
  if (!chrome.action) return;
  if (mode === "off") {
    void chrome.action.setBadgeText({ text: "" });
    return;
  }
  const map = {
    on: { text: "ON", color: "#047857" },
    run: { text: "RUN", color: "#2563eb" },
    wait: { text: "WAIT", color: "#b45309" },
  } as const;
  const spec = map[mode];
  void chrome.action.setBadgeBackgroundColor({ color: spec.color });
  void chrome.action.setBadgeText({ text: spec.text });
}

function syncBadgeState(): void {
  if (connectionState !== "connected") {
    updateBadge("off");
  } else if (handoffCount > 0) {
    updateBadge("wait");
  } else if (inFlightCount > 0) {
    updateBadge("run");
  } else {
    updateBadge("on");
  }
}

const MAX_WS_PAYLOAD_BYTES = 32 * 1024 * 1024;

function sendFrame(frame: ExtToRelay): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  let serialized: string;
  try {
    serialized = JSON.stringify(frame);
  } catch (err) {
    if (frame.type === "cmd_result") {
      const reason = err instanceof Error ? err.message : String(err);
      socket.send(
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
      socket.send(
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
  socket.send(serialized);
}

function scheduleReconnect(): void {
  clearTimeout(reconnectTimer);
  const delays = [500, 1500, 4000, 8000];
  const delay = delays[Math.min(reconnectAttempt, delays.length - 1)];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    void connectRelayIfNeeded();
  }, delay);
}

async function connectRelayIfNeeded(forcePairCode?: string): Promise<void> {
  // Fast health check: if socket is OPEN and recently heard from relay, avoid redundant storage I/O.
  if (!forcePairCode && socket && socket.readyState === WebSocket.OPEN) {
    if (lastRelayRxAt > 0 && Date.now() - lastRelayRxAt > RELAY_STALE_MS) {
      // Half-open dead socket (e.g. after system sleep) -> tear down and reconnect immediately
      try {
        socket.close();
      } catch {
        // ignore
      }
      socket = null;
    } else {
      return;
    }
  }

  settings = await loadSettings();
  hub.updateSettings(settings);
  const creds = await loadCredentials();

  if (!forcePairCode && !creds) {
    connectionState = "disconnected";
    syncBadgeState();
    return;
  }

  if (
    socket &&
    (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
  ) {
    if (!forcePairCode) return;
    socket.close();
  }

  if (forcePairCode) {
    pendingPairCode = forcePairCode;
  }

  connectionState = "connecting";
  lastError = undefined;
  const wsUrl = `ws://127.0.0.1:${settings.relayPort}/ws`;
  const ws = new WebSocket(wsUrl);
  socket = ws;

  ws.onopen = () => {
    reconnectAttempt = 0;
    lastRelayRxAt = Date.now();
  };

  ws.onmessage = async (event) => {
    lastRelayRxAt = Date.now();
    let msg: RelayToExt;
    try {
      msg = JSON.parse(String(event.data)) as RelayToExt;
    } catch {
      return;
    }

    if (msg.type === "challenge") {
      if (pendingPairCode) {
        const codeToSend = pendingPairCode;
        pendingPairCode = null;
        sendFrame({
          type: "pair_request",
          code: codeToSend,
          browser_name: browserLabel(),
          extension_version: EXT_VERSION,
        });
        return;
      }
      const latestCreds = await loadCredentials();
      if (!latestCreds) {
        ws.close();
        return;
      }
      const hmac = await computeHmacHex(latestCreds.sharedSecret, msg.nonce);
      sendFrame({
        type: "auth",
        browser_id: latestCreds.browserId,
        hmac,
        browser_name: browserLabel(),
        extension_version: EXT_VERSION,
      });
      return;
    }

    if (msg.type === "pair_ok") {
      await saveCredentials({
        browserId: msg.browser_id,
        browserName: browserLabel(),
        sharedSecret: msg.shared_secret,
      });
      connectionState = "connected";
      lastError = undefined;
      syncBadgeState();
      if (pendingPairResolve) {
        pendingPairResolve({ ok: true });
        pendingPairResolve = null;
      }
      return;
    }

    if (msg.type === "pair_err") {
      connectionState = "error";
      lastError = msg.reason;
      syncBadgeState();
      if (pendingPairResolve) {
        pendingPairResolve({ ok: false, error: msg.reason });
        pendingPairResolve = null;
      }
      ws.close();
      return;
    }

    if (msg.type === "auth_ok") {
      connectionState = "connected";
      lastError = undefined;
      syncBadgeState();
      return;
    }

    if (msg.type === "auth_err") {
      connectionState = "error";
      lastError = msg.reason;
      syncBadgeState();
      if (msg.reason.toLowerCase().includes("not paired")) {
        await saveCredentials(null);
      }
      ws.close();
      return;
    }

    if (msg.type === "ping") {
      sendFrame({ type: "pong", ts: msg.ts });
      return;
    }

    if (msg.type === "cmd") {
      const isHandoff = msg.method === "handoff";
      inFlightCount += 1;
      if (isHandoff) handoffCount += 1;
      syncBadgeState();

      const nowTime = new Date().toTimeString().slice(0, 8);
      const startedAt = Date.now();
      let hostLabel = "browser";
      try {
        const res = await dispatchAction(hub, msg.method, msg.params || {});
        const durationMs = Date.now() - startedAt;
        const maybeUrl =
          (res as { url?: string })?.url ||
          (typeof msg.params?.url === "string" ? msg.params.url : "");
        if (maybeUrl) {
          try {
            hostLabel = new URL(maybeUrl).host || hostLabel;
          } catch {
            // keep default
          }
        }
        sendFrame({ type: "cmd_result", id: msg.id, ok: true, result: res });
        void appendActivityLog({
          id: msg.id,
          time: nowTime,
          action: msg.method,
          host: hostLabel,
          ok: true,
          durationMs,
        });
      } catch (err) {
        const durationMs = Date.now() - startedAt;
        const reason = err instanceof Error ? err.message : String(err);
        sendFrame({ type: "cmd_result", id: msg.id, ok: false, error: reason });
        void appendActivityLog({
          id: msg.id,
          time: nowTime,
          action: msg.method,
          host: hostLabel,
          ok: false,
          durationMs,
          detail: reason,
        });
      } finally {
        inFlightCount = Math.max(0, inFlightCount - 1);
        if (isHandoff) handoffCount = Math.max(0, handoffCount - 1);
        syncBadgeState();
      }
    }
  };

  ws.onerror = () => {
    connectionState = "error";
    lastError = `无法连接到本地中继 127.0.0.1:${settings.relayPort}`;
    if (pendingPairResolve) {
      pendingPairResolve({ ok: false, error: lastError });
      pendingPairResolve = null;
    }
  };

  ws.onclose = () => {
    if (socket === ws) {
      socket = null;
    }
    if (connectionState === "connected") {
      connectionState = "disconnected";
    } else if (connectionState === "connecting") {
      connectionState = "error";
      lastError = lastError || "连接中断，请核对 8 位配对码或中继状态";
    }
    if (pendingPairResolve) {
      pendingPairResolve({ ok: false, error: lastError || "配对连接已断开，请核对配对码重试" });
      pendingPairResolve = null;
    }
    syncBadgeState();
    void loadCredentials().then((c) => {
      if (c) scheduleReconnect();
    });
  };
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  void connectRelayIfNeeded();
});

chrome.runtime.onStartup.addListener(() => {
  hub.handleBrowserStartup();
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  void connectRelayIfNeeded();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    void hub.recycleIdleTabs();
    void connectRelayIfNeeded();
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId !== undefined) {
    hub.handleDetached(source.tabId);
  }
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined) return;
  hub.handleDebuggerEvent(source.tabId, method, (params as Record<string, unknown>) || {});
});

chrome.tabs.onCreated.addListener((tab) => {
  void hub.handleTabCreated(tab);
});

chrome.tabs.onAttached.addListener((_tabId, attachInfo) => {
  hub.handleTabAttached(attachInfo.newWindowId);
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  hub.handleTabActivated(tabId, windowId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  hub.handleTabUpdated(tabId, changeInfo);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  hub.handleTabRemoved(tabId);
});

if (chrome.tabGroups?.onUpdated) {
  chrome.tabGroups.onUpdated.addListener((group) => {
    hub.handleTabGroupUpdated(group);
  });
}

if (chrome.tabGroups?.onRemoved) {
  chrome.tabGroups.onRemoved.addListener((group) => {
    hub.handleTabGroupRemoved(group.id);
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const msg = message as Record<string, unknown>;
  (async () => {
    if (msg.type === "get_status") {
      const creds = await loadCredentials();
      const s = await loadSettings();
      const tabs = await hub.listManagedTabs();
      const status: PondRuntimeStatus = {
        connectionState,
        lastError,
        paired: Boolean(creds),
        browserId: creds?.browserId,
        browserName: creds?.browserName,
        relayPort: s.relayPort,
        tabs,
      };
      sendResponse(status);
      return;
    }

    if (msg.type === "pair_with_code") {
      const code = String(msg.code || "");
      const res = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
        pendingPairResolve = resolve;
        setTimeout(() => {
          if (pendingPairResolve === resolve) {
            pendingPairResolve = null;
            if (connectionState === "connecting") {
              connectionState = "error";
            }
            resolve({ ok: false, error: "配对请求超时，请先运行 pond pair" });
          }
        }, 12_000);
        void connectRelayIfNeeded(code);
      });
      sendResponse(res);
      return;
    }

    if (msg.type === "reconnect") {
      reconnectAttempt = 0;
      await connectRelayIfNeeded();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "unpair") {
      await saveCredentials(null);
      socket?.close();
      connectionState = "disconnected";
      syncBadgeState();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "adopt_active_tab") {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!active?.id) {
        sendResponse({ ok: false, error: "未找到当前标签页" });
        return;
      }
      const tabInfo = await hub.adoptTab(active.id, "adopted");
      sendResponse({ ok: true, tab: tabInfo });
      return;
    }

    if (msg.type === "release_tab") {
      await hub.detachAndMaybeClose(Number(msg.tabId), Boolean(msg.close));
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "focus_tab") {
      const tabId = Number(msg.tabId);
      const info = await chrome.tabs.update(tabId, { active: true });
      if (info?.windowId !== undefined) {
        await chrome.windows.update(info.windowId, { focused: true });
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "settings_updated") {
      settings = await loadSettings();
      hub.updateSettings(settings);
      void hub.syncAllGroupsAppearance();
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.close();
      }
      await connectRelayIfNeeded();
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, error: "Unknown message" });
  })().catch((err) => {
    sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
  });
  return true;
});

void connectRelayIfNeeded();
