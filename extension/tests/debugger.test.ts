import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DebuggerHub,
  formatPondGroupTitle,
  isPondGroupTitle,
  isRestrictedWebStoreUrl,
  isUrlAllowed,
} from "../src/background/debugger";
import type { PondSettings } from "../src/shared/protocol";

const DEFAULT_SETTINGS: PondSettings = {
  relayPort: 19816,
  theme: "auto",
  locale: "en",
  groupColor: "green",
  autoCollapseGroup: true,
  idleMinutes: 10,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("debugger helpers", () => {
  it("recognizes plain and counted Pond tab group titles", () => {
    expect(isPondGroupTitle("Pond")).toBe(true);
    expect(isPondGroupTitle("Pond 1")).toBe(true);
    expect(isPondGroupTitle("Pond 12")).toBe(true);
    expect(isPondGroupTitle("Pond · 2")).toBe(false);
    expect(isPondGroupTitle("Agents 1")).toBe(false);
    expect(isPondGroupTitle("")).toBe(false);
    expect(isPondGroupTitle(undefined)).toBe(false);
  });

  it("formats compact tab group titles without middle-dot clutter", () => {
    expect(formatPondGroupTitle(0)).toBe("Pond");
    expect(formatPondGroupTitle(1)).toBe("Pond 1");
    expect(formatPondGroupTitle(3)).toBe("Pond 3");
  });

  it("blocks browser-internal and filesystem URL schemes", () => {
    expect(isUrlAllowed("https://example.com")).toBe(true);
    expect(isUrlAllowed("http://127.0.0.1:8080/test")).toBe(true);
    expect(isUrlAllowed("chrome://settings")).toBe(false);
    expect(isUrlAllowed("chrome-untrusted://terminal")).toBe(false);
    expect(isUrlAllowed("chrome-search://local-ntp")).toBe(false);
    expect(isUrlAllowed("filesystem:https://example.com/temporary/a.txt")).toBe(false);
    expect(isUrlAllowed("file:///C:/Windows/win.ini")).toBe(false);
  });

  it("identifies browser extension store URLs restricted by Chrome debugger", () => {
    expect(isRestrictedWebStoreUrl("https://chromewebstore.google.com/category/extensions")).toBe(true);
    expect(isRestrictedWebStoreUrl("https://chrome.google.com/webstore/detail/xyz")).toBe(true);
    expect(isRestrictedWebStoreUrl("https://microsoftedge.microsoft.com/addons/detail/abc")).toBe(true);
    expect(isRestrictedWebStoreUrl("https://chrome-stats.com/chrome/top")).toBe(false);
  });

  it("collapses newly created Pond group atomically in the first update and guards against programmatic re-expansion", async () => {
    const updateCalls: Array<{ groupId: number; props: Record<string, unknown> }> = [];
    const moveCalls: Array<{ groupId: number; index: number }> = [];
    let groupState = { id: 77, windowId: 1, title: "", color: "grey", collapsed: false };
    const tabs: Array<{ id: number; windowId: number; index: number; pinned: boolean; active: boolean; groupId: number }> = [
      { id: 10, windowId: 1, index: 0, pinned: false, active: true, groupId: -1 },
    ];
    let nextTabId = 20;

    vi.stubGlobal("chrome", {
      windows: {
        get: vi.fn(async () => ({ id: 1, type: "normal", focused: false, state: "normal", alwaysOnTop: false })),
        getAll: vi.fn(async () => [{ id: 1, type: "normal", focused: false, state: "normal", alwaysOnTop: false }]),
      },
      debugger: {
        attach: vi.fn(async () => {}),
        sendCommand: vi.fn(async () => ({})),
      },
      tabs: {
        create: vi.fn(async (opts: { index?: number }) => {
          const id = nextTabId++;
          const idx = opts.index ?? tabs.length;
          for (const t of tabs) {
            if (t.index >= idx) t.index += 1;
          }
          const created = { id, windowId: 1, index: idx, pinned: false, active: false, groupId: -1 };
          tabs.push(created);
          tabs.sort((a, b) => a.index - b.index);
          return created;
        }),
        get: vi.fn(async (id: number) => {
          const found = tabs.find((t) => t.id === id);
          if (!found) throw new Error("Not found");
          return found;
        }),
        update: vi.fn(async () => ({})),
        query: vi.fn(async (q: { windowId?: number; active?: boolean; groupId?: number }) =>
          tabs.filter((t) => {
            if (q.windowId !== undefined && t.windowId !== q.windowId) return false;
            if (q.active !== undefined && t.active !== q.active) return false;
            if (q.groupId !== undefined && t.groupId !== q.groupId) return false;
            return true;
          }),
        ),
        group: vi.fn(async (opts: { tabIds: number | number[]; groupId?: number }) => {
          const ids = Array.isArray(opts.tabIds) ? opts.tabIds : [opts.tabIds];
          for (const id of ids) {
            const t = tabs.find((x) => x.id === id);
            if (t) t.groupId = groupState.id;
          }
          return groupState.id;
        }),
      },
      tabGroups: {
        TAB_GROUP_ID_NONE: -1,
        query: vi.fn(async () => (tabs.some((t) => t.groupId === groupState.id) ? [groupState] : [])),
        get: vi.fn(async () => ({ ...groupState })),
        update: vi.fn(async (gid: number, props: Record<string, unknown>) => {
          updateCalls.push({ groupId: gid, props });
          groupState = { ...groupState, ...props };
          return { ...groupState };
        }),
        move: vi.fn(async (gid: number, opts: { index: number }) => {
          moveCalls.push({ groupId: gid, index: opts.index });
          return { ...groupState };
        }),
      },
    });

    const hub = new DebuggerHub(DEFAULT_SETTINGS);
    const tabId = await hub.openNewTab("s1", "https://example.com");
    expect(tabId).toBe(20);

    // 1. Atomic first update sets title, color, AND collapsed:true together
    expect(updateCalls.length).toBeGreaterThanOrEqual(1);
    expect(updateCalls[0].props).toEqual({
      title: "Pond 1",
      color: "green",
      collapsed: true,
    });
    // 2. Spawned right at index 0 -> alreadyFirst=true -> zero unnecessary tabGroups.move calls!
    expect(moveCalls).toHaveLength(0);
    expect(groupState.collapsed).toBe(true);

    // 3. Simulate Chromium spontaneously expanding the group during programmatic window -> auto re-collapsed!
    groupState.collapsed = false;
    hub.handleTabGroupUpdated({ ...groupState } as chrome.tabGroups.TabGroup);
    await new Promise((r) => setTimeout(r, 20));
    expect(groupState.collapsed).toBe(true);
  });
});
