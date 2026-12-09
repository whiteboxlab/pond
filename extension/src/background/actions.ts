import type { DebuggerHub } from "./debugger";
import { resolveTabId } from "./actions/helpers";
import {
  handleEval,
  handleRead,
  handleScreenshot,
  handleSnapshot,
  handleWait,
} from "./actions/inspect";
import {
  handleCaptureArm,
  handleCaptureRead,
  handleClick,
  handleDialog,
  handleFill,
  handleHandoff,
  handleHover,
  handlePress,
  handleScroll,
  handleSelect,
  handleUpload,
} from "./actions/interaction";
import {
  handleFetchMany,
  handleHistoryNav,
  handleNavigate,
  handleReload,
  handleTabsAdopt,
  handleTabsClose,
  handleTabsGroupClose,
  handleTabsList,
  handleTabsOpen,
} from "./actions/navigation";

export { assertNavigableUrl, parseKeyCombo, parseWaitUntil } from "./actions/helpers";

async function handleBatch(
  hub: DebuggerHub,
  params: Record<string, unknown>,
  batchDepth: number,
): Promise<unknown> {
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

export async function dispatchAction(
  hub: DebuggerHub,
  method: string,
  params: Record<string, unknown>,
  batchDepth = 0,
): Promise<unknown> {
  await hub.ensureHydrated();
  switch (method) {
    case "tabs_list":
      return handleTabsList(hub, params);
    case "tabs_open":
      return handleTabsOpen(hub, params);
    case "tabs_close":
      return handleTabsClose(hub, params);
    case "tabs_adopt":
      return handleTabsAdopt(hub, params);
    case "tabs_group_close":
      return handleTabsGroupClose(hub, params);
    case "navigate":
      return handleNavigate(hub, params);
    case "back":
      return handleHistoryNav(hub, "back", params);
    case "forward":
      return handleHistoryNav(hub, "forward", params);
    case "reload":
      return handleReload(hub, params);
    case "dialog":
      return handleDialog(hub, params);
    case "snapshot":
      return handleSnapshot(hub, params);
    case "read":
      return handleRead(hub, params);
    case "click":
      return handleClick(hub, params);
    case "fill":
      return handleFill(hub, params);
    case "select":
      return handleSelect(hub, params);
    case "upload":
      return handleUpload(hub, params);
    case "press":
      return handlePress(hub, params);
    case "hover":
      return handleHover(hub, params);
    case "scroll":
      return handleScroll(hub, params);
    case "wait":
      return handleWait(hub, params);
    case "eval":
      return handleEval(hub, params);
    case "batch":
      return handleBatch(hub, params, batchDepth);
    case "fetch_many":
      return handleFetchMany(hub, params);
    case "screenshot":
      return handleScreenshot(hub, params);
    case "capture_arm":
      return handleCaptureArm(hub, params);
    case "capture_read":
      return handleCaptureRead(hub, params);
    case "handoff":
      return handleHandoff(hub, params);
    case "extension_reload":
      setTimeout(() => chrome.runtime.reload(), 120);
      return { reloading: true };
    default:
      throw new Error(`Unsupported command: ${method}`);
  }
}
