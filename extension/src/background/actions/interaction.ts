import { isUrlAllowed, type DebuggerHub } from "../debugger";
import {
  armBlobCaptureInPage,
  isContextNavError,
  isZhLocale,
  parseKeyCombo,
  readCapturedBlobInPage,
  resolveTabId,
  resolveTargetAcrossNav,
  showHandoffBannerInPage,
} from "./helpers";

async function runFallbackClick(
  hub: DebuggerHub,
  tabId: number,
  handleId: number,
): Promise<{ defaultPrevented: boolean; blankHref: string | null }> {
  try {
    const fb = await hub.evalRuntime(tabId, "fallbackClick", [handleId], true);
    return {
      defaultPrevented: Boolean(fb?.defaultPrevented),
      blankHref: fb?.blankHref || null,
    };
  } catch (err) {
    if (!isContextNavError(err)) {
      throw err;
    }
    return { defaultPrevented: false, blankHref: null };
  }
}

export async function handleDialog(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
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

export async function handleClick(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
  const tabId = await resolveTabId(hub, params, false);
  const target = String(params.target || "");
  const timeoutMs = typeof params.timeout_ms === "number" ? params.timeout_ms : 10_000;
  const force = Boolean(params.force);
  const compState = hub.getCompositorState(tabId);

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
    const fb = await runFallbackClick(hub, tabId, box.handleId);
    defaultPrevented = fb.defaultPrevented;
    fallbackBlankHref = fb.blankHref;
    if (fallbackBlankHref) interceptedBlankHref = fallbackBlankHref;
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
      delivered = true;
    }

    if (delivered) {
      hub.markCompositorActive(tabId);
    } else {
      hub.markCompositorSuspended(tabId);
      const fb = await runFallbackClick(hub, tabId, box.handleId);
      defaultPrevented = fb.defaultPrevented;
      fallbackBlankHref = fb.blankHref;
      if (fallbackBlankHref) interceptedBlankHref = fallbackBlankHref;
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

export async function handleFill(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
  const tabId = await resolveTabId(hub, params, false);
  const target = String(params.target || "");
  const value = String(params.value ?? "");
  const timeoutMs = typeof params.timeout_ms === "number" ? params.timeout_ms : 10_000;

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

  const verify = await hub.evalRuntime(tabId, "verifyOrFallbackFill", [box.handleId, value]);
  return {
    filled: target,
    length: verify?.length ?? value.length,
    ...(verify?.fallbackUsed ? { fallbackUsed: true } : {}),
  };
}

export async function handleSelect(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
  const tabId = await resolveTabId(hub, params, false);
  const target = String(params.target || "");
  const value = String(params.value ?? "");
  const res = await hub.evalRuntime(tabId, "selectOption", [target, value]);
  if (!res?.ok) {
    throw new Error(res?.reason || `Cannot select '${value}' on ${target}`);
  }
  return { selected: target, value: res.value, label: res.label };
}

export async function handleUpload(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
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

export async function handlePress(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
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

export async function handleHover(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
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
    const probe = await hub
      .evalRuntime(tabId, "readHoverProbe", [])
      .catch(() => ({ delivered: false }));
    if (probe?.delivered) {
      hub.markCompositorActive(tabId);
    } else {
      hub.markCompositorSuspended(tabId);
      await hub.evalRuntime(tabId, "fallbackHover", [box.handleId]);
    }
  }
  return { hovered: target };
}

export async function handleScroll(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
  const tabId = await resolveTabId(hub, params, false);
  const target =
    typeof params.target === "string" && params.target.trim() ? params.target.trim() : undefined;
  let direction =
    typeof params.direction === "string" ? params.direction.trim().toLowerCase() : "";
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

export async function handleCaptureArm(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
  const tabId = await resolveTabId(hub, params, false);
  await hub.evalFn(tabId, armBlobCaptureInPage, [], "MAIN");
  return { armed: true };
}

export async function handleCaptureRead(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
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

export async function handleHandoff(
  hub: DebuggerHub,
  params: Record<string, unknown>,
): Promise<unknown> {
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
