import type { DebuggerHub } from "../debugger";
import { isContextNavError, resolveTabId } from "./helpers";

export async function handleSnapshot(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
  const tabId = await resolveTabId(hub, params, true);
  const maxElements = typeof params.max_elements === "number" ? params.max_elements : 120;
  const viewportOnly = Boolean(params.viewport_only);
  const scope = typeof params.scope === "string" ? params.scope : "";
  return await hub.evalRuntime(tabId, "snapshot", [{ maxElements, viewportOnly, scope }]);
}

export async function handleRead(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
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

export async function handleWait(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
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
        const ok = await hub.evalExpr<unknown>(
          tabId,
          `Boolean(${condition})`,
          world,
          true,
          false,
          5_000,
        );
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
      throw new Error(
        res?.reason || `Timed out after ${timeoutMs}ms waiting for ${target || text || url}`,
      );
    } catch (err) {
      if (Date.now() < deadline && isContextNavError(err)) {
        await new Promise((r) => setTimeout(r, 120));
        continue;
      }
      throw err;
    }
  }
}

export async function handleEval(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
  const tabId = await resolveTabId(hub, params, false);
  const expr = String(params.value || "");
  const world = params.world === "main" ? "MAIN" : "ISOLATED";
  const timeoutMs = typeof params.timeout_ms === "number" ? params.timeout_ms : 30_000;
  const value = await hub.evalExpr(tabId, expr, world, true, false, timeoutMs);
  return { value: value ?? null };
}

export async function handleScreenshot(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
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
