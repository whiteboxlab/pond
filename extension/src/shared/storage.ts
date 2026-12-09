import type {
  ActivityLogItem,
  PairingCredentials,
  PondRuntimeStatus,
  PondSettings,
} from "./protocol";

export const DEFAULT_SETTINGS: PondSettings = {
  relayPort: 19816,
  theme: "auto",
  locale: "auto",
  groupColor: "green",
  autoCollapseGroup: true,
  idleMinutes: 10,
};

const KEYS = {
  SETTINGS: "pond_settings",
  CREDENTIALS: "pond_credentials",
  LOGS: "pond_activity_logs",
} as const;

export function hasChromeStorage(): boolean {
  return typeof chrome !== "undefined" && Boolean(chrome.storage?.local);
}

const PREVIEW_MOCK_STATUS: PondRuntimeStatus = {
  connectionState: "connected",
  paired: true,
  browserId: "br-8f3c21a9",
  browserName: "Google Chrome",
  relayPort: 19816,
  tabs: [
    {
      tabId: 104,
      session: "docs-research",
      title: "Vite — Next Generation Frontend Tooling",
      url: "https://vite.dev/guide/",
      adopted: false,
      handoffActive: false,
      lastUsedAt: Date.now() - 18_000,
    },
    {
      tabId: 118,
      session: "local-dev",
      title: "Local Dev Preview",
      url: "http://127.0.0.1:5173/dashboard",
      adopted: true,
      handoffActive: false,
      lastUsedAt: Date.now() - 94_000,
    },
  ],
};

let previewSettings: PondSettings = { ...DEFAULT_SETTINGS };
let previewCreds: PairingCredentials | null = {
  browserId: "br-8f3c21a9",
  browserName: "Google Chrome",
  sharedSecret: "preview-only-placeholder",
};
let previewLogs: ActivityLogItem[] = [
  {
    id: "log-a",
    time: "17:18:42",
    action: "navigate",
    host: "vite.dev",
    ok: true,
    durationMs: 410,
  },
  {
    id: "log-b",
    time: "17:16:05",
    action: "snapshot",
    host: "github.com",
    ok: true,
    durationMs: 18,
  },
  {
    id: "log-c",
    time: "17:04:19",
    action: "tabs_adopt",
    host: "127.0.0.1:5173",
    ok: true,
    durationMs: 34,
  },
];

export async function loadSettings(): Promise<PondSettings> {
  if (!hasChromeStorage()) {
    const out = { ...previewSettings };
    if (typeof window !== "undefined") {
      const q = new URLSearchParams(window.location.search);
      const t = q.get("theme");
      if (t === "light" || t === "dark" || t === "auto") out.theme = t;
      const l = q.get("lang");
      if (l === "zh" || l === "en" || l === "auto") out.locale = l;
    }
    return out;
  }
  const data = await chrome.storage.local.get(KEYS.SETTINGS);
  const stored = (data[KEYS.SETTINGS] ?? {}) as Partial<PondSettings>;
  return { ...DEFAULT_SETTINGS, ...stored };
}

export async function saveSettings(next: PondSettings): Promise<void> {
  if (!hasChromeStorage()) {
    previewSettings = { ...next };
    return;
  }
  await chrome.storage.local.set({ [KEYS.SETTINGS]: next });
}

export async function loadCredentials(): Promise<PairingCredentials | null> {
  if (!hasChromeStorage()) return previewCreds ? { ...previewCreds } : null;
  const data = await chrome.storage.local.get(KEYS.CREDENTIALS);
  const raw = data[KEYS.CREDENTIALS] as Partial<PairingCredentials> | undefined;
  if (
    !raw ||
    typeof raw.browserId !== "string" ||
    !raw.browserId.trim() ||
    typeof raw.sharedSecret !== "string" ||
    !raw.sharedSecret.trim()
  ) {
    return null;
  }
  return {
    browserId: raw.browserId,
    browserName: typeof raw.browserName === "string" && raw.browserName ? raw.browserName : "Google Chrome",
    sharedSecret: raw.sharedSecret,
  };
}

export async function saveCredentials(creds: PairingCredentials | null): Promise<void> {
  if (!hasChromeStorage()) {
    previewCreds = creds ? { ...creds } : null;
    return;
  }
  if (!creds) {
    await chrome.storage.local.remove(KEYS.CREDENTIALS);
  } else {
    await chrome.storage.local.set({ [KEYS.CREDENTIALS]: creds });
  }
}

let logCache: ActivityLogItem[] | null = null;
let logFlushTimer: ReturnType<typeof setTimeout> | undefined;
let logHydratePromise: Promise<ActivityLogItem[]> | null = null;

function scheduleLogFlush(): void {
  if (!hasChromeStorage() || logFlushTimer) return;
  logFlushTimer = setTimeout(() => {
    logFlushTimer = undefined;
    if (logCache) {
      void chrome.storage.local.set({ [KEYS.LOGS]: logCache }).catch(() => {});
    }
  }, 250);
}

export async function loadActivityLogs(): Promise<ActivityLogItem[]> {
  if (!hasChromeStorage()) return [...previewLogs];
  if (logCache !== null) return [...logCache];
  if (!logHydratePromise) {
    logHydratePromise = chrome.storage.local
      .get(KEYS.LOGS)
      .then((data) => {
        const list = (data[KEYS.LOGS] as ActivityLogItem[] | undefined) ?? [];
        if (logCache === null) {
          logCache = list;
        }
        return logCache;
      })
      .finally(() => {
        logHydratePromise = null;
      });
  }
  const hydrated = await logHydratePromise;
  return [...hydrated];
}

export async function appendActivityLog(entry: ActivityLogItem): Promise<void> {
  if (!hasChromeStorage()) {
    previewLogs = [entry, ...previewLogs].slice(0, 50);
    return;
  }
  if (logCache === null) {
    await loadActivityLogs();
  }
  logCache = [entry, ...(logCache ?? [])].slice(0, 50);
  scheduleLogFlush();
}

export async function clearActivityLogs(): Promise<void> {
  if (!hasChromeStorage()) {
    previewLogs = [];
    return;
  }
  logCache = [];
  if (logFlushTimer) {
    clearTimeout(logFlushTimer);
    logFlushTimer = undefined;
  }
  await chrome.storage.local.set({ [KEYS.LOGS]: [] });
}

export async function sendRuntimeMessage<T>(payload: Record<string, unknown>): Promise<T> {
  if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
    return (await chrome.runtime.sendMessage(payload)) as T;
  }
  if (payload.type === "get_status") {
    return {
      ...PREVIEW_MOCK_STATUS,
      connectionState: previewCreds ? "connected" : "disconnected",
      paired: Boolean(previewCreds),
      relayPort: previewSettings.relayPort,
    } as T;
  }
  if (payload.type === "unpair") {
    previewCreds = null;
    return { ok: true } as T;
  }
  if (payload.type === "pair_with_code") {
    previewCreds = {
      browserId: "br-8f3c21a9",
      browserName: "Google Chrome",
      sharedSecret: "preview-only-placeholder",
    };
    return { ok: true } as T;
  }
  if (payload.type === "release_tab") {
    const tid = Number(payload.tabId);
    PREVIEW_MOCK_STATUS.tabs = PREVIEW_MOCK_STATUS.tabs.filter((t) => t.tabId !== tid);
    return { ok: true } as T;
  }
  return { ok: true } as T;
}
