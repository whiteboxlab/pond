export interface ScreenshotHost {
  sendCdp<T = Record<string, unknown>>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    cdpTimeoutMs?: number,
  ): Promise<T>;
  evalExpr<T = unknown>(
    tabId: number,
    expression: string,
    world?: "ISOLATED" | "MAIN",
  ): Promise<T>;
  markCompositorActive(tabId: number): void;
  markCompositorSuspended(tabId: number): void;
  clearProgrammaticGroupSuppression(groupId: number): void;
  markProgrammaticGroupChange(groupId: number, durationMs?: number): void;
}

/**
 * Silent-first CDP screenshot capture:
 * 1. Direct `Page.captureScreenshot` without stealing focus or expanding the Pond group.
 * 2. Silent repaint nudge (`Emulation.setFocusEmulationEnabled` + layout read) + retry.
 * 3. Optional brief in-Chrome tab activation (`allowFocus=true`) with guaranteed restoration.
 */
export async function captureTabScreenshotViaCdp(
  host: ScreenshotHost,
  tabId: number,
  fullPage: boolean,
  allowFocus = false,
  format: "png" | "jpeg" | "webp" = "png",
  quality?: number,
): Promise<{ base64: string; mimeType: string }> {
  const mimeType =
    format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png";
  const cdpParams: Record<string, unknown> = {
    format,
    fromSurface: true,
    captureBeyondViewport: fullPage,
  };
  if (format !== "png") {
    cdpParams.quality = Math.max(1, Math.min(100, quality ?? 82));
  }

  const take = () =>
    host.sendCdp<{ data: string }>(tabId, "Page.captureScreenshot", cdpParams, 8_000);

  const fastFocusSwitch = async (): Promise<{ base64: string; mimeType: string }> => {
    const targetInfo = await chrome.tabs.get(tabId);
    if (targetInfo.windowId !== undefined && chrome.windows?.get) {
      const win = await chrome.windows.get(targetInfo.windowId).catch(() => undefined);
      if (win?.state === "minimized") {
        throw new Error(
          "Chrome window is minimized; restore the browser window before capturing a screenshot.",
        );
      }
    }
    const prevTabs =
      targetInfo.windowId !== undefined
        ? await chrome.tabs.query({ active: true, windowId: targetInfo.windowId })
        : [];
    const prevActiveId = prevTabs[0]?.id;
    let groupIdToCollapse: number | undefined;
    if (targetInfo.groupId !== undefined && targetInfo.groupId >= 0 && chrome.tabGroups) {
      try {
        const grp = await chrome.tabGroups.get(targetInfo.groupId);
        if (grp.collapsed) groupIdToCollapse = grp.id;
      } catch {
        // ignore
      }
    }

    try {
      if (groupIdToCollapse !== undefined) {
        host.clearProgrammaticGroupSuppression(groupIdToCollapse);
        await chrome.tabGroups.update(groupIdToCollapse, { collapsed: false }).catch(() => {});
      }
      await chrome.tabs.update(tabId, { active: true });
      await new Promise((r) => setTimeout(r, 120));
      const shot = await Promise.race<{ data: string } | null>([
        take().catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
      ]);
      if (shot?.data) {
        host.markCompositorActive(tabId);
        return { base64: shot.data, mimeType };
      }
      throw new Error(
        "Timed out capturing screenshot (browser window may be minimized or occluded)",
      );
    } finally {
      if (prevActiveId !== undefined && prevActiveId !== tabId) {
        await chrome.tabs.update(prevActiveId, { active: true }).catch(() => {});
      }
      if (groupIdToCollapse !== undefined) {
        host.markProgrammaticGroupChange(groupIdToCollapse, 1200);
        await chrome.tabGroups.update(groupIdToCollapse, { collapsed: true }).catch(() => {});
      }
    }
  };

  const direct = await Promise.race<string | null>([
    take()
      .then((r) => r.data)
      .catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), allowFocus ? 1200 : 2500)),
  ]);
  if (direct) {
    host.markCompositorActive(tabId);
    return { base64: direct, mimeType };
  }

  await host
    .sendCdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true })
    .catch(() => {});
  await host
    .evalExpr(
      tabId,
      "(() => { void document.documentElement?.offsetHeight; return true; })()",
      "ISOLATED",
    )
    .catch(() => {});

  const silentRetry = await Promise.race<string | null>([
    take()
      .then((r) => r.data)
      .catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
  ]);
  if (silentRetry) {
    host.markCompositorActive(tabId);
    return { base64: silentRetry, mimeType };
  }

  if (allowFocus) {
    host.markCompositorSuspended(tabId);
    return fastFocusSwitch();
  }

  host.markCompositorSuspended(tabId);
  throw new Error(
    "Background tab compositor is suspended; pass allow_focus=true (or uncollapse the tab) to capture a screenshot without stealing OS focus by default.",
  );
}
