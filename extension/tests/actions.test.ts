import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertNavigableUrl,
  dispatchAction,
  parseKeyCombo,
  parseWaitUntil,
} from "../src/background/actions";
import type { DebuggerHub } from "../src/background/debugger";
import { captureTabScreenshotViaCdp, type ScreenshotHost } from "../src/background/cdp-screenshot";

afterEach(() => {
  vi.unstubAllGlobals();
});

function createStubHub(overrides: Partial<Record<string, unknown>> = {}): DebuggerHub {
  return {
    ensureHydrated: vi.fn(async () => {}),
    getTabIdForSession: vi.fn(() => 101),
    attach: vi.fn(async () => {}),
    ensureSessionTab: vi.fn(async () => 101),
    openNewTab: vi.fn(async () => 201),
    getNavEpoch: vi.fn(() => 1),
    invalidateTabFrameState: vi.fn(),
    sendCdp: vi.fn(async () => ({})),
    waitForNavigation: vi.fn(async () => {}),
    evalRuntime: vi.fn(async (_tabId: number, method: string) => {
      if (method === "readPage") {
        return { ok: true, url: "https://example.com", title: "Example", text: "Hello", length: 5 };
      }
      if (method === "snapshot") {
        return { url: "https://example.com", title: "Example", lines: ["@e1 button \"Go\""], elements: [] };
      }
      return { ok: true };
    }),
    evalExpr: vi.fn(async () => "ok"),
    detachAndMaybeClose: vi.fn(async () => {}),
    recountGroupsNow: vi.fn(async () => {}),
    getTabGroupTelemetry: vi.fn(async () => ({ pondGroupCount: 1, groups: [], windows: [] })),
    listManagedTabs: vi.fn(async () => []),
    ...overrides,
  } as unknown as DebuggerHub;
}

describe("actions helpers & security boundaries", () => {
  it("parses keyboard combos across modifiers, function keys, special keys, and characters", () => {
    expect(parseKeyCombo("Enter")).toEqual({
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      modifiers: 0,
      text: "\r",
    });
    expect(parseKeyCombo("Control+K")).toEqual({
      key: "K",
      code: "KeyK",
      keyCode: 75,
      modifiers: 2,
      text: undefined,
    });
    expect(parseKeyCombo("Ctrl+Shift+Alt+Cmd+Delete")).toEqual({
      key: "Delete",
      code: "Delete",
      keyCode: 46,
      modifiers: 1 | 2 | 4 | 8,
      text: undefined,
    });
    expect(parseKeyCombo("Shift+a")).toEqual({
      key: "a",
      code: "KeyA",
      keyCode: 65,
      modifiers: 8,
      text: "a",
    });
    expect(parseKeyCombo("F12")).toEqual({
      key: "F12",
      code: "F12",
      keyCode: 123,
      modifiers: 0,
    });
    expect(parseKeyCombo("5")).toEqual({
      key: "5",
      code: "Digit5",
      keyCode: 53,
      modifiers: 0,
      text: "5",
    });
  });

  it("validates wait_until modes and falls back safely", () => {
    expect(parseWaitUntil("networkidle")).toBe("networkidle");
    expect(parseWaitUntil("commit")).toBe("commit");
    expect(parseWaitUntil("load")).toBe("load");
    expect(parseWaitUntil("bogus", "load")).toBe("load");
    expect(parseWaitUntil(undefined)).toBe("domcontentloaded");
  });

  it("blocks restricted internal schemes, store origins, and empty URLs", () => {
    expect(() => assertNavigableUrl("https://example.com/path")).not.toThrow();
    expect(() => assertNavigableUrl("http://127.0.0.1:8080")).not.toThrow();
    expect(() => assertNavigableUrl("about:blank")).not.toThrow();

    const blocked = [
      "",
      "chrome://extensions",
      "chrome-extension://abcdef/popup.html",
      "chrome-untrusted://terminal",
      "chrome-search://local-ntp",
      "edge://settings",
      "devtools://devtools/bundled/inspector.html",
      "file:///C:/Windows/win.ini",
      "filesystem:https://example.com/temporary/a.txt",
      "view-source:https://example.com",
      "about:config",
      "https://chromewebstore.google.com/detail/test",
      "https://microsoftedge.microsoft.com/addons/detail/test",
    ];
    for (const url of blocked) {
      expect(() => assertNavigableUrl(url), `URL should be blocked: ${url}`).toThrow();
    }
  });
});

describe("dispatchAction batch, fetch_many, and error contracts", () => {
  it("executes batch steps sequentially sharing tab_id and short-circuits on failure", async () => {
    const evalCalls: string[] = [];
    const hub = createStubHub({
      evalExpr: vi.fn(async (_tabId: number, expr: string) => {
        evalCalls.push(expr);
        if (expr === "boom()") throw new Error("step exploded");
        return `val:${expr}`;
      }),
    });

    const okRes = (await dispatchAction(hub, "batch", {
      session: "s1",
      steps: [
        { action: "eval", value: "1+1" },
        { action: "eval", value: "2+2" },
      ],
    })) as { completed: number; total: number; results: Array<{ step: number; result: unknown }> };
    expect(okRes.completed).toBe(2);
    expect(okRes.total).toBe(2);
    expect(okRes.results[1].result).toEqual({ value: "val:2+2" });

    evalCalls.length = 0;
    await expect(
      dispatchAction(hub, "batch", {
        session: "s1",
        steps: [
          { action: "eval", value: "first()" },
          { action: "eval", value: "boom()" },
          { action: "eval", value: "never_runs()" },
        ],
      }),
    ).rejects.toThrow("Batch step 1 (eval) failed: step exploded");
    expect(evalCalls).toEqual(["first()", "boom()"]);
  });

  it("enforces batch limits, forbids nested batch/handoff, and rejects unknown commands", async () => {
    const hub = createStubHub();
    await expect(dispatchAction(hub, "batch", { steps: [] })).rejects.toThrow("non-empty");
    await expect(
      dispatchAction(hub, "batch", {
        steps: Array.from({ length: 51 }, () => ({ action: "eval", value: "1" })),
      }),
    ).rejects.toThrow("at most 50");
    await expect(
      dispatchAction(hub, "batch", { steps: [{ action: "batch", steps: [] }] }),
    ).rejects.toThrow("unsupported action");
    await expect(
      dispatchAction(hub, "batch", { steps: [{ action: "handoff", message: "hi" }] }),
    ).rejects.toThrow("unsupported action");
    await expect(dispatchAction(hub, "nonexistent_cmd", {})).rejects.toThrow("Unsupported command");
  });

  it("validates fetch_many bounds, isolates per-URL errors, and always cleans up worker tabs", async () => {
    let nextTab = 300;
    const closedTabs: number[] = [];
    vi.stubGlobal("chrome", {
      tabs: {
        get: vi.fn(async (id: number) => ({ id, url: "https://example.com", title: "Example" })),
      },
    });
    const hub = createStubHub({
      openNewTab: vi.fn(async () => nextTab++),
      detachAndMaybeClose: vi.fn(async (id: number) => {
        closedTabs.push(id);
      }),
    });

    await expect(dispatchAction(hub, "fetch_many", { urls: [] })).rejects.toThrow("non-empty");
    await expect(
      dispatchAction(hub, "fetch_many", {
        urls: Array.from({ length: 17 }, (_, i) => `https://example.com/${i}`),
      }),
    ).rejects.toThrow("at most 16");

    const res = (await dispatchAction(hub, "fetch_many", {
      urls: ["https://example.com/a", "chrome://settings", "https://example.com/b"],
      concurrency: 2,
      format: "markdown",
    })) as { count: number; okCount: number; items: Array<{ ok: boolean; error?: string }> };

    expect(res.count).toBe(3);
    expect(res.okCount).toBe(2);
    expect(res.items[0].ok).toBe(true);
    expect(res.items[1].ok).toBe(false);
    expect(res.items[1].error).toContain("Invalid or blocked URL");
    expect(res.items[2].ok).toBe(true);
    // Every worker tab opened must be closed in finally
    expect(closedTabs.length).toBeGreaterThanOrEqual(1);
    expect(hub.recountGroupsNow).toHaveBeenCalledTimes(1);
  });

  it("captureTabScreenshotViaCdp succeeds silently without focus switch and fails fast on minimized window", async () => {
    const markActive = vi.fn();
    const markSuspended = vi.fn();
    const res = await captureTabScreenshotViaCdp(
      {
        sendCdp: vi.fn(async () => ({ data: "iVBORw0KGgo=" })) as unknown as ScreenshotHost["sendCdp"],
        evalExpr: vi.fn(async () => true) as unknown as ScreenshotHost["evalExpr"],
        markCompositorActive: markActive,
        markCompositorSuspended: markSuspended,
        clearProgrammaticGroupSuppression: vi.fn(),
        markProgrammaticGroupChange: vi.fn(),
      },
      10,
      false,
      false,
      "jpeg",
      85,
    );
    expect(res).toEqual({ base64: "iVBORw0KGgo=", mimeType: "image/jpeg" });
    expect(markActive).toHaveBeenCalledWith(10);
    expect(markSuspended).not.toHaveBeenCalled();

    // Minimized window with allowFocus=true must fail immediately with clear message
    vi.stubGlobal("chrome", {
      tabs: { get: vi.fn(async () => ({ id: 10, windowId: 1, groupId: -1 })) },
      windows: { get: vi.fn(async () => ({ id: 1, state: "minimized" })) },
    });
    await expect(
      captureTabScreenshotViaCdp(
        {
          sendCdp: vi.fn(async () => {
            throw new Error("suspended");
          }) as unknown as ScreenshotHost["sendCdp"],
          evalExpr: vi.fn(async () => true) as unknown as ScreenshotHost["evalExpr"],
          markCompositorActive: vi.fn(),
          markCompositorSuspended: vi.fn(),
          clearProgrammaticGroupSuppression: vi.fn(),
          markProgrammaticGroupChange: vi.fn(),
        },
        10,
        false,
        true,
        "png",
      ),
    ).rejects.toThrow("minimized");
  });
});
