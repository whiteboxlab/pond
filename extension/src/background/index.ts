import {
  type ConnectionState,
  type PondRuntimeStatus,
  type PondSettings,
} from "../shared/protocol";
import {
  appendActivityLog,
  loadCredentials,
  loadSettings,
  saveCredentials,
} from "../shared/storage";
import { dispatchAction } from "./actions";
import { DebuggerHub } from "./debugger";
import { RelayConnectionClient } from "./relay-client";

const EXT_VERSION =
  (typeof chrome !== "undefined" && chrome.runtime?.getManifest?.().version) || "0.2.2";
const KEEPALIVE_ALARM = "pond-keepalive";

let settings: PondSettings = {
  relayPort: 19816,
  theme: "auto",
  locale: "auto",
  groupColor: "green",
  autoCollapseGroup: true,
  idleMinutes: 10,
};
const hub = new DebuggerHub(settings);
let inFlightCount = 0;
let handoffCount = 0;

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

function syncBadgeState(state?: ConnectionState): void {
  const effective = state ?? relayClient.getState().connectionState;
  if (effective !== "connected") {
    updateBadge("off");
  } else if (handoffCount > 0) {
    updateBadge("wait");
  } else if (inFlightCount > 0) {
    updateBadge("run");
  } else {
    updateBadge("on");
  }
}

function ensureKeepaliveAlarm(): void {
  if (!chrome.alarms) return;
  chrome.alarms.get(KEEPALIVE_ALARM, (existing) => {
    if (!existing) {
      chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
    }
  });
}

const relayClient = new RelayConnectionClient(settings, {
  loadSettings,
  loadCredentials,
  saveCredentials,
  onSettingsLoaded: (next) => {
    settings = next;
    hub.updateSettings(next);
  },
  onStateChange: (nextState) => {
    syncBadgeState(nextState);
  },
  getBrowserLabel: browserLabel,
  extVersion: EXT_VERSION,
  onCommand: async (id, method, params) => {
    const isHandoff = method === "handoff";
    inFlightCount += 1;
    if (isHandoff) handoffCount += 1;
    syncBadgeState();

    const nowTime = new Date().toTimeString().slice(0, 8);
    const startedAt = Date.now();
    let hostLabel = "browser";
    try {
      const res = await dispatchAction(hub, method, params);
      const durationMs = Date.now() - startedAt;
      const maybeUrl =
        (res as { url?: string })?.url ||
        (typeof params?.url === "string" ? params.url : "");
      if (maybeUrl) {
        try {
          hostLabel = new URL(maybeUrl).host || hostLabel;
        } catch {
          // keep default
        }
      }
      relayClient.sendFrame({ type: "cmd_result", id, ok: true, result: res });
      void appendActivityLog({
        id,
        time: nowTime,
        action: method,
        host: hostLabel,
        ok: true,
        durationMs,
      });
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const reason = err instanceof Error ? err.message : String(err);
      relayClient.sendFrame({ type: "cmd_result", id, ok: false, error: reason });
      void appendActivityLog({
        id,
        time: nowTime,
        action: method,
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
  },
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  void relayClient.wakeAndConnect();
});

chrome.runtime.onStartup.addListener(() => {
  hub.handleBrowserStartup();
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  void relayClient.wakeAndConnect();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    void hub.recycleIdleTabs();
    void relayClient.wakeAndConnect();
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
      const { connectionState, lastError } = relayClient.getState();
      if (creds && connectionState !== "connected" && connectionState !== "connecting") {
        void relayClient.wakeAndConnect();
      }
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
      const res = await relayClient.pairWithCode(code);
      sendResponse(res);
      return;
    }

    if (msg.type === "reconnect") {
      await relayClient.forceReconnect();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "unpair") {
      await relayClient.unpair();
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
      await relayClient.forceReconnect();
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, error: "Unknown message" });
  })().catch((err) => {
    sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
  });
  return true;
});

ensureKeepaliveAlarm();
void relayClient.connectIfNeeded();
