import {
  DebuggerHub,
  isRestrictedWebStoreUrl,
  isUrlAllowed,
  type WaitUntilMode,
} from "./debugger";
import type { ResolvedTargetBox } from "./page-runtime";

const KEY_MAP: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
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

function parseKeyCombo(combo: string): {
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

function parseWaitUntil(raw: unknown, fallback: WaitUntilMode = "domcontentloaded"): WaitUntilMode {
  if (raw === "load" || raw === "domcontentloaded" || raw === "networkidle" || raw === "commit") {
    return raw;
  }
  return fallback;
}

function assertNavigableUrl(url: string): void {
  if (!url || !isUrlAllowed(url)) {
    throw new Error(`Invalid or blocked URL: ${url}`);
  }
  if (isRestrictedWebStoreUrl(url)) {
    throw new Error(
      `Chrome forbids debugger access to extension store origin (${url}); use public search or a third-party directory instead.`,
    );
  }
}

function armBlobCaptureInPage(): boolean {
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

async function readCapturedBlobInPage(timeoutMs: number): Promise<{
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

function showHandoffBannerInPage(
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

async function resolveTabId(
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

async function resolveTargetAcrossNav(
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

function isZhLocale(hub: DebuggerHub): boolean {
  const pref = hub.getSettings().locale;
  if (pref === "zh") return true;
  if (pref === "en") return false;
  const uiLang =
    (typeof chrome !== "undefined" && chrome.i18n?.getUILanguage?.()) ||
    (typeof navigator !== "undefined" ? navigator.language : "en") ||
    "en";
  return uiLang.toLowerCase().startsWith("zh");
}

async function attachCompoundPayload(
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
  const format =
    returnMode === "markdown" || returnMode === "links" ? returnMode : "text";
  const read = await hub.evalRuntime(tabId, "readPage", [scope, maxChars, format]);
  if (read && read.ok === false) {
    throw new Error(read.error || `Failed to read page (scope='${scope}')`);
  }
  target.read = read;
}

export async function dispatchAction(
  hub: DebuggerHub,
  method: string,
  params: Record<string, unknown>,
  batchDepth = 0,
): Promise<unknown> {
  await hub.ensureHydrated();
  switch (method) {
    case "tabs_list": {
      const session = typeof params.session === "string" ? params.session : undefined;
      const [telemetry, tabs] = await Promise.all([
        hub.getTabGroupTelemetry(),
        hub.listManagedTabs(session),
      ]);
      return {
        tabs,
        pondGroupCount: telemetry.pondGroupCount,
        groups: telemetry.groups,
        windows: telemetry.windows,
      };
    }
    case "tabs_open": {
      const session =
        typeof params.session === "string" && params.session ? params.session : "default";
      const url = typeof params.url === "string" && params.url.trim() ? params.url.trim() : "about:blank";
      assertNavigableUrl(url);
      const wantNewTab = params.new_tab !== false;
      const waitRaw = params.wait_until;
      const skipWait = waitRaw === "none" || url === "about:blank";
      const waitUntil = parseWaitUntil(waitRaw, "domcontentloaded");
      const waitFor = typeof params.wait_for === "string" ? params.wait_for.trim() : "";
      const waitSettleMs = typeof params.wait_settle_ms === "number" ? params.wait_settle_ms : 0;
      const returnMode = typeof params.return === "string" ? params.return.trim().toLowerCase() : "";
      const timeoutMs = typeof params.timeout_ms === "number" ? params.timeout_ms : 30_000;

      const existingId = hub.getTabIdForSession(session);
      let tabId: number;
      let isNewTab = false;
      let prevEpoch = 0;
      let prevUrl = "";

      if (existingId !== undefined && !wantNewTab) {
        tabId = await resolveTabId(hub, { tab_id: existingId, session }, false);
        const before = await chrome.tabs.get(tabId).catch(() => null);
        prevUrl = before?.url || "";
        prevEpoch = hub.getNavEpoch(tabId);
        hub.invalidateTabFrameState(tabId);
        await hub.sendCdp(tabId, "Page.navigate", { url }, Math.min(timeoutMs, 25_000));
      } else {
        isNewTab = true;
        tabId = await hub.openNewTab(session, url);
      }

      if (!skipWait) {
        await hub.waitForNavigation(tabId, waitUntil, prevEpoch, prevUrl, isNewTab, timeoutMs);
      }
      if (waitFor) {
        const waitRes = await hub.evalRuntime(
          tabId,
          "waitInPage",
          [{ target: waitFor, state: "visible", timeoutMs: Math.min(timeoutMs, 15_000) }],
          false,
          Math.min(timeoutMs, 15_000) + 3_000,
        );
        if (!waitRes?.ok) {
          throw new Error(waitRes?.reason || `Opened ${url}, but wait_for '${waitFor}' timed out`);
        }
      }
      if (waitSettleMs > 0) {
        await hub.evalRuntime(tabId, "waitForDomSettle", [waitSettleMs, Math.min(timeoutMs, 8_000), 40]);
      }

      const info = await chrome.tabs.get(tabId).catch(() => null);
      const base: Record<string, unknown> = {
        tabId,
        session,
        url: info?.url || info?.pendingUrl || url,
        title: info?.title || "",
      };
      if (returnMode && returnMode !== "none") {
        await attachCompoundPayload(hub, tabId, returnMode, params, base);
      }
      return base;
    }
    case "tabs_close": {
      const tabId = Number(params.tab_id);
      await hub.detachAndMaybeClose(tabId, false);
      return { closed: tabId };
    }
    case "tabs_adopt": {
      const tabId = Number(params.tab_id);
      const session =
        typeof params.session === "string" && params.session ? params.session : "default";
      return await hub.adoptTab(tabId, session);
    }
    case "tabs_group_close": {
      const session =
        typeof params.session === "string" && params.session ? params.session : "default";
      const count = await hub.closeSessionGroup(session);
      await hub.recountGroupsNow();
      return { closedCount: count };
    }
    case "navigate": {
      const url = String(params.url || "").trim();
      assertNavigableUrl(url);
      const waitUntil = parseWaitUntil(params.wait_until, "domcontentloaded");
      const waitFor = typeof params.wait_for === "string" ? params.wait_for.trim() : "";
      const waitSettleMs = typeof params.wait_settle_ms === "number" ? params.wait_settle_ms : 0;
      const returnMode = typeof params.return === "string" ? params.return.trim().toLowerCase() : "";
      const timeoutMs = typeof params.timeout_ms === "number" ? params.timeout_ms : 30_000;
      const explicitTab = typeof params.tab_id === "number" ? params.tab_id : undefined;
      const session =
        typeof params.session === "string" && params.session ? params.session : "default";
      const existingTab = explicitTab ?? hub.getTabIdForSession(session);
      const isNewTab = existingTab === undefined;

      const tabId = isNewTab
        ? await hub.ensureSessionTab(session, url)
        : await resolveTabId(hub, params, false);

      let prevEpoch = 0;
      let prevUrl = "";
      if (!isNewTab) {
        const before = await chrome.tabs.get(tabId).catch(() => null);
        prevUrl = before?.url || "";
        prevEpoch = hub.getNavEpoch(tabId);
        hub.invalidateTabFrameState(tabId);
        await hub.sendCdp(tabId, "Page.navigate", { url }, Math.min(timeoutMs, 25_000));
      } else {
        hub.invalidateTabFrameState(tabId);
      }

      await hub.waitForNavigation(tabId, waitUntil, prevEpoch, prevUrl, isNewTab, timeoutMs);

      if (waitFor) {
        const waitRes = await hub.evalRuntime(
          tabId,
          "waitInPage",
          [{ target: waitFor, state: "visible", timeoutMs: Math.min(timeoutMs, 15_000) }],
          false,
          Math.min(timeoutMs, 15_000) + 3_000,
        );
        if (!waitRes?.ok) {
          throw new Error(waitRes?.reason || `Navigated to ${url}, but wait_for '${waitFor}' timed out`);
        }
      }
      if (waitSettleMs > 0) {
        await hub.evalRuntime(tabId, "waitForDomSettle", [waitSettleMs, Math.min(timeoutMs, 8_000), 40]);
      }

      const info = await chrome.tabs.get(tabId);
      const base: Record<string, unknown> = {
        tabId,
        url: info.url || url,
        title: info.title || "",
      };
      if (returnMode && returnMode !== "none") {
        await attachCompoundPayload(hub, tabId, returnMode, params, base);
      }
      return base;
    }
    case "back":
    case "forward": {
      const tabId = await resolveTabId(hub, params, false);
      const hist = await hub.sendCdp<{
        currentIndex: number;
        entries: Array<{ id: number; url: string }>;
      }>(tabId, "Page.getNavigationHistory");
      const targetIdx = method === "back" ? hist.currentIndex - 1 : hist.currentIndex + 1;
      const entry = hist.entries?.[targetIdx];
      if (!entry) {
        throw new Error(`No ${method} history entry available`);
      }
      const before = await chrome.tabs.get(tabId).catch(() => null);
      const prevEpoch = hub.getNavEpoch(tabId);
      hub.invalidateTabFrameState(tabId);
      await hub.sendCdp(tabId, "Page.navigateToHistoryEntry", { entryId: entry.id });
      await hub.waitForNavigation(
        tabId,
        "domcontentloaded",
        prevEpoch,
        before?.url || "",
        false,
        20_000,
      );
      const info = await chrome.tabs.get(tabId);
      return { tabId, url: info.url || entry.url, title: info.title || "" };
    }
    case "reload": {
      const tabId = await resolveTabId(hub, params, false);
      const before = await chrome.tabs.get(tabId).catch(() => null);
      const prevEpoch = hub.getNavEpoch(tabId);
      hub.invalidateTabFrameState(tabId);
      await hub.sendCdp(tabId, "Page.reload", { ignoreCache: Boolean(params.force) });
      await hub.waitForNavigation(
        tabId,
        "domcontentloaded",
        prevEpoch,
        before?.url || "",
        false,
        20_000,
      );
      const info = await chrome.tabs.get(tabId);
      return { tabId, url: info.url || "", title: info.title || "" };
    }
    case "dialog": {
      const tabId = await resolveTabId(hub, params, false);
      if (typeof params.accept === "boolean") {
        hub.setNextDialogPolicy(tabId, {
          accept: params.accept,
          promptText: typeof params.prompt_text === "string" ? params.prompt_text : undefined,
        });
      }
      return {
        tabId,
        configured: typeof params.accept === "boolean",
        lastDialog: hub.getLastDialog(tabId),
      };
    }
    case "snapshot": {
      const tabId = await resolveTabId(hub, params, true);
      const maxElements = typeof params.max_elements === "number" ? params.max_elements : 120;
      const viewportOnly = Boolean(params.viewport_only);
      const scope = typeof params.scope === "string" ? params.scope : "";
      return await hub.evalRuntime(tabId, "snapshot", [{ maxElements, viewportOnly, scope }]);
    }
    case "read": {
      const tabId = await resolveTabId(hub, params, false);
      const scope = typeof params.scope === "string" ? params.scope : "";
      const maxChars = typeof params.max_chars === "number" ? params.max_chars : 8000;
      const format = typeof params.format === "string" ? params.format : "text";
      const res = await hub.evalRuntime(tabId, "readPage", [scope, maxChars, format]);
      if (res && res.ok === false) {
        throw new Error(res.error || `Failed to read page (scope='${scope}')`);
      }
      return res;
    }
    case "click": {
      const tabId = await resolveTabId(hub, params, false);
      const target = String(params.target || "");
      const timeoutMs = typeof params.timeout_ms === "number" ? params.timeout_ms : 10_000;
      const force = Boolean(params.force);
      const compState = hub.getCompositorState(tabId);

      // Fuse click-probe arming right inside resolveTarget to eliminate an extra CDP roundtrip!
      const box = await resolveTargetAcrossNav(
        hub,
        tabId,
        target,
        !force,
        true,
        true,
        !force,
        timeoutMs,
        compState === "suspended" ? null : "click",
      );
      if (
        !box.found ||
        box.x === undefined ||
        box.y === undefined ||
        box.handleId === undefined ||
        (box.disabled && !force)
      ) {
        throw new Error(box.reason || `Cannot click target: ${target}`);
      }

      hub.clearOpenedChildren(tabId);
      const clickStartedAt = Date.now();
      const likelyPopup = Boolean(box.blankHref || box.tag === "a");

      // Only pre-snapshot window tabs when clicking an anchor / target=_blank link.
      let tabInfoBefore: chrome.tabs.Tab | null = null;
      let prevActiveTabId: number | undefined;
      let beforeTabIds: Set<number> | null = null;
      if (likelyPopup) {
        tabInfoBefore = await chrome.tabs.get(tabId).catch(() => null);
        if (tabInfoBefore?.windowId !== undefined) {
          const windowTabsBefore = await chrome.tabs
            .query({ windowId: tabInfoBefore.windowId })
            .catch(() => []);
          prevActiveTabId = windowTabsBefore.find((t) => t.active)?.id;
          beforeTabIds = new Set(
            windowTabsBefore.map((t) => t.id).filter((id): id is number => id !== undefined),
          );
        }
      }

      let defaultPrevented = false;
      let fallbackBlankHref: string | null = null;
      let interceptedBlankHref: string | null = null;

      if (compState === "suspended") {
        // Compositor is known suspended (collapsed background tab) -> instant direct DOM click!
        try {
          const fb = await hub.evalRuntime(tabId, "fallbackClick", [box.handleId], true);
          defaultPrevented = Boolean(fb?.defaultPrevented);
          fallbackBlankHref = fb?.blankHref || null;
          if (fallbackBlankHref) interceptedBlankHref = fallbackBlankHref;
        } catch (err) {
          const m = (err instanceof Error ? err.message : String(err)).toLowerCase();
          if (
            !m.includes("inspected target navigated") &&
            !m.includes("execution context was destroyed") &&
            !m.includes("cannot find context")
          ) {
            throw err;
          }
        }
      } else {
        await Promise.all([
          hub.sendCdp(tabId, "Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: box.x,
            y: box.y,
            buttons: 0,
            pointerType: "mouse",
          }),
          hub.sendCdp(tabId, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: box.x,
            y: box.y,
            button: "left",
            buttons: 1,
            clickCount: 1,
            pointerType: "mouse",
          }),
          hub.sendCdp(tabId, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: box.x,
            y: box.y,
            button: "left",
            buttons: 0,
            clickCount: 1,
            pointerType: "mouse",
          }),
        ]);

        let delivered = true;
        try {
          const probe = await hub.evalRuntime(tabId, "readClickProbe", []);
          delivered = Boolean(probe?.delivered);
          defaultPrevented = Boolean(probe?.defaultPrevented);
          if (probe?.interceptedBlankHref) {
            interceptedBlankHref = probe.interceptedBlankHref;
          }
        } catch {
          // Context destroyed by immediate navigation proves the click succeeded!
          delivered = true;
        }

        if (delivered) {
          hub.markCompositorActive(tabId);
        } else {
          hub.markCompositorSuspended(tabId);
          try {
            const fb = await hub.evalRuntime(tabId, "fallbackClick", [box.handleId], true);
            defaultPrevented = Boolean(fb?.defaultPrevented);
            fallbackBlankHref = fb?.blankHref || null;
            if (fallbackBlankHref) interceptedBlankHref = fallbackBlankHref;
          } catch (err) {
            const m = (err instanceof Error ? err.message : String(err)).toLowerCase();
            if (
              !m.includes("inspected target navigated") &&
              !m.includes("execution context was destroyed") &&
              !m.includes("cannot find context")
            ) {
              throw err;
            }
          }
        }
      }

      let openedTabs = await hub.drainOpenedChildren(tabId);
      if (likelyPopup && openedTabs.length === 0 && !defaultPrevented && !interceptedBlankHref) {
        await hub.waitForChildTab(tabId, box.blankHref ? 130 : 25);
        if (tabInfoBefore?.windowId !== undefined && beforeTabIds) {
          const afterTabs = await chrome.tabs
            .query({ windowId: tabInfoBefore.windowId })
            .catch(() => []);
          const parentSession = hub.getSessionForTab(tabId);
          for (const t of afterTabs) {
            if (
              t.id !== undefined &&
              !beforeTabIds.has(t.id) &&
              (t.openerTabId === tabId || t.openerTabId === undefined)
            ) {
              hub.registerOpenedChild(tabId, t.id, t.windowId, parentSession);
            }
          }
        }
        openedTabs = await hub.drainOpenedChildren(tabId);
      }

      const effectiveBlankHref = !defaultPrevented
        ? interceptedBlankHref || fallbackBlankHref || box.blankHref || null
        : null;
      if (openedTabs.length === 0 && effectiveBlankHref && isUrlAllowed(effectiveBlankHref)) {
        await hub.createChildTabSilently(
          tabId,
          effectiveBlankHref,
          hub.getSessionForTab(tabId),
          tabInfoBefore?.windowId,
        );
        openedTabs = await hub.drainOpenedChildren(tabId);
      }

      if (
        openedTabs.length > 0 &&
        prevActiveTabId !== undefined &&
        prevActiveTabId !== tabId &&
        tabInfoBefore?.windowId !== undefined
      ) {
        // Only touch active tab if a native popup actually stole it (avoid redundant tabs.update!)
        const [nowActive] = await chrome.tabs
          .query({ active: true, windowId: tabInfoBefore.windowId })
          .catch(() => []);
        if (nowActive?.id !== prevActiveTabId) {
          await chrome.tabs.update(prevActiveTabId, { active: true }).catch(() => {});
          await hub.collapseWindowGroupsUnlessActive(tabInfoBefore.windowId);
        }
      }

      const lastDialog = hub.getLastDialog(tabId);
      return {
        clicked: target,
        x: Math.round(box.x),
        y: Math.round(box.y),
        ...(openedTabs.length > 0 ? { openedTabs } : {}),
        ...(lastDialog && lastDialog.timestamp >= clickStartedAt ? { dialog: lastDialog } : {}),
      };
    }
    case "fill": {
      const tabId = await resolveTabId(hub, params, false);
      const target = String(params.target || "");
      const value = String(params.value ?? "");
      const timeoutMs = typeof params.timeout_ms === "number" ? params.timeout_ms : 10_000;

      // Fuse resolveTarget + focus + selectAll into ONE CDP roundtrip!
      const box = await resolveTargetAcrossNav(
        hub,
        tabId,
        target,
        false,
        true,
        true,
        false,
        timeoutMs,
        "fill",
      );
      if (!box.found || box.handleId === undefined) {
        throw new Error(box.reason || `Cannot fill target: ${target}`);
      }

      const prep = box.fillPrep ?? (await hub.evalRuntime(tabId, "prepareFill", [box.handleId], true));
      if (!prep?.ok) {
        throw new Error(prep?.reason || `Cannot focus target for fill: ${target}`);
      }

      const keyOps: Promise<unknown>[] = [];
      if (!prep.selectedAll) {
        const selectAllMod =
          typeof navigator !== "undefined" && /mac/i.test(navigator.platform || navigator.userAgent)
            ? 4
            : 2;
        keyOps.push(
          hub.sendCdp(tabId, "Input.dispatchKeyEvent", {
            type: "rawKeyDown",
            modifiers: selectAllMod,
            windowsVirtualKeyCode: 65,
            key: "a",
            code: "KeyA",
          }),
          hub.sendCdp(tabId, "Input.dispatchKeyEvent", {
            type: "keyUp",
            modifiers: selectAllMod,
            windowsVirtualKeyCode: 65,
            key: "a",
            code: "KeyA",
          }),
        );
      }

      if (prep.hasContent || !prep.selectedAll) {
        keyOps.push(
          hub.sendCdp(tabId, "Input.dispatchKeyEvent", {
            type: "rawKeyDown",
            windowsVirtualKeyCode: 8,
            key: "Backspace",
            code: "Backspace",
          }),
          hub.sendCdp(tabId, "Input.dispatchKeyEvent", {
            type: "keyUp",
            windowsVirtualKeyCode: 8,
            key: "Backspace",
            code: "Backspace",
          }),
        );
      }

      if (value.length > 0) {
        keyOps.push(hub.sendCdp(tabId, "Input.insertText", { text: value }));
      }
      if (keyOps.length > 0) {
        await Promise.all(keyOps);
      }

      // Verify exact value landed; auto-fallback to native prototype setter + InputEvent if needed.
      const verify = await hub.evalRuntime(tabId, "verifyOrFallbackFill", [box.handleId, value]);
      return {
        filled: target,
        length: verify?.length ?? value.length,
        ...(verify?.fallbackUsed ? { fallbackUsed: true } : {}),
      };
    }
    case "select": {
      const tabId = await resolveTabId(hub, params, false);
      const target = String(params.target || "");
      const value = String(params.value ?? "");
      const res = await hub.evalRuntime(tabId, "selectOption", [target, value]);
      if (!res?.ok) {
        throw new Error(res?.reason || `Cannot select '${value}' on ${target}`);
      }
      return { selected: target, value: res.value, label: res.label };
    }
    case "upload": {
      const tabId = await resolveTabId(hub, params, false);
      const target = String(params.target || 'input[type="file"]');
      const files = Array.isArray(params.files)
        ? params.files.map((f) => String(f))
        : typeof params.value === "string" && params.value
          ? [params.value]
          : [];
      if (files.length === 0) {
        throw new Error("upload requires at least one local file path in 'files'");
      }
      await Promise.all([
        hub.sendCdp(tabId, "DOM.enable"),
        hub.sendCdp(tabId, "DOM.getDocument", { depth: 0 }),
      ]);
      const remote = await hub.evalRuntimeRemoteObject(tabId, "locateElement", [target]);
      if (!remote?.objectId) {
        throw new Error(`File input not found: ${target}`);
      }
      const { nodeId } = await hub.sendCdp<{ nodeId: number }>(tabId, "DOM.requestNode", {
        objectId: remote.objectId,
      });
      await hub.sendCdp(tabId, "DOM.setFileInputFiles", { nodeId, files });
      return { uploaded: target, count: files.length };
    }
    case "press": {
      const tabId = await resolveTabId(hub, params, false);
      const keyName = String(params.key || "Enter");
      const combo = parseKeyCombo(keyName);
      const downType = combo.text ? "keyDown" : "rawKeyDown";
      await Promise.all([
        hub.sendCdp(tabId, "Input.dispatchKeyEvent", {
          type: downType,
          modifiers: combo.modifiers,
          key: combo.key,
          code: combo.code,
          windowsVirtualKeyCode: combo.keyCode,
          nativeVirtualKeyCode: combo.keyCode,
          ...(combo.text ? { text: combo.text, unmodifiedText: combo.text } : {}),
        }),
        hub.sendCdp(tabId, "Input.dispatchKeyEvent", {
          type: "keyUp",
          modifiers: combo.modifiers,
          key: combo.key,
          code: combo.code,
          windowsVirtualKeyCode: combo.keyCode,
          nativeVirtualKeyCode: combo.keyCode,
        }),
      ]);
      return { pressed: keyName };
    }
    case "hover": {
      const tabId = await resolveTabId(hub, params, false);
      const target = String(params.target || "");
      const timeoutMs = typeof params.timeout_ms === "number" ? params.timeout_ms : 5_000;
      const compState = hub.getCompositorState(tabId);
      const box = await resolveTargetAcrossNav(
        hub,
        tabId,
        target,
        false,
        true,
        true,
        false,
        timeoutMs,
        compState === "suspended" ? null : "hover",
      );
      if (!box.found || box.x === undefined || box.y === undefined || box.handleId === undefined) {
        throw new Error(box.reason || `Cannot hover target: ${target}`);
      }

      if (compState === "suspended") {
        await hub.evalRuntime(tabId, "fallbackHover", [box.handleId]);
      } else {
        await hub.sendCdp(tabId, "Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: box.x,
          y: box.y,
          buttons: 0,
          pointerType: "mouse",
        });
        const probe = await hub.evalRuntime(tabId, "readHoverProbe", []).catch(() => ({ delivered: false }));
        if (probe?.delivered) {
          hub.markCompositorActive(tabId);
        } else {
          hub.markCompositorSuspended(tabId);
          await hub.evalRuntime(tabId, "fallbackHover", [box.handleId]);
        }
      }
      return { hovered: target };
    }
    case "scroll": {
      const tabId = await resolveTabId(hub, params, false);
      const target = typeof params.target === "string" && params.target.trim() ? params.target.trim() : undefined;
      let direction = typeof params.direction === "string" ? params.direction.trim().toLowerCase() : "";
      let delta: number | undefined;
      if (typeof params.value === "number" && !Number.isNaN(params.value)) {
        delta = params.value;
      } else if (typeof params.value === "string" && params.value.trim()) {
        const v = params.value.trim().toLowerCase();
        if (v === "top" || v === "bottom" || v === "up" || v === "down") {
          direction = v;
        } else {
          const parsed = Number(v);
          if (!Number.isNaN(parsed)) delta = parsed;
        }
      }
      return await hub.evalRuntime(tabId, "scrollPage", [
        {
          ...(target ? { target } : {}),
          ...(direction ? { direction } : {}),
          ...(delta !== undefined ? { delta } : {}),
        },
      ]);
    }
    case "wait": {
      const tabId = await resolveTabId(hub, params, false);
      const target = typeof params.target === "string" ? params.target.trim() : "";
      const text = typeof params.text === "string" ? params.text.trim() : "";
      const url = typeof params.url === "string" ? params.url.trim() : "";
      const condition = typeof params.condition === "string" ? params.condition.trim() : "";
      const state = typeof params.state === "string" ? params.state.trim().toLowerCase() : "visible";
      const timeoutMs =
        typeof params.timeout_ms === "number"
          ? params.timeout_ms
          : typeof params.value === "string" && !Number.isNaN(Number(params.value))
            ? Number(params.value)
            : 15_000;

      if (state === "networkidle") {
        await hub.waitForNetworkIdle(tabId, timeoutMs);
        return { ready: true, state: "networkidle" };
      }

      if (state === "settled" || typeof params.wait_settle_ms === "number") {
        const quietMs = typeof params.wait_settle_ms === "number" ? params.wait_settle_ms : 300;
        const settle = await hub.evalRuntime(
          tabId,
          "waitForDomSettle",
          [quietMs, timeoutMs, 0],
          false,
          timeoutMs + 3_000,
        );
        return { ready: true, state: "settled", ...settle };
      }

      if (condition) {
        const world = params.world === "main" ? "MAIN" : "ISOLATED";
        const deadline = Date.now() + Math.max(0, timeoutMs);
        while (true) {
          try {
            const ok = await hub.evalExpr<unknown>(tabId, `Boolean(${condition})`, world, true, false, 5_000);
            if (ok) return { ready: true, condition };
          } catch {
            // retry until deadline
          }
          if (Date.now() >= deadline) {
            throw new Error(`Timed out after ${timeoutMs}ms waiting for condition: ${condition}`);
          }
          await new Promise((r) => setTimeout(r, 100));
        }
      }

      const safeState: "visible" | "attached" | "hidden" | "detached" =
        state === "attached" || state === "hidden" || state === "detached" ? state : "visible";

      const deadline = Date.now() + Math.max(0, timeoutMs);
      while (true) {
        const remaining = Math.max(100, deadline - Date.now());
        try {
          const res = await hub.evalRuntime(
            tabId,
            "waitInPage",
            [{ target, text, url, state: safeState, timeoutMs: remaining }],
            false,
            remaining + 5_000,
          );
          if (res?.ok) {
            return {
              visible: safeState === "visible",
              ready: true,
              target: target || res.matched || "",
            };
          }
          throw new Error(res?.reason || `Timed out after ${timeoutMs}ms waiting for ${target || text || url}`);
        } catch (err) {
          const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
          if (
            Date.now() < deadline &&
            (msg.includes("cannot find context") ||
              msg.includes("execution context was destroyed") ||
              msg.includes("inspected target navigated"))
          ) {
            await new Promise((r) => setTimeout(r, 120));
            continue;
          }
          throw err;
        }
      }
    }
    case "eval": {
      const tabId = await resolveTabId(hub, params, false);
      const expr = String(params.value || "");
      const world = params.world === "main" ? "MAIN" : "ISOLATED";
      const timeoutMs = typeof params.timeout_ms === "number" ? params.timeout_ms : 30_000;
      const value = await hub.evalExpr(tabId, expr, world, true, false, timeoutMs);
      return { value: value ?? null };
    }
    case "batch": {
      if (batchDepth > 0) {
        throw new Error("Nested batch actions are not allowed");
      }
      const steps = Array.isArray(params.steps) ? (params.steps as Record<string, unknown>[]) : [];
      if (steps.length === 0) {
        throw new Error("batch requires a non-empty 'steps' array");
      }
      if (steps.length > 50) {
        throw new Error("batch supports at most 50 steps per call");
      }
      const tabId = await resolveTabId(hub, params, false);
      const session = typeof params.session === "string" ? params.session : undefined;
      const results: Array<{ step: number; action: string; result: unknown }> = [];

      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i] || {};
        const stepAction = String(step.action || "");
        if (!stepAction || stepAction === "batch" || stepAction === "handoff") {
          throw new Error(`Batch step ${i}: unsupported action '${stepAction}'`);
        }
        const merged: Record<string, unknown> = {
          ...step,
          tab_id: typeof step.tab_id === "number" ? step.tab_id : tabId,
          ...(session && !step.session ? { session } : {}),
        };
        try {
          const stepRes = await dispatchAction(hub, stepAction, merged, batchDepth + 1);
          results.push({ step: i, action: stepAction, result: stepRes });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`Batch step ${i} (${stepAction}) failed: ${msg}`);
        }
      }
      return { completed: results.length, total: steps.length, results };
    }
    case "fetch_many": {
      const urls = Array.isArray(params.urls)
        ? params.urls.map((u) => String(u || "").trim()).filter(Boolean)
        : [];
      if (urls.length === 0) {
        throw new Error("fetch_many requires a non-empty 'urls' array");
      }
      if (urls.length > 16) {
        throw new Error("fetch_many supports at most 16 URLs per call");
      }
      const concurrency = Math.max(
        1,
        Math.min(typeof params.concurrency === "number" ? Math.floor(params.concurrency) : 4, 6, urls.length),
      );
      const waitUntil = parseWaitUntil(params.wait_until, "domcontentloaded");
      const waitFor = typeof params.wait_for === "string" ? params.wait_for.trim() : "";
      const waitSettleMs = typeof params.wait_settle_ms === "number" ? params.wait_settle_ms : 0;
      const format = typeof params.format === "string" ? params.format.trim().toLowerCase() : "markdown";
      const scope = typeof params.scope === "string" ? params.scope : "";
      const maxChars = typeof params.max_chars === "number" ? params.max_chars : 4000;
      const maxElements = typeof params.max_elements === "number" ? params.max_elements : 80;
      const perPageTimeoutMs = typeof params.timeout_ms === "number" ? params.timeout_ms : 20_000;
      const poolSession = `fetch-pool-${Date.now()}`;

      interface FetchManyItem {
        index: number;
        url: string;
        finalUrl?: string;
        title?: string;
        ok: boolean;
        durationMs: number;
        text?: string;
        length?: number;
        truncated?: boolean;
        links?: Array<{ text: string; href: string }>;
        lines?: string[];
        error?: string;
      }

      const results: FetchManyItem[] = new Array(urls.length);
      let cursor = 0;

      const runWorker = async () => {
        let workerTabId: number | null = null;
        try {
          while (true) {
            const idx = cursor++;
            if (idx >= urls.length) break;
            const targetUrl = urls[idx];
            const t0 = Date.now();
            try {
              assertNavigableUrl(targetUrl);
              let isNew = false;
              let prevEpoch = 0;
              let prevUrl = "";
              if (workerTabId === null) {
                isNew = true;
                workerTabId = await hub.openNewTab(poolSession, targetUrl);
              } else {
                const before = await chrome.tabs.get(workerTabId).catch(() => null);
                prevUrl = before?.url || "";
                prevEpoch = hub.getNavEpoch(workerTabId);
                hub.invalidateTabFrameState(workerTabId);
                await hub.sendCdp(workerTabId, "Page.navigate", { url: targetUrl }, Math.min(perPageTimeoutMs, 18_000));
              }

              await hub.waitForNavigation(workerTabId, waitUntil, prevEpoch, prevUrl, isNew, perPageTimeoutMs);
              if (waitFor) {
                const w = await hub.evalRuntime(
                  workerTabId,
                  "waitInPage",
                  [{ target: waitFor, state: "visible", timeoutMs: Math.min(perPageTimeoutMs, 10_000) }],
                  false,
                  Math.min(perPageTimeoutMs, 10_000) + 2_000,
                );
                if (!w?.ok) throw new Error(w?.reason || `wait_for '${waitFor}' timed out`);
              }
              if (waitSettleMs > 0) {
                await hub.evalRuntime(workerTabId, "waitForDomSettle", [waitSettleMs, Math.min(perPageTimeoutMs, 6_000), 40]);
              }

              const info = await chrome.tabs.get(workerTabId).catch(() => null);
              if (format === "snapshot") {
                const snap = await hub.evalRuntime(workerTabId, "snapshot", [{ maxElements, viewportOnly: false, scope }]);
                results[idx] = {
                  index: idx,
                  url: targetUrl,
                  finalUrl: snap.url || info?.url || targetUrl,
                  title: snap.title || info?.title || "",
                  ok: true,
                  durationMs: Date.now() - t0,
                  lines: snap.lines,
                  truncated: snap.truncated,
                };
              } else {
                const readFmt = format === "text" || format === "links" ? format : "markdown";
                const read = await hub.evalRuntime(workerTabId, "readPage", [scope, maxChars, readFmt]);
                if (read.ok === false) throw new Error(read.error || "Read failed");
                results[idx] = {
                  index: idx,
                  url: targetUrl,
                  finalUrl: read.url || info?.url || targetUrl,
                  title: read.title || info?.title || "",
                  ok: true,
                  durationMs: Date.now() - t0,
                  text: read.text,
                  length: read.length,
                  truncated: read.truncated,
                  ...(read.links ? { links: read.links } : {}),
                };
              }
            } catch (err) {
              results[idx] = {
                index: idx,
                url: targetUrl,
                ok: false,
                durationMs: Date.now() - t0,
                error: err instanceof Error ? err.message : String(err),
              };
            }
          }
        } finally {
          if (workerTabId !== null) {
            await hub.detachAndMaybeClose(workerTabId, true).catch(() => {});
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
      await hub.recountGroupsNow();
      const okCount = results.filter((r) => r?.ok).length;
      return { count: urls.length, okCount, concurrency, items: results };
    }
    case "screenshot": {
      const tabId = await resolveTabId(hub, params, false);
      const fullPage = Boolean(params.full_page);
      const allowFocus = Boolean(params.allow_focus);
      const fmtRaw = typeof params.format === "string" ? params.format.toLowerCase() : "png";
      const format: "png" | "jpeg" | "webp" =
        fmtRaw === "jpeg" || fmtRaw === "webp" ? fmtRaw : "png";
      const quality = typeof params.quality === "number" ? params.quality : undefined;
      const shot = await hub.captureTabScreenshot(tabId, fullPage, allowFocus, format, quality);
      return { base64: shot.base64, mimeType: shot.mimeType };
    }
    case "capture_arm": {
      const tabId = await resolveTabId(hub, params, false);
      await hub.evalFn(tabId, armBlobCaptureInPage, [], "MAIN");
      return { armed: true };
    }
    case "capture_read": {
      const tabId = await resolveTabId(hub, params, false);
      const timeoutMs = typeof params.timeout_ms === "number" ? params.timeout_ms : 30_000;
      const res = await hub.evalFn(
        tabId,
        readCapturedBlobInPage,
        [timeoutMs],
        "MAIN",
        false,
        timeoutMs + 5_000,
      );
      if (res?.ready) return res;
      throw new Error(`Timed out after ${timeoutMs}ms waiting for Blob download capture`);
    }
    case "handoff": {
      const tabId = await resolveTabId(hub, params, false);
      const zh = isZhLocale(hub);
      const message = String(
        params.message ||
          (zh
            ? "请在浏览器中完成人工确认后点击继续。"
            : "Complete the required action in this tab, then click Continue."),
      );
      const titleText = zh ? "Pond 等待你的操作" : "Pond needs your attention";
      const btnText = zh ? "我已完成，继续" : "I'm done, continue";
      const notifTitle = zh ? "Pond 需要人工接管" : "Pond handoff required";
      const timeoutMs = typeof params.timeout_ms === "number" ? params.timeout_ms : 600_000;
      hub.setHandoffActive(tabId, true);
      try {
        await hub.expandTabGroup(tabId);
        try {
          await chrome.tabs.update(tabId, { active: true });
        } catch {
          // best-effort focus
        }
        try {
          chrome.notifications.create(`pond-handoff-${tabId}`, {
            type: "basic",
            iconUrl: "icons/icon-128.png",
            title: notifTitle,
            message,
          });
        } catch {
          // notifications permission optional
        }
        await hub.evalFn(
          tabId,
          showHandoffBannerInPage,
          [titleText, message, btnText],
          "ISOLATED",
          false,
          timeoutMs,
        );
        return { resumed: true };
      } finally {
        hub.setHandoffActive(tabId, false);
        void hub.settleTabGroup(tabId);
      }
    }
    case "extension_reload": {
      setTimeout(() => chrome.runtime.reload(), 120);
      return { reloading: true };
    }
    default:
      throw new Error(`Unsupported command: ${method}`);
  }
}
