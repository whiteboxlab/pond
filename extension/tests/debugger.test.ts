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

  it("coalesces 5 concurrent openNewTab calls into 1 collapsed Pond group and respects user-adopted tabs", async () => {
    const groupCreates: number[][] = [];
    const groupAdds: number[][] = [];
    const closedTabs: number[] = [];
    const state: {
      group: { id: number; windowId: number; title: string; color: string; collapsed: boolean } | null;
    } = { group: null };
    const tabs: Array<{
      id: number;
      windowId: number;
      index: number;
      pinned: boolean;
      active: boolean;
      groupId: number;
      title?: string;
      url?: string;
    }> = [{ id: 10, windowId: 1, index: 0, pinned: false, active: true, groupId: -1 }];
    let nextTabId = 30;

    vi.stubGlobal("chrome", {
      windows: {
        get: vi.fn(async () => ({ id: 1, type: "normal", focused: false, state: "normal", alwaysOnTop: false })),
        getAll: vi.fn(async () => [{ id: 1, type: "normal", focused: false, state: "normal", alwaysOnTop: false }]),
      },
      debugger: {
        attach: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        sendCommand: vi.fn(async () => ({})),
      },
      tabs: {
        create: vi.fn(async (opts: { index?: number; url?: string }) => {
          const id = nextTabId++;
          const idx = opts.index ?? tabs.length;
          for (const t of tabs) {
            if (t.index >= idx) t.index += 1;
          }
          const created = {
            id,
            windowId: 1,
            index: idx,
            pinned: false,
            active: false,
            groupId: -1,
            url: opts.url,
          };
          tabs.push(created);
          tabs.sort((a, b) => a.index - b.index);
          return created;
        }),
        get: vi.fn(async (id: number) => {
          const found = tabs.find((t) => t.id === id);
          if (!found) throw new Error("Not found");
          return found;
        }),
        remove: vi.fn(async (id: number) => {
          closedTabs.push(id);
          const idx = tabs.findIndex((t) => t.id === id);
          if (idx >= 0) tabs.splice(idx, 1);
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
          if (opts.groupId === undefined) {
            groupCreates.push(ids);
            state.group = { id: 88, windowId: 1, title: "", color: "grey", collapsed: false };
          } else {
            groupAdds.push(ids);
          }
          for (const id of ids) {
            const t = tabs.find((x) => x.id === id);
            if (t && state.group) t.groupId = state.group.id;
          }
          return state.group!.id;
        }),
      },
      tabGroups: {
        TAB_GROUP_ID_NONE: -1,
        query: vi.fn(async () =>
          state.group && tabs.some((t) => t.groupId === state.group!.id) ? [state.group] : [],
        ),
        get: vi.fn(async () => ({ ...state.group! })),
        update: vi.fn(async (_gid: number, props: Record<string, unknown>) => {
          if (state.group) state.group = { ...state.group, ...props };
          return { ...state.group! };
        }),
        move: vi.fn(async () => ({ ...state.group! })),
      },
    });

    const hub = new DebuggerHub(DEFAULT_SETTINGS);
    const openedIds = await Promise.all([
      hub.openNewTab("s1", "https://example.com/1"),
      hub.openNewTab("s2", "https://example.com/2"),
      hub.openNewTab("s3", "https://example.com/3"),
      hub.openNewTab("s4", "https://example.com/4"),
      hub.openNewTab("s5", "https://example.com/5"),
    ]);
    expect(openedIds).toHaveLength(5);
    // Strictly 1 Pond group created across all 5 concurrent tabs
    expect(groupCreates).toHaveLength(1);
    expect(await hub.countPondGroups()).toBe(1);
    expect(state.group?.collapsed).toBe(true);
    expect(state.group?.title).toBe("Pond 5");

    // User drags tab out of Pond group -> marked as adopted and protected from closeSessionGroup
    const claimedId = openedIds[0];
    const claimedTab = tabs.find((t) => t.id === claimedId)!;
    claimedTab.groupId = -1;
    hub.handleTabUpdated(claimedId, { groupId: -1 });
    await hub.closeSessionGroup("s1");
    expect(closedTabs).not.toContain(claimedId);
    expect(tabs.some((t) => t.id === claimedId)).toBe(true);
  });

  it("re-adopts orphaned Pond-group tabs during startup hydration", async () => {
    vi.stubGlobal("chrome", {
      storage: {
        session: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => {}),
        },
      },
      windows: {
        getAll: vi.fn(async () => [{ id: 1, type: "normal" }]),
      },
      tabs: {
        query: vi.fn(async (q: { groupId?: number; active?: boolean; windowId?: number }) => {
          if (q.groupId === 99) {
            return [{ id: 501, windowId: 1, groupId: 99, pinned: false, title: "Orphan", url: "https://example.com" }];
          }
          if (q.active) {
            return [{ id: 10, windowId: 1, groupId: -1, active: true }];
          }
          return [];
        }),
        get: vi.fn(async (id: number) => ({
          id,
          windowId: 1,
          groupId: 99,
          pinned: false,
          title: "Orphan",
          url: "https://example.com",
        })),
      },
      tabGroups: {
        TAB_GROUP_ID_NONE: -1,
        query: vi.fn(async () => [{ id: 99, windowId: 1, title: "Pond 1", collapsed: true, color: "green" }]),
        get: vi.fn(async () => ({ id: 99, windowId: 1, title: "Pond 1", collapsed: true, color: "green" })),
      },
    });

    const hub = new DebuggerHub(DEFAULT_SETTINGS);
    await hub.ensureHydrated();
    const managed = await hub.listManagedTabs();
    expect(managed.some((t) => t.tabId === 501)).toBe(true);
  });
});
