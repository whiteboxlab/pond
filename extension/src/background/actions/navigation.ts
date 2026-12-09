import type { DebuggerHub } from "../debugger";
import {
  assertNavigableUrl,
  attachCompoundPayload,
  awaitPageReadiness,
  parseWaitUntil,
  resolveTabId,
} from "./helpers";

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

export async function handleTabsList(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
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

export async function handleTabsOpen(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
  const session =
    typeof params.session === "string" && params.session ? params.session : "default";
  const url =
    typeof params.url === "string" && params.url.trim() ? params.url.trim() : "about:blank";
  assertNavigableUrl(url);
  const wantNewTab = params.new_tab !== false;
  const waitRaw = params.wait_until;
  const skipWait = waitRaw === "none" || url === "about:blank";
  const waitUntil = parseWaitUntil(waitRaw, "domcontentloaded");
  const waitFor = typeof params.wait_for === "string" ? params.wait_for.trim() : "";
  const waitSettleMs = typeof params.wait_settle_ms === "number" ? params.wait_settle_ms : 0;
  const returnMode =
    typeof params.return === "string" ? params.return.trim().toLowerCase() : "";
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

  await awaitPageReadiness(hub, tabId, {
    skipNavWait: skipWait,
    waitUntil,
    prevEpoch,
    prevUrl,
    isNewTab,
    timeoutMs,
    waitFor,
    waitSettleMs,
    waitForErrorPrefix: `Opened ${url}`,
  });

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

export async function handleTabsClose(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
  const tabId = Number(params.tab_id);
  await hub.detachAndMaybeClose(tabId, false);
  return { closed: tabId };
}

export async function handleTabsAdopt(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
  const tabId = Number(params.tab_id);
  const session =
    typeof params.session === "string" && params.session ? params.session : "default";
  return await hub.adoptTab(tabId, session);
}

export async function handleTabsGroupClose(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
  const session =
    typeof params.session === "string" && params.session ? params.session : "default";
  const count = await hub.closeSessionGroup(session);
  await hub.recountGroupsNow();
  return { closedCount: count };
}

export async function handleNavigate(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
  const url = String(params.url || "").trim();
  assertNavigableUrl(url);
  const waitUntil = parseWaitUntil(params.wait_until, "domcontentloaded");
  const waitFor = typeof params.wait_for === "string" ? params.wait_for.trim() : "";
  const waitSettleMs = typeof params.wait_settle_ms === "number" ? params.wait_settle_ms : 0;
  const returnMode =
    typeof params.return === "string" ? params.return.trim().toLowerCase() : "";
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

  await awaitPageReadiness(hub, tabId, {
    waitUntil,
    prevEpoch,
    prevUrl,
    isNewTab,
    timeoutMs,
    waitFor,
    waitSettleMs,
    waitForErrorPrefix: `Navigated to ${url}`,
  });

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

export async function handleHistoryNav(
  hub: DebuggerHub,
  direction: "back" | "forward",
  params: Record<string, unknown>,
): Promise<unknown> {
  const tabId = await resolveTabId(hub, params, false);
  const hist = await hub.sendCdp<{
    currentIndex: number;
    entries: Array<{ id: number; url: string }>;
  }>(tabId, "Page.getNavigationHistory");
  const targetIdx = direction === "back" ? hist.currentIndex - 1 : hist.currentIndex + 1;
  const entry = hist.entries?.[targetIdx];
  if (!entry) {
    throw new Error(`No ${direction} history entry available`);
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

export async function handleReload(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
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

export async function handleFetchMany(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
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
    Math.min(
      typeof params.concurrency === "number" ? Math.floor(params.concurrency) : 4,
      6,
      urls.length,
    ),
  );
  const waitUntil = parseWaitUntil(params.wait_until, "domcontentloaded");
  const waitFor = typeof params.wait_for === "string" ? params.wait_for.trim() : "";
  const waitSettleMs = typeof params.wait_settle_ms === "number" ? params.wait_settle_ms : 0;
  const format =
    typeof params.format === "string" ? params.format.trim().toLowerCase() : "markdown";
  const scope = typeof params.scope === "string" ? params.scope : "";
  const maxChars = typeof params.max_chars === "number" ? params.max_chars : 4000;
  const maxElements = typeof params.max_elements === "number" ? params.max_elements : 80;
  const perPageTimeoutMs = typeof params.timeout_ms === "number" ? params.timeout_ms : 20_000;
  const poolSession = `fetch-pool-${Date.now()}`;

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
            await hub.sendCdp(
              workerTabId,
              "Page.navigate",
              { url: targetUrl },
              Math.min(perPageTimeoutMs, 18_000),
            );
          }

          await awaitPageReadiness(hub, workerTabId, {
            waitUntil,
            prevEpoch,
            prevUrl,
            isNewTab: isNew,
            timeoutMs: perPageTimeoutMs,
            waitFor,
            waitForCapMs: 10_000,
            waitSettleMs,
            waitSettleCapMs: 6_000,
          });

          const info = await chrome.tabs.get(workerTabId).catch(() => null);
          if (format === "snapshot") {
            const snap = await hub.evalRuntime(workerTabId, "snapshot", [
              { maxElements, viewportOnly: false, scope },
            ]);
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
