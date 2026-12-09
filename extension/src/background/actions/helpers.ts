import {
  DebuggerHub,
  isRestrictedWebStoreUrl,
  isUrlAllowed,
  type WaitUntilMode,
} from "../debugger";
import type { ResolvedTargetBox } from "../page-runtime";

export const KEY_MAP: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

export function parseKeyCombo(combo: string): {
  key: string;
  code: string;
  keyCode: number;
  modifiers: number;
  text?: string;
} {
  const tokens = combo
    .split("+")
    .map((s) => s.trim())
    .filter(Boolean);
  let modifiers = 0;
  let mainToken = "Enter";

  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (low === "alt" || low === "option") {
      modifiers |= 1;
    } else if (low === "control" || low === "ctrl") {
      modifiers |= 2;
    } else if (low === "meta" || low === "cmd" || low === "command") {
      modifiers |= 4;
    } else if (low === "shift") {
      modifiers |= 8;
    } else {
      mainToken = tok;
    }
  }

  const mapped = KEY_MAP[mainToken];
  if (mapped) {
    return {
      ...mapped,
      modifiers,
      text: modifiers & (1 | 2 | 4) ? undefined : mapped.text,
    };
  }
  if (/^F([1-9]|1[0-2])$/i.test(mainToken)) {
    const num = Number(mainToken.slice(1));
    return {
      key: `F${num}`,
      code: `F${num}`,
      keyCode: 111 + num,
      modifiers,
    };
  }
  const ch = mainToken.length === 1 ? mainToken : "Enter";
  const upper = ch.toUpperCase();
  const isLetter = /^[A-Z]$/.test(upper);
  const isDigit = /^[0-9]$/.test(ch);
  const code = isLetter ? `Key${upper}` : isDigit ? `Digit${ch}` : ch;
  return {
    key: ch,
    code,
    keyCode: upper.charCodeAt(0),
    modifiers,
    text: modifiers & (1 | 2 | 4) ? undefined : ch,
  };
}

export function parseWaitUntil(
  raw: unknown,
  fallback: WaitUntilMode = "domcontentloaded",
): WaitUntilMode {
  if (raw === "load" || raw === "domcontentloaded" || raw === "networkidle" || raw === "commit") {
    return raw;
  }
  return fallback;
}

export function assertNavigableUrl(url: string): void {
  if (!url || !isUrlAllowed(url)) {
    throw new Error(`Invalid or blocked URL: ${url}`);
  }
  if (isRestrictedWebStoreUrl(url)) {
    throw new Error(
      `Chrome forbids debugger access to extension store origin (${url}); use public search or a third-party directory instead.`,
    );
  }
}

export function isContextNavError(err: unknown): boolean {
  const m = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    m.includes("inspected target navigated") ||
    m.includes("execution context was destroyed") ||
    m.includes("cannot find context")
  );
}

export function armBlobCaptureInPage(): boolean {
  const w = window as unknown as {
    __pondCapture?: { anchors: Array<{ href: string; download: string }>; blobs: number };
    __pondBlobMap?: Map<string, Blob>;
    __pondHookInstalled?: boolean;
  };
  w.__pondCapture = { anchors: [], blobs: 0 };
  w.__pondBlobMap = w.__pondBlobMap || new Map<string, Blob>();
  if (!w.__pondHookInstalled) {
    w.__pondHookInstalled = true;
    const origCreate = URL.createObjectURL.bind(URL);
    URL.createObjectURL = function (obj: Blob | MediaSource): string {
      const url = origCreate(obj);
      if (obj instanceof Blob && w.__pondBlobMap) {
        w.__pondBlobMap.set(url, obj);
        if (w.__pondCapture) w.__pondCapture.blobs += 1;
      }
      return url;
    };
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement): void {
      if (w.__pondCapture && (this.download || (this.href && this.href.startsWith("blob:")))) {
        w.__pondCapture.anchors.push({ href: this.href, download: this.download });
        return;
      }
      origClick.apply(this);
    };
  }
  return true;
}

export async function readCapturedBlobInPage(timeoutMs: number): Promise<{
  ready: boolean;
  filename?: string;
  mimeType?: string;
  base64?: string;
}> {
  const w = window as unknown as {
    __pondCapture?: { anchors: Array<{ href: string; download: string }> };
    __pondBlobMap?: Map<string, Blob>;
  };
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const anchors = w.__pondCapture?.anchors;
    if (anchors && anchors.length > 0) {
      const latest = anchors[anchors.length - 1];
      const blob = w.__pondBlobMap?.get(latest.href);
      const buf = blob ? await blob.arrayBuffer() : await (await fetch(latest.href)).arrayBuffer();
      w.__pondBlobMap?.delete(latest.href);

      const bytes = new Uint8Array(buf);
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      return {
        ready: true,
        filename: latest.download || "pond_download.bin",
        mimeType: blob?.type || "application/octet-stream",
        base64: btoa(binary),
      };
    }
    if (Date.now() >= deadline) return { ready: false };
    await new Promise((r) => setTimeout(r, 100));
  }
}

export function showHandoffBannerInPage(
  titleText: string,
  message: string,
  buttonText: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    const existing = document.getElementById("pond-handoff-host");
    if (existing) existing.remove();

    const host = document.createElement("div");
    host.id = "pond-handoff-host";
    host.style.cssText =
      "position:fixed;top:16px;right:16px;z-index:2147483647;font-family:Inter,'PingFang SC','Microsoft YaHei',sans-serif;";
    const shadow = host.attachShadow({ mode: "open" });

    const card = document.createElement("div");
    card.style.cssText =
      "width:320px;background:#ffffff;color:#0f172a;border:1px solid #e4e7ec;border-radius:10px;padding:14px 16px;box-shadow:0 12px 30px -8px rgba(15,23,42,0.18);";

    const title = document.createElement("div");
    title.textContent = titleText;
    title.style.cssText = "font-size:14px;font-weight:600;margin-bottom:6px;color:#0f172a;";

    const desc = document.createElement("div");
    desc.textContent = message;
    desc.style.cssText = "font-size:13px;line-height:1.5;color:#475569;margin-bottom:12px;";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = buttonText;
    btn.style.cssText =
      "width:100%;height:34px;border:none;border-radius:7px;background:#0f172a;color:#ffffff;font-size:13px;font-weight:500;cursor:pointer;";
    btn.onclick = () => {
      host.remove();
      resolve(true);
    };

    card.append(title, desc, btn);
    shadow.appendChild(card);
    document.documentElement.appendChild(host);
  });
}

export async function resolveTabId(
  hub: DebuggerHub,
  params: Record<string, unknown>,
  createIfMissing = true,
): Promise<number> {
  await hub.ensureHydrated();
  const explicitTab = typeof params.tab_id === "number" ? params.tab_id : undefined;
  if (explicitTab !== undefined) {
    await hub.attach(explicitTab);
    return explicitTab;
  }
  const session = typeof params.session === "string" && params.session ? params.session : "default";
  const existing = hub.getTabIdForSession(session);
  if (existing !== undefined) {
    await hub.attach(existing);
    return existing;
  }
  if (!createIfMissing) {
    throw new Error(`No active tab for session '${session}'`);
  }
  return hub.ensureSessionTab(session);
}

export async function resolveTargetAcrossNav(
  hub: DebuggerHub,
  tabId: number,
  target: string,
  requireEnabled: boolean,
  shouldScroll: boolean,
  requireStability: boolean,
  checkOcclusion: boolean,
  timeoutMs: number,
  armMode: "click" | "hover" | "fill" | null = null,
): Promise<ResolvedTargetBox> {
  const deadline = Date.now() + timeoutMs;
  let lastBox: ResolvedTargetBox = { found: false };
  while (Date.now() < deadline) {
    const remaining = Math.max(200, deadline - Date.now());
    try {
      const box = await hub.evalRuntime(
        tabId,
        "resolveTarget",
        [target, requireEnabled, shouldScroll, requireStability, checkOcclusion, remaining, armMode],
        armMode === "fill",
        remaining + 5_000,
      );
      lastBox = box;
      return box;
    } catch {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  return lastBox;
}

export function isZhLocale(hub: DebuggerHub): boolean {
  const pref = hub.getSettings().locale;
  if (pref === "zh") return true;
  if (pref === "en") return false;
  const uiLang =
    (typeof chrome !== "undefined" && chrome.i18n?.getUILanguage?.()) ||
    (typeof navigator !== "undefined" ? navigator.language : "en") ||
    "en";
  return uiLang.toLowerCase().startsWith("zh");
}

export async function awaitPageReadiness(
  hub: DebuggerHub,
  tabId: number,
  opts: {
    skipNavWait?: boolean;
    waitUntil: WaitUntilMode;
    prevEpoch: number;
    prevUrl: string;
    isNewTab: boolean;
    timeoutMs: number;
    waitFor?: string;
    waitForCapMs?: number;
    waitSettleMs?: number;
    waitSettleCapMs?: number;
    waitForErrorPrefix?: string;
  },
): Promise<void> {
  if (!opts.skipNavWait) {
    await hub.waitForNavigation(
      tabId,
      opts.waitUntil,
      opts.prevEpoch,
      opts.prevUrl,
      opts.isNewTab,
      opts.timeoutMs,
    );
  }
  if (opts.waitFor) {
    const cap = Math.min(opts.timeoutMs, opts.waitForCapMs ?? 15_000);
    const waitRes = await hub.evalRuntime(
      tabId,
      "waitInPage",
      [{ target: opts.waitFor, state: "visible", timeoutMs: cap }],
      false,
      cap + 3_000,
    );
    if (!waitRes?.ok) {
      const prefix = opts.waitForErrorPrefix ? `${opts.waitForErrorPrefix}, but ` : "";
      throw new Error(waitRes?.reason || `${prefix}wait_for '${opts.waitFor}' timed out`);
    }
  }
  if (opts.waitSettleMs && opts.waitSettleMs > 0) {
    await hub.evalRuntime(tabId, "waitForDomSettle", [
      opts.waitSettleMs,
      Math.min(opts.timeoutMs, opts.waitSettleCapMs ?? 8_000),
      40,
    ]);
  }
}

export async function attachCompoundPayload(
  hub: DebuggerHub,
  tabId: number,
  returnMode: string,
  params: Record<string, unknown>,
  target: Record<string, unknown>,
): Promise<void> {
  const scope = typeof params.scope === "string" ? params.scope : "";
  if (returnMode === "snapshot") {
    const maxElements = typeof params.max_elements === "number" ? params.max_elements : 120;
    const viewportOnly = Boolean(params.viewport_only);
    target.snapshot = await hub.evalRuntime(tabId, "snapshot", [{ maxElements, viewportOnly, scope }]);
    return;
  }
  const maxChars = typeof params.max_chars === "number" ? params.max_chars : 8000;
  const format = returnMode === "markdown" || returnMode === "links" ? returnMode : "text";
  const read = await hub.evalRuntime(tabId, "readPage", [scope, maxChars, format]);
  if (read && read.ok === false) {
    throw new Error(read.error || `Failed to read page (scope='${scope}')`);
  }
  target.read = read;
}
