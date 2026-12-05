import type { SnapshotElementInfo, SnapshotOptions, SnapshotResult } from "./snapshot";

export const POND_RT_VERSION = 3;

export interface ResolvedTargetBox {
  found: boolean;
  handleId?: number;
  disabled?: boolean;
  obscured?: boolean;
  reason?: string;
  x?: number;
  y?: number;
  tag?: string;
  isClickableNav?: boolean;
  blankHref?: string;
  fillPrep?: PreparedFillResult;
}

export interface PreparedFillResult {
  ok: boolean;
  focused: boolean;
  selectedAll: boolean;
  hasContent: boolean;
  isEditable: boolean;
  tag?: string;
  inputType?: string;
  isPassword?: boolean;
  reason?: string;
}

export interface VerifyFillResult {
  ok: boolean;
  fallbackUsed: boolean;
  length: number;
}

export interface ClickProbeResult {
  delivered: boolean;
  defaultPrevented: boolean;
  interceptedBlankHref?: string;
}

export interface FallbackClickResult {
  clicked: boolean;
  defaultPrevented: boolean;
  blankHref?: string;
}

export interface HoverProbeResult {
  delivered: boolean;
}

export interface SelectOptionResult {
  ok: boolean;
  value?: string;
  label?: string;
  reason?: string;
}

export interface ReadPageResult {
  ok?: boolean;
  error?: string;
  url: string;
  title: string;
  text: string;
  length: number;
  truncated: boolean;
  links?: Array<{ text: string; href: string }>;
}

export interface ScrollPageResult {
  scrolledY: number;
  scrollY: number;
  scrollHeight: number;
  clientHeight: number;
  atTop: boolean;
  atBottom: boolean;
  container: string;
}

export interface WaitInPageOptions {
  target?: string;
  text?: string;
  url?: string;
  condition?: string;
  state?: "visible" | "attached" | "hidden" | "detached";
  timeoutMs: number;
}

export interface WaitInPageResult {
  ok: boolean;
  reason?: string;
  matched?: string;
}

export interface WaitSettleResult {
  settled: boolean;
  mutations: number;
  elapsedMs: number;
}

export interface PondPageRuntime {
  v: number;
  snapshot: (options?: number | SnapshotOptions) => SnapshotResult;
  resolveTarget: (
    target: string,
    requireEnabled: boolean,
    shouldScroll: boolean,
    requireStability: boolean,
    checkOcclusion: boolean,
    timeoutMs: number,
    armMode?: "click" | "hover" | "fill" | null,
  ) => Promise<ResolvedTargetBox>;
  armClickProbe: (handleId: number) => boolean;
  readClickProbe: () => ClickProbeResult;
  fallbackClick: (handleId: number) => FallbackClickResult;
  armHoverProbe: (handleId: number) => boolean;
  readHoverProbe: () => HoverProbeResult;
  fallbackHover: (handleId: number) => boolean;
  prepareFill: (handleId: number) => PreparedFillResult;
  verifyOrFallbackFill: (handleId: number, expectedValue: string) => VerifyFillResult;
  selectOption: (target: string, desired: string) => SelectOptionResult;
  readPage: (scope: string, maxChars: number, format: string) => ReadPageResult;
  scrollPage: (opts: {
    target?: string;
    direction?: string;
    delta?: number;
  }) => ScrollPageResult;
  waitInPage: (opts: WaitInPageOptions) => Promise<WaitInPageResult>;
  waitForDomSettle: (quietMs: number, maxWaitMs: number, minTextLen?: number) => Promise<WaitSettleResult>;
  locateElement: (target: string) => Element | null;
}

// Self-contained runtime installed ONCE per isolated execution context.
// Must NOT reference any external module symbols because it is serialized via `.toString()`.
export function installPondPageRuntime(version: number): boolean {
  interface RefEntry {
    el: Element;
    url: string;
    tag: string;
    id: string;
    testId: string;
    role: string;
    label: string;
  }

  interface PondGlobal {
    __pondRt?: PondPageRuntime;
    __pondRefs?: Map<string, Element>;
    __pondRefMeta?: Map<string, RefEntry>;
    __pondRefUrl?: string;
  }

  const g = window as unknown as PondGlobal;
  if (g.__pondRt && g.__pondRt.v === version) {
    return true;
  }

  // ---------- Cached Shadow Root & Same-Origin Iframe Registry ----------
  let treeDirty = true;
  let lastBody: Node | null = document.body;
  let cachedShadows: ShadowRoot[] = [];
  let cachedFrames: Document[] = [];
  const observedRoots = new WeakSet<Node>();
  const activeObservers: MutationObserver[] = [];
  const seenBoxes = new WeakMap<Element, { left: number; top: number; ts: number }>();

  let nextHandleId = 1;
  const targetHandles = new Map<number, Element>();
  const storeHandle = (el: Element): number => {
    const id = nextHandleId++;
    targetHandles.set(id, el);
    if (targetHandles.size > 24) {
      const oldest = targetHandles.keys().next().value;
      if (oldest !== undefined) targetHandles.delete(oldest);
    }
    return id;
  };
  const getHandle = (id: number): Element | null => {
    const el = targetHandles.get(id) ?? null;
    return el && el.isConnected ? el : null;
  };

  const observeRoot = (root: Node): void => {
    if (observedRoots.has(root) || typeof MutationObserver !== "function") return;
    try {
      const obs = new MutationObserver(() => {
        treeDirty = true;
      });
      const targetNode =
        root.nodeType === 9
          ? (root as Document).documentElement || root
          : root;
      obs.observe(targetNode, { childList: true, subtree: true });
      observedRoots.add(root);
      activeObservers.push(obs);
    } catch {
      // Non-fatal in minimal environments
    }
  };
  observeRoot(document);

  const flushObserverDirty = (): void => {
    if (document.body !== lastBody) {
      lastBody = document.body;
      treeDirty = true;
    }
    if (!treeDirty) {
      for (let i = 0; i < activeObservers.length; i += 1) {
        if (activeObservers[i].takeRecords().length > 0) {
          treeDirty = true;
          break;
        }
      }
    }
  };

  const refreshTreeCache = (): void => {
    flushObserverDirty();
    if (!treeDirty) {
      // Verify cached shadow hosts & frames are still connected
      let valid = true;
      for (let i = 0; i < cachedShadows.length; i += 1) {
        if (!cachedShadows[i].host?.isConnected) {
          valid = false;
          break;
        }
      }
      if (valid) {
        for (let i = 0; i < cachedFrames.length; i += 1) {
          try {
            const fe = cachedFrames[i].defaultView?.frameElement;
            if (!fe || !fe.isConnected) {
              valid = false;
              break;
            }
          } catch {
            valid = false;
            break;
          }
        }
      }
      if (valid) return;
    }

    const shadows: ShadowRoot[] = [];
    const frames: Document[] = [];
    const visited = new Set<Node>();

    const scan = (root: Document | ShadowRoot, depth: number): void => {
      if (depth > 8 || visited.has(root)) return;
      visited.add(root);
      observeRoot(root);

      const ownerDoc = root.nodeType === 9 ? (root as Document) : root.ownerDocument || document;
      try {
        const walker = ownerDoc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let cur = walker.nextNode() as Element | null;
        while (cur) {
          if (cur.shadowRoot && !visited.has(cur.shadowRoot)) {
            shadows.push(cur.shadowRoot);
            scan(cur.shadowRoot, depth + 1);
          }
          if (cur.tagName === "IFRAME") {
            try {
              const iframe = cur as HTMLIFrameElement;
              const fdoc = iframe.contentDocument;
              if (fdoc && !visited.has(fdoc)) {
                frames.push(fdoc);
                scan(fdoc, depth + 1);
              }
            } catch {
              // Cross-origin iframe; safely skip
            }
          }
          cur = walker.nextNode() as Element | null;
        }
      } catch {
        // Fallback if TreeWalker fails on detached ShadowRoot
        for (const el of root.querySelectorAll("*")) {
          if (el.shadowRoot && !visited.has(el.shadowRoot)) {
            shadows.push(el.shadowRoot);
            scan(el.shadowRoot, depth + 1);
          }
          if (el.tagName === "IFRAME") {
            try {
              const fdoc = (el as HTMLIFrameElement).contentDocument;
              if (fdoc && !visited.has(fdoc)) {
                frames.push(fdoc);
                scan(fdoc, depth + 1);
              }
            } catch {
              // Cross-origin iframe
            }
          }
        }
      }
    };

    scan(document, 0);
    cachedShadows = shadows;
    cachedFrames = frames;
    treeDirty = false;
  };

  // ---------- Geometry & Visibility Helpers ----------
  const getFrameChainOffset = (
    el: Element,
  ): { dx: number; dy: number; topFrame: Element | null } => {
    if (el.ownerDocument === document) {
      return { dx: 0, dy: 0, topFrame: null };
    }
    let dx = 0;
    let dy = 0;
    let topFrame: Element | null = null;
    let curWin: Window | null = el.ownerDocument?.defaultView ?? null;
    let hops = 0;
    while (curWin && curWin !== window && hops < 8) {
      hops += 1;
      try {
        const frameEl = curWin.frameElement as HTMLElement | null;
        if (!frameEl) break;
        topFrame = frameEl;
        const fr = frameEl.getBoundingClientRect();
        const fs = (frameEl.ownerDocument?.defaultView || window).getComputedStyle(frameEl);
        dx += fr.left + (parseFloat(fs.borderLeftWidth) || 0);
        dy += fr.top + (parseFloat(fs.borderTopWidth) || 0);
        curWin = frameEl.ownerDocument?.defaultView ?? null;
      } catch {
        break;
      }
    }
    return { dx, dy, topFrame };
  };

  const getViewportBox = (el: Element) => {
    const r = el.getBoundingClientRect();
    const { dx, dy, topFrame } = getFrameChainOffset(el);
    return {
      left: r.left + dx,
      top: r.top + dy,
      right: r.right + dx,
      bottom: r.bottom + dy,
      width: r.width,
      height: r.height,
      localCx: r.left + r.width / 2,
      localCy: r.top + r.height / 2,
      cx: r.left + dx + r.width / 2,
      cy: r.top + dy + r.height / 2,
      topFrame,
    };
  };

  const isVisible = (
    el: Element | null,
    viewportOnly: boolean,
    opacityFloor: number,
    rejectSrOnly: boolean,
  ): boolean => {
    if (!el || !el.isConnected) return false;
    const tag = el.tagName.toLowerCase();
    const inputType = tag === "input" ? (el.getAttribute("type") || "").toLowerCase() : "";
    if (tag === "input" && inputType === "hidden") return false;

    // Geometry check first avoids expensive getComputedStyle on display:none / 0-size elements.
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;

    const { dx, dy } = getFrameChainOffset(el);
    const left = r.left + dx;
    const top = r.top + dy;
    const right = r.right + dx;
    const bottom = r.bottom + dy;

    if (viewportOnly) {
      const vh = window.innerHeight || 900;
      const vw = window.innerWidth || 1440;
      if (bottom < 0 || top > vh || right < 0 || left > vw) {
        return false;
      }
    }

    const win = el.ownerDocument?.defaultView || window;
    const style = win.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    ) {
      return false;
    }

    const isCustomStyledInput =
      tag === "input" &&
      (inputType === "checkbox" || inputType === "radio" || inputType === "file") &&
      style.pointerEvents !== "none";

    if (rejectSrOnly && !isCustomStyledInput) {
      const tiny = r.width <= 2 && r.height <= 2;
      if (
        tiny &&
        (style.overflow === "hidden" ||
          style.overflow === "clip" ||
          (style.clip && style.clip !== "auto") ||
          (style.clipPath && style.clipPath !== "none"))
      ) {
        return false;
      }
    }

    if (!isCustomStyledInput && Number(style.opacity || "1") <= opacityFloor) {
      return false;
    }
    return true;
  };

  const isElementDisabled = (el: Element): boolean =>
    Boolean((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true");

  // ---------- Fast Zero-Reflow Text & Label Extraction ----------
  const fastVisibleText = (el: Element, maxLen = 160): string => {
    if (el.childElementCount === 0) {
      return (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, maxLen);
    }
    const parts: string[] = [];
    let len = 0;
    const walk = (node: Node): void => {
      if (len >= maxLen) return;
      if (node.nodeType === 3) {
        const t = (node.nodeValue || "").replace(/\s+/g, " ");
        if (t.trim()) {
          parts.push(t);
          len += t.length;
        }
        return;
      }
      if (node.nodeType !== 1) return;
      const elem = node as Element;
      const tname = elem.tagName;
      if (
        tname === "SCRIPT" ||
        tname === "STYLE" ||
        tname === "NOSCRIPT" ||
        tname === "TEMPLATE" ||
        tname === "SVG"
      ) {
        return;
      }
      if (
        (elem as HTMLElement).hidden ||
        elem.getAttribute("aria-hidden") === "true" ||
        (elem as HTMLElement).style?.display === "none"
      ) {
        return;
      }
      for (let child = elem.firstChild; child; child = child.nextSibling) {
        walk(child);
        if (len >= maxLen) break;
      }
    };
    walk(el);
    return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, maxLen);
  };

  const resolveAssociatedLabel = (el: Element): string => {
    const labels = (el as HTMLInputElement).labels;
    if (labels && labels.length > 0) {
      const parts: string[] = [];
      for (let i = 0; i < labels.length; i += 1) {
        const lbl = labels[i];
        const clonedParts: string[] = [];
        for (let c = lbl.firstChild; c; c = c.nextSibling) {
          if (c === el) continue;
          if (c.nodeType === 3) {
            const s = (c.nodeValue || "").trim();
            if (s) clonedParts.push(s);
          } else if (c.nodeType === 1) {
            const ce = c as Element;
            if (ce.tagName === "INPUT" || ce.tagName === "SELECT" || ce.tagName === "TEXTAREA") {
              continue;
            }
            const s = fastVisibleText(ce, 80);
            if (s) clonedParts.push(s);
          }
        }
        const joined = clonedParts.join(" ").replace(/\s+/g, " ").trim();
        if (joined) parts.push(joined);
      }
      if (parts.length > 0) return parts.join(" ").slice(0, 80);
    }
    return "";
  };

  const resolveLabel = (el: Element, tag: string, inputType: string): string => {
    const ariaLabel = (el.getAttribute("aria-label") || "").trim();
    if (ariaLabel) return ariaLabel.replace(/\s+/g, " ").slice(0, 80);

    const labelledBy = (el.getAttribute("aria-labelledby") || "").trim();
    if (labelledBy) {
      const rootNode = el.getRootNode() as Document | ShadowRoot;
      const ownerDoc = el.ownerDocument || document;
      const parts: string[] = [];
      for (const id of labelledBy.split(/\s+/)) {
        const refEl =
          (rootNode && "getElementById" in rootNode ? rootNode.getElementById(id) : null) ||
          ownerDoc.getElementById(id);
        const t = refEl ? fastVisibleText(refEl, 80) : "";
        if (t) parts.push(t);
      }
      if (parts.length > 0) return parts.join(" ").replace(/\s+/g, " ").slice(0, 80);
    }

    if (tag === "input" || tag === "textarea" || tag === "select") {
      const assoc = resolveAssociatedLabel(el);
      if (assoc) return assoc;
    }

    const placeholder = (el.getAttribute("placeholder") || "").trim();
    if (placeholder) return placeholder.replace(/\s+/g, " ").slice(0, 80);

    if (tag !== "input" && tag !== "select" && tag !== "textarea") {
      const rawText = fastVisibleText(el, 80);
      if (rawText) return rawText;
    }

    const titleAttr = (el.getAttribute("title") || "").trim();
    if (titleAttr) return titleAttr.replace(/\s+/g, " ").slice(0, 80);

    const imgAlt = (el.querySelector("img[alt]")?.getAttribute("alt") || "").trim();
    if (imgAlt) return imgAlt.replace(/\s+/g, " ").slice(0, 80);

    const svgTitle = (el.querySelector("svg title")?.textContent || "").trim();
    if (svgTitle) return svgTitle.replace(/\s+/g, " ").slice(0, 80);

    if (tag === "a") {
      const href = (el.getAttribute("href") || "").trim();
      if (href && href !== "#" && !href.startsWith("javascript:")) {
        try {
          const baseHref = el.ownerDocument?.location?.href || window.location.href;
          const parsed = new URL(href, baseHref);
          const seg = parsed.pathname.split("/").filter(Boolean).pop();
          return seg ? `/${seg}` : parsed.host || href.slice(0, 40);
        } catch {
          return href.slice(0, 40);
        }
      }
    }

    const nameAttr = (el.getAttribute("name") || "").trim();
    if (nameAttr) return nameAttr;

    const testId = (el.getAttribute("data-testid") || "").trim();
    if (testId) return testId.slice(0, 60);

    return inputType || tag;
  };

  // ---------- Deep Querying (Main-Doc Fast Path + Cached Shadow/Frame) ----------
  const queryInRoot = (root: Document | ShadowRoot | Element, sel: string): Element[] => {
    try {
      return Array.from(root.querySelectorAll(sel));
    } catch {
      return [];
    }
  };

  const queryAllDeep = (
    sel: string,
    scopeRoot?: Document | ShadowRoot | Element,
  ): Element[] => {
    const results: Element[] = [];
    const seen = new Set<Element>();
    const addMatches = (root: Document | ShadowRoot | Element): void => {
      try {
        const list = root.querySelectorAll(sel);
        for (let i = 0; i < list.length; i += 1) {
          const m = list[i];
          if (!seen.has(m)) {
            seen.add(m);
            results.push(m);
          }
        }
      } catch {
        // invalid selector on this root
      }
    };

    if (scopeRoot && scopeRoot !== document) {
      addMatches(scopeRoot);
      const visited = new Set<Node>([scopeRoot]);
      const walkSub = (node: Document | ShadowRoot | Element, depth: number): void => {
        if (depth > 8) return;
        const doc = node.nodeType === 9 ? (node as Document) : node.ownerDocument || document;
        try {
          const tw = doc.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
          let cur = tw.nextNode() as Element | null;
          while (cur) {
            if (cur.shadowRoot && !visited.has(cur.shadowRoot)) {
              visited.add(cur.shadowRoot);
              addMatches(cur.shadowRoot);
              walkSub(cur.shadowRoot, depth + 1);
            }
            if (cur.tagName === "IFRAME") {
              try {
                const iframe = cur as HTMLIFrameElement;
                const fdoc = iframe.contentDocument;
                if (fdoc && !visited.has(fdoc)) {
                  const r = iframe.getBoundingClientRect();
                  if (r.width > 0 && r.height > 0) {
                    visited.add(fdoc);
                    addMatches(fdoc);
                    walkSub(fdoc, depth + 1);
                  }
                }
              } catch {
                // cross-origin
              }
            }
            cur = tw.nextNode() as Element | null;
          }
        } catch {
          // ignore
        }
      };
      walkSub(scopeRoot, 0);
      return results;
    }

    addMatches(document);
    refreshTreeCache();
    for (let i = 0; i < cachedShadows.length; i += 1) {
      addMatches(cachedShadows[i]);
    }
    for (let i = 0; i < cachedFrames.length; i += 1) {
      const fdoc = cachedFrames[i];
      try {
        const fe = fdoc.defaultView?.frameElement as HTMLElement | null;
        if (fe) {
          const r = fe.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
        }
        addMatches(fdoc);
      } catch {
        // ignore detached frame
      }
    }
    return results;
  };

  const queryFirstDeep = (sel: string): Element | null => {
    try {
      const direct = document.querySelector(sel);
      if (direct) return direct;
    } catch {
      // invalid selector
    }
    refreshTreeCache();
    for (let i = 0; i < cachedShadows.length; i += 1) {
      try {
        const hit = cachedShadows[i].querySelector(sel);
        if (hit) return hit;
      } catch {
        // ignore
      }
    }
    for (let i = 0; i < cachedFrames.length; i += 1) {
      try {
        const hit = cachedFrames[i].querySelector(sel);
        if (hit) return hit;
      } catch {
        // ignore
      }
    }
    return null;
  };

  const splitSelectors = (sel: string): string[] => {
    const out: string[] = [];
    let cur = "";
    let depth = 0;
    let quote: string | null = null;
    for (let i = 0; i < sel.length; i += 1) {
      const ch = sel[i];
      if (quote) {
        cur += ch;
        if (ch === "\\" && i + 1 < sel.length) {
          cur += sel[++i];
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === "(" || ch === "[") {
        depth += 1;
        cur += ch;
      } else if (ch === ")" || ch === "]") {
        depth = Math.max(0, depth - 1);
        cur += ch;
      } else if (ch === "," && depth === 0) {
        if (cur.trim()) out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };

  const INTERACTIVE_TAGS = new Set(["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA", "SUMMARY", "LABEL"]);
  const INTERACTIVE_ROLES = new Set([
    "button",
    "link",
    "tab",
    "menuitem",
    "option",
    "checkbox",
    "radio",
    "switch",
    "treeitem",
    "textbox",
    "searchbox",
    "combobox",
  ]);

  const elementDepth = (el: Element): number => {
    let d = 0;
    let cur: Node | null = el.parentNode;
    while (cur && d < 64) {
      d += 1;
      cur = cur.parentNode;
    }
    return d;
  };

  // Ranks candidates so text= / :has-text() always picks the innermost, most specific interactive element
  // rather than an outer page wrapper <div id="app">.
  const pickBestTextMatch = (candidates: Element[], needle: string, preferInteractive: boolean): Element | null => {
    const needleLow = needle.toLowerCase();
    const matched: Array<{ el: Element; tier: number; interactive: number; textLen: number; depth: number }> = [];

    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i];
      if (!isVisible(cand, false, 0.05, false)) continue;
      const txt = fastVisibleText(cand, 400);
      if (!txt) continue;
      let tier = 0;
      if (txt === needle) tier = 4;
      else if (txt.toLowerCase() === needleLow) tier = 3;
      else if (txt.includes(needle)) tier = 2;
      else if (txt.toLowerCase().includes(needleLow)) tier = 1;
      if (tier === 0) continue;

      const role = (cand.getAttribute("role") || "").toLowerCase();
      const interactive =
        INTERACTIVE_TAGS.has(cand.tagName) || INTERACTIVE_ROLES.has(role) ? 1 : 0;
      matched.push({
        el: cand,
        tier,
        interactive,
        textLen: txt.length,
        depth: elementDepth(cand),
      });
    }

    if (matched.length === 0) return null;
    if (matched.length === 1) return matched[0].el;

    // Eliminate outer ancestors whenever a more specific matching descendant exists.
    const leafMatches = matched.filter(
      (a) => !matched.some((b) => b.el !== a.el && a.el.contains(b.el) && b.tier >= a.tier - 1),
    );
    const pool = leafMatches.length > 0 ? leafMatches : matched;

    pool.sort((a, b) => {
      if (b.tier !== a.tier) return b.tier - a.tier;
      if (preferInteractive && b.interactive !== a.interactive) return b.interactive - a.interactive;
      if (a.textLen !== b.textLen) return a.textLen - b.textLen;
      return b.depth - a.depth;
    });
    return pool[0].el;
  };

  // Same-URL recovery when React/Vue re-mounts an element between snapshot and click.
  const tryRecoverRef = (meta: RefEntry): Element | null => {
    if (meta.url !== window.location.href) return null;
    if (meta.id) {
      const byId = document.getElementById(meta.id);
      if (byId && isVisible(byId, false, 0.05, false)) return byId;
    }
    if (meta.testId) {
      const esc = meta.testId.replace(/["\\]/g, "\\$&");
      const matches = queryAllDeep(`[data-testid="${esc}"]`).filter((e) =>
        isVisible(e, false, 0.05, false),
      );
      if (matches.length === 1) return matches[0];
    }
    if (meta.label && meta.tag) {
      const cands = queryAllDeep(meta.tag).filter((e) => {
        if (!isVisible(e, false, 0.05, false)) return false;
        const role = e.getAttribute("role") || e.tagName.toLowerCase();
        if (role !== meta.role) return false;
        const inputType = e.tagName === "INPUT" ? (e.getAttribute("type") || "").toLowerCase() : "";
        return resolveLabel(e, e.tagName.toLowerCase(), inputType) === meta.label;
      });
      if (cands.length === 1) return cands[0];
    }
    return null;
  };

  const findOnce = (
    target: string,
    requireVisible = true,
  ): { el: Element | null; reason?: string } => {
    if (!target || !target.trim()) {
      return { el: null, reason: "Empty target selector" };
    }
    if (target.startsWith("@e")) {
      const mapped = g.__pondRefs?.get(target) ?? null;
      if (!mapped || !mapped.isConnected) {
        if (g.__pondRefUrl && g.__pondRefUrl !== window.location.href) {
          return {
            el: null,
            reason: `Ref ${target} is stale after navigation; run snapshot again`,
          };
        }
        const meta = g.__pondRefMeta?.get(target);
        if (meta) {
          const recovered = tryRecoverRef(meta);
          if (recovered) {
            g.__pondRefs?.set(target, recovered);
            return { el: recovered };
          }
        }
        return {
          el: null,
          reason: `Ref ${target} not found or detached; run snapshot again`,
        };
      }
      if (!requireVisible) return { el: mapped };
      return isVisible(mapped, false, 0.05, false)
        ? { el: mapped }
        : { el: null, reason: `Ref ${target} is not visible` };
    }

    const parts = splitSelectors(target);
    for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
      const part = parts[pIdx];
      const hasTextMatch = part.match(/^(.*):has-text\((["'])(.*?)\2\)$/);
      if (hasTextMatch) {
        const baseSel = hasTextMatch[1].trim() || "*";
        const needle = hasTextMatch[3];
        // Main-document fast path first
        const mainCands = queryInRoot(document, baseSel);
        const mainBest = pickBestTextMatch(mainCands, needle, baseSel === "*");
        if (mainBest) return { el: mainBest };
        const deepBest = pickBestTextMatch(queryAllDeep(baseSel), needle, baseSel === "*");
        if (deepBest) return { el: deepBest };
        continue;
      }
      if (part.startsWith("text=")) {
        const needle = part.slice(5);
        const interactiveSel =
          'button, a, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], label, summary';
        const mainInter = pickBestTextMatch(queryInRoot(document, interactiveSel), needle, true);
        if (mainInter) return { el: mainInter };

        const broadSel = `${interactiveSel}, span, div, p, li, h1, h2, h3, h4, h5, h6, td, th`;
        const mainBroad = pickBestTextMatch(queryInRoot(document, broadSel), needle, true);
        if (mainBroad) return { el: mainBroad };

        const deepBroad = pickBestTextMatch(queryAllDeep(broadSel), needle, true);
        if (deepBroad) return { el: deepBroad };
        continue;
      }

      // Standard CSS selector — check main document FIRST (0.05ms fast path!)
      const mainList = queryInRoot(document, part);
      for (let i = 0; i < mainList.length; i += 1) {
        const cand = mainList[i];
        if (!requireVisible || isVisible(cand, false, 0.05, false)) {
          return { el: cand };
        }
      }
      // Only pierce Shadow DOM & iframes if main document had no visible match
      const deepList = queryAllDeep(part);
      for (let i = 0; i < deepList.length; i += 1) {
        const cand = deepList[i];
        if (!requireVisible || isVisible(cand, false, 0.05, false)) {
          return { el: cand };
        }
      }
    }
    return { el: null, reason: `Element not found or not visible: ${target}` };
  };

  // ---------- Multi-Point Shadow & Iframe Aware Hit Testing ----------
  const describeElement = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : "";
    const cls =
      typeof el.className === "string" && el.className.trim()
        ? `.${el.className.trim().split(/\s+/).slice(0, 2).join(".")}`
        : "";
    return `${tag}${id}${cls}`;
  };

  const getDeepestHitAtPoint = (
    ownerDoc: Document,
    localX: number,
    localY: number,
  ): Element | null => {
    let hit: Element | null =
      typeof ownerDoc.elementFromPoint === "function"
        ? ownerDoc.elementFromPoint(localX, localY)
        : null;
    let hops = 0;
    while (hit && hit.shadowRoot && hops < 8) {
      hops += 1;
      const sr = hit.shadowRoot;
      const inner =
        typeof sr.elementFromPoint === "function" ? sr.elementFromPoint(localX, localY) : null;
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };

  const isHitAllowedForElement = (hit: Element | null, el: Element): boolean => {
    if (!hit) return true;
    if (hit === el || el.contains(hit)) return true;

    const labels = (el as HTMLInputElement).labels;
    if (labels) {
      for (let i = 0; i < labels.length; i += 1) {
        const lbl = labels[i];
        if (lbl === hit || lbl.contains(hit)) return true;
      }
    }

    // Custom opacity:0 checkbox/radio/file inputs often sit inside a styled wrapper/label.
    const tag = el.tagName.toLowerCase();
    const inputType = tag === "input" ? (el.getAttribute("type") || "").toLowerCase() : "";
    if (tag === "input" && (inputType === "checkbox" || inputType === "radio" || inputType === "file")) {
      if (hit.contains(el)) return true;
      const hitLabel = hit.closest("label");
      if (hitLabel && (hitLabel.contains(el) || (hitLabel as HTMLLabelElement).control === el)) {
        return true;
      }
    }

    // Allow hit on an ancestor wrapper ONLY if hit is inside el's own composed label/button
    // or if el is directly inside a shadow host that receives hit from outer document.
    const root = el.getRootNode() as ShadowRoot;
    if (root && root.host) {
      if (hit === root.host || hit.contains(root.host)) return true;
    }
    if (hit.contains(el)) {
      // Check if el actually lives in elementsFromPoint stack (e.g. pointer-events:none child / padding)
      const ownerDoc = el.ownerDocument || document;
      if (typeof ownerDoc.elementsFromPoint !== "function") return true;
    }
    return false;
  };

  const findClickablePoint = (
    el: Element,
    checkOcclusion: boolean,
  ): { x: number; y: number; blocker: string | null } => {
    const { dx, dy, topFrame } = getFrameChainOffset(el);
    let rects: DOMRect[] = [];
    if (typeof el.getClientRects === "function") {
      const raw = el.getClientRects();
      for (let i = 0; i < raw.length; i += 1) {
        if (raw[i].width >= 1 && raw[i].height >= 1) rects.push(raw[i]);
      }
    }
    const bbox = el.getBoundingClientRect();
    const targetRect = rects.length > 0 ? rects[0] : bbox;
    const center = {
      localX: targetRect.left + targetRect.width / 2,
      localY: targetRect.top + targetRect.height / 2,
    };

    if (!checkOcclusion) {
      return { x: center.localX + dx, y: center.localY + dy, blocker: null };
    }

    const ownerDoc = el.ownerDocument || document;
    const candidateFractions: Array<[number, number]> = [
      [0.5, 0.5],
      [0.25, 0.5],
      [0.75, 0.5],
      [0.5, 0.25],
      [0.5, 0.75],
    ];

    let firstBlocker: string | null = null;
    for (let i = 0; i < candidateFractions.length; i += 1) {
      const [fx, fy] = candidateFractions[i];
      const lx = targetRect.left + targetRect.width * fx;
      const ly = targetRect.top + targetRect.height * fy;
      const tx = lx + dx;
      const ty = ly + dy;

      const deepHit = getDeepestHitAtPoint(ownerDoc, lx, ly);
      let blocker: string | null = null;
      if (!isHitAllowedForElement(deepHit, el)) {
        blocker = deepHit ? describeElement(deepHit) : "unknown";
      }

      if (!blocker && topFrame) {
        const topHit =
          typeof document.elementFromPoint === "function"
            ? document.elementFromPoint(tx, ty)
            : null;
        if (
          topHit &&
          topHit !== topFrame &&
          !topFrame.contains(topHit) &&
          !topHit.contains(topFrame)
        ) {
          blocker = describeElement(topHit);
        }
      }

      if (!blocker) {
        return { x: tx, y: ty, blocker: null };
      }
      if (!firstBlocker) firstBlocker = blocker;
    }

    return {
      x: center.localX + dx,
      y: center.localY + dy,
      blocker: firstBlocker,
    };
  };

  // ---------- Snapshot ----------
  const SNAPSHOT_SELECTOR = [
    "button",
    "a[href]",
    "input",
    "textarea",
    "select",
    "summary",
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="radio"]',
    '[role="menuitem"]',
    '[role="option"]',
    '[role="textbox"]',
    '[role="searchbox"]',
    '[role="combobox"]',
    '[role="checkbox"]',
    '[role="switch"]',
    '[role="treeitem"]',
    '[contenteditable]:not([contenteditable="false"])',
  ].join(", ");

  const snapshot = (options: number | SnapshotOptions = 120): SnapshotResult => {
    const opts: SnapshotOptions =
      typeof options === "number" ? { maxElements: options } : options || {};
    const maxElements = Math.max(1, Math.min(opts.maxElements ?? 120, 400));
    const viewportOnly = Boolean(opts.viewportOnly);
    const scope = (opts.scope || "").trim();

    const refMap = new Map<string, Element>();
    const refMeta = new Map<string, RefEntry>();
    g.__pondRefs = refMap;
    g.__pondRefMeta = refMeta;
    g.__pondRefUrl = window.location.href;

    let root: Document | Element = document;
    if (scope) {
      const scoped = queryFirstDeep(scope);
      if (scoped) root = scoped;
    }

    // Fast path: collect main-root matches first; only pierce Shadow DOM & iframes if we still have room
    // below maxElements (avoids scanning 5,000+ DOM nodes on huge feeds when main doc already fills cap).
    const initialMatches = queryInRoot(root, SNAPSHOT_SELECTOR);
    const elements: SnapshotElementInfo[] = [];
    const lines: string[] = [];
    const visitedEls = new Set<Element>();
    let idx = 1;
    let totalVisible = 0;
    let truncated = false;
    let remainingCandidates = 0;
    const nowTs = Date.now();

    const processBatch = (batch: Element[]): boolean => {
      for (let i = 0; i < batch.length; i += 1) {
        const el = batch[i];
        if (visitedEls.has(el)) continue;
        visitedEls.add(el);
        if (!isVisible(el, viewportOnly, 0.02, true)) continue;

        if (elements.length >= maxElements) {
          truncated = true;
          remainingCandidates += batch.length - i;
          return true;
        }

        totalVisible += 1;
        const tag = el.tagName.toLowerCase();
        const inputType = tag === "input" ? (el.getAttribute("type") || "").toLowerCase() : "";
        const role = el.getAttribute("role") || tag;
        const isPassword =
          inputType === "password" ||
          (el.getAttribute("autocomplete") || "").toLowerCase().includes("one-time-code");

        const hints: string[] = [];
        if (tag === "input" || tag === "textarea") {
          if (inputType === "checkbox" || inputType === "radio") {
            if ((el as HTMLInputElement).checked) hints.push("[checked]");
          } else if (inputType === "file") {
            hints.push("[file]");
          } else {
            const val = (el as HTMLInputElement).value || "";
            if (val) {
              hints.push(isPassword ? "[masked]" : `value="${val.slice(0, 40).replace(/"/g, '\\"')}"`);
            }
          }
        } else if (tag === "select") {
          const selEl = el as HTMLSelectElement;
          const curText = selEl.selectedOptions?.[0]?.textContent?.trim() || selEl.value || "";
          hints.push(`value="${curText.slice(0, 32).replace(/"/g, '\\"')}" (${selEl.options.length} options)`);
        } else {
          const ariaChecked = el.getAttribute("aria-checked");
          if (ariaChecked === "true") hints.push("[checked]");
        }

        const ariaExpanded = el.getAttribute("aria-expanded");
        if (ariaExpanded === "true") hints.push("[expanded]");
        else if (ariaExpanded === "false") hints.push("[collapsed]");

        if (el.getAttribute("aria-selected") === "true") hints.push("[selected]");
        if ((el as HTMLInputElement).required || el.getAttribute("aria-required") === "true") {
          hints.push("[required]");
        }

        const inFrame = el.ownerDocument !== document;
        const label = resolveLabel(el, tag, inputType);
        const disabled = isElementDisabled(el);
        const ref = `@e${idx++}`;
        refMap.set(ref, el);
        refMeta.set(ref, {
          el,
          url: window.location.href,
          tag,
          id: el.id || "",
          testId: el.getAttribute("data-testid") || "",
          role,
          label,
        });

        const rect = el.getBoundingClientRect();
        const prevSeen = seenBoxes.get(el);
        if (
          !prevSeen ||
          Math.abs(prevSeen.left - rect.left) > 2 ||
          Math.abs(prevSeen.top - rect.top) > 2
        ) {
          seenBoxes.set(el, { left: rect.left, top: rect.top, ts: nowTs });
        }

        const hintStr = hints.length > 0 ? ` ${hints.join(" ")}` : "";
        const frameFlag = inFrame ? " [frame]" : "";
        const disabledFlag = disabled ? " (disabled)" : "";
        lines.push(
          `${ref} ${role} "${label.replace(/"/g, '\\"')}"${hintStr}${frameFlag}${disabledFlag}`,
        );
        const info: SnapshotElementInfo = {
          ref,
          tag,
          role,
          label,
          disabled,
          ...(inFrame ? { inFrame: true } : {}),
        };
        elements.push(info);
      }
      return false;
    };

    const hitCapInMain = processBatch(initialMatches);
    if (!hitCapInMain) {
      const deepMatches = queryAllDeep(SNAPSHOT_SELECTOR, root);
      processBatch(deepMatches);
    }

    return {
      url: window.location.href,
      title: document.title,
      lines,
      elements,
      truncated,
      ...(truncated ? { remainingCandidates } : { totalVisible }),
    };
  };

  // ---------- Event-Driven Wait Primitive ----------
  const waitForDomOrTick = (maxMs: number): Promise<void> =>
    new Promise((resolve) => {
      if (maxMs <= 0) {
        resolve();
        return;
      }
      let settled = false;
      let obs: MutationObserver | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (obs) obs.disconnect();
        resolve();
      };
      const timer = setTimeout(finish, maxMs);
      if (typeof MutationObserver === "function") {
        try {
          obs = new MutationObserver(() => {
            treeDirty = true;
            finish();
          });
          obs.observe(document.documentElement || document, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["style", "class", "hidden", "disabled", "aria-disabled", "aria-hidden"],
          });
        } catch {
          // fallback to timer only
        }
      }
    });

  // ---------- Target Resolution with Smart Stability & Occlusion ----------
  const scrollIfOffscreen = (el: Element): boolean => {
    const box = getViewportBox(el);
    const vh = window.innerHeight || 900;
    const vw = window.innerWidth || 1440;
    const outside = box.bottom <= 4 || box.top >= vh - 4 || box.right <= 4 || box.left >= vw - 4;
    if (outside) {
      el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      if (box.topFrame) {
        box.topFrame.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      }
      return true;
    }
    return false;
  };

  const getBlankHref = (node: Element): string | undefined => {
    const anchor = node.closest("a[href]") as HTMLAnchorElement | null;
    if (!anchor || !anchor.target) return undefined;
    if (["_self", "_parent", "_top"].includes(anchor.target.toLowerCase())) return undefined;
    return /^https?:\/\//i.test(anchor.href || "") ? anchor.href : undefined;
  };

  const isClickableNavElement = (node: Element): boolean => {
    const tag = node.tagName.toLowerCase();
    if (tag === "a" || tag === "button") return true;
    if (node.closest("a[href]")) return true;
    const role = (node.getAttribute("role") || "").toLowerCase();
    return role === "link" || role === "button";
  };

  const resolveTarget = async (
    target: string,
    requireEnabled: boolean,
    shouldScroll: boolean,
    requireStability: boolean,
    checkOcclusion: boolean,
    timeoutMs: number,
    armMode?: "click" | "hover" | "fill" | null,
  ): Promise<ResolvedTargetBox> => {
    const finalize = (el: Element, x: number, y: number, disabled: boolean): ResolvedTargetBox => {
      const handleId = storeHandle(el);
      let fillPrep: PreparedFillResult | undefined;
      if (armMode === "click") armClickProbe(handleId);
      else if (armMode === "hover") armHoverProbe(handleId);
      else if (armMode === "fill") fillPrep = prepareFill(handleId);
      return {
        found: true,
        handleId,
        disabled,
        tag: el.tagName.toLowerCase(),
        x,
        y,
        isClickableNav: isClickableNavElement(el),
        blankHref: getBlankHref(el),
        ...(fillPrep ? { fillPrep } : {}),
      };
    };

    const deadline = Date.now() + Math.max(0, timeoutMs);
    let lastReason = `Element not found or not visible: ${target}`;
    let centeredForOcclusion = false;

    while (true) {
      const { el, reason } = findOnce(target, true);
      if (reason) lastReason = reason;

      if (el) {
        const disabled = isElementDisabled(el);
        if (requireEnabled && disabled) {
          lastReason = `Element is disabled: ${target}`;
        } else {
          const didScroll = shouldScroll ? scrollIfOffscreen(el) : false;

          let hit = findClickablePoint(el, checkOcclusion);
          if (hit.blocker && shouldScroll && !centeredForOcclusion) {
            centeredForOcclusion = true;
            el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
            await new Promise((r) => setTimeout(r, 30));
            hit = findClickablePoint(el, checkOcclusion);
          }

          if (hit.blocker) {
            lastReason = `Element '${target}' is obscured by ${hit.blocker} (pass force=true to override)`;
          } else {
            const b1 = el.getBoundingClientRect();
            const now = Date.now();
            const prev = seenBoxes.get(el);
            const alreadySettled =
              !didScroll &&
              !centeredForOcclusion &&
              prev !== undefined &&
              Math.abs(prev.left - b1.left) <= 2 &&
              Math.abs(prev.top - b1.top) <= 2 &&
              now - prev.ts >= 50;

            if (!requireStability || alreadySettled) {
              if (!prev || Math.abs(prev.left - b1.left) > 2 || Math.abs(prev.top - b1.top) > 2) {
                seenBoxes.set(el, { left: b1.left, top: b1.top, ts: now });
              }
              return finalize(el, hit.x, hit.y, disabled);
            }

            // Element is new or just moved — verify two frames 45ms apart match.
            seenBoxes.set(el, { left: b1.left, top: b1.top, ts: now });
            await new Promise((r) => setTimeout(r, 45));
            if (isVisible(el, false, 0.05, false)) {
              const b2 = el.getBoundingClientRect();
              if (Math.abs(b2.left - b1.left) <= 2 && Math.abs(b2.top - b1.top) <= 2) {
                const hitAfter = findClickablePoint(el, checkOcclusion);
                if (!hitAfter.blocker) {
                  seenBoxes.set(el, { left: b2.left, top: b2.top, ts: now });
                  return finalize(el, hitAfter.x, hitAfter.y, disabled);
                }
                lastReason = `Element '${target}' is obscured by ${hitAfter.blocker} (pass force=true to override)`;
              } else {
                // Moved! Loop tightly to catch exact settle instant.
                seenBoxes.set(el, { left: b2.left, top: b2.top, ts: Date.now() });
                if (Date.now() < deadline) {
                  await new Promise((r) => setTimeout(r, 30));
                  continue;
                }
              }
            }
          }
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { found: false, obscured: lastReason.includes("obscured"), reason: lastReason };
      }
      await waitForDomOrTick(Math.min(120, remaining));
    }
  };

  // ---------- Click & Hover Delivery Probes (Eliminates 600ms Compositor Warmup Tax!) ----------
  let activeClickProbe: {
    delivered: boolean;
    defaultPrevented: boolean;
    interceptedBlankHref: string;
    cleanup: () => void;
  } | null = null;

  const armClickProbe = (handleId: number): boolean => {
    if (activeClickProbe) {
      activeClickProbe.cleanup();
      activeClickProbe = null;
    }
    const el = getHandle(handleId);
    if (!el) return false;
    const ownerDoc = el.ownerDocument || document;
    const ownerWin = ownerDoc.defaultView || window;
    const anchor = el.closest("a[href]") as HTMLAnchorElement | null;
    const blankHref = getBlankHref(el);

    const state = { delivered: false, defaultPrevented: false, interceptedBlankHref: "" };
    const onPointerOrMouse = () => {
      state.delivered = true;
    };
    const onClickCapture = () => {
      state.delivered = true;
    };
    const onWinClickBubble = (ev: Event) => {
      if (ev.defaultPrevented) {
        state.defaultPrevented = true;
        return;
      }
      if (
        blankHref &&
        anchor &&
        ev.target &&
        (ev.target === anchor || anchor.contains(ev.target as Node))
      ) {
        // Suppress Chromium's focus-stealing NEW_FOREGROUND_TAB default navigation;
        // Pond opens the URL silently via chrome.tabs.create({ active: false }) inside the collapsed group.
        ev.preventDefault();
        state.interceptedBlankHref = blankHref;
      }
    };

    ownerDoc.addEventListener("pointerdown", onPointerOrMouse, true);
    ownerDoc.addEventListener("mousedown", onPointerOrMouse, true);
    ownerDoc.addEventListener("click", onClickCapture, true);
    ownerWin.addEventListener("click", onWinClickBubble, false);

    activeClickProbe = {
      get delivered() {
        return state.delivered;
      },
      get defaultPrevented() {
        return state.defaultPrevented;
      },
      get interceptedBlankHref() {
        return state.interceptedBlankHref;
      },
      cleanup: () => {
        ownerDoc.removeEventListener("pointerdown", onPointerOrMouse, true);
        ownerDoc.removeEventListener("mousedown", onPointerOrMouse, true);
        ownerDoc.removeEventListener("click", onClickCapture, true);
        ownerWin.removeEventListener("click", onWinClickBubble, false);
      },
    };
    return true;
  };

  const readClickProbe = (): ClickProbeResult => {
    if (!activeClickProbe) return { delivered: false, defaultPrevented: false };
    const res: ClickProbeResult = {
      delivered: activeClickProbe.delivered,
      defaultPrevented: activeClickProbe.defaultPrevented,
      ...(activeClickProbe.interceptedBlankHref
        ? { interceptedBlankHref: activeClickProbe.interceptedBlankHref }
        : {}),
    };
    activeClickProbe.cleanup();
    activeClickProbe = null;
    return res;
  };

  const fallbackClick = (handleId: number): FallbackClickResult => {
    const el = getHandle(handleId);
    if (!el || el.nodeType !== 1) {
      return { clicked: false, defaultPrevented: false };
    }
    const htmlEl = el as HTMLElement;
    const ownerDoc = el.ownerDocument || document;
    const ownerWin = ownerDoc.defaultView || window;
    const anchor = el.closest("a[href]") as HTMLAnchorElement | null;
    const blankHref = getBlankHref(el);
    let prevented = false;
    let interceptedHref = "";
    const onWinClickBubble = (ev: Event) => {
      if (ev.defaultPrevented) {
        prevented = true;
        return;
      }
      if (
        blankHref &&
        anchor &&
        ev.target &&
        (ev.target === anchor || anchor.contains(ev.target as Node))
      ) {
        ev.preventDefault();
        interceptedHref = blankHref;
      }
    };
    ownerWin.addEventListener("click", onWinClickBubble, false);
    try {
      if (typeof htmlEl.focus === "function") {
        try {
          htmlEl.focus({ preventScroll: true });
        } catch {
          htmlEl.focus();
        }
      }
      if (typeof htmlEl.click === "function") {
        htmlEl.click();
      } else {
        el.dispatchEvent(
          new ownerWin.MouseEvent("click", { bubbles: true, cancelable: true, composed: true }),
        );
      }
    } finally {
      ownerWin.removeEventListener("click", onWinClickBubble, false);
    }
    return {
      clicked: true,
      defaultPrevented: prevented,
      ...(interceptedHref && !prevented ? { blankHref: interceptedHref } : blankHref && !prevented ? { blankHref } : {}),
    };
  };

  let activeHoverProbe: { delivered: boolean; cleanup: () => void } | null = null;

  const armHoverProbe = (handleId: number): boolean => {
    if (activeHoverProbe) {
      activeHoverProbe.cleanup();
      activeHoverProbe = null;
    }
    const el = getHandle(handleId);
    if (!el) return false;
    const ownerDoc = el.ownerDocument || document;
    let delivered = false;
    const onMove = () => {
      delivered = true;
    };
    ownerDoc.addEventListener("mousemove", onMove, true);
    ownerDoc.addEventListener("pointermove", onMove, true);
    el.addEventListener("mouseenter", onMove, true);
    activeHoverProbe = {
      get delivered() {
        return delivered;
      },
      cleanup: () => {
        ownerDoc.removeEventListener("mousemove", onMove, true);
        ownerDoc.removeEventListener("pointermove", onMove, true);
        el.removeEventListener("mouseenter", onMove, true);
      },
    };
    return true;
  };

  const readHoverProbe = (): HoverProbeResult => {
    if (!activeHoverProbe) return { delivered: false };
    const delivered = activeHoverProbe.delivered;
    activeHoverProbe.cleanup();
    activeHoverProbe = null;
    return { delivered };
  };

  const fallbackHover = (handleId: number): boolean => {
    const el = getHandle(handleId);
    if (!el || el.nodeType !== 1) return false;
    const win = el.ownerDocument?.defaultView || window;
    const box = getViewportBox(el);
    const common = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: box.localCx,
      clientY: box.localCy,
    };
    // Dispatch mouseover/mousemove on el, plus mouseenter along ancestor chain (mouseenter does not bubble!)
    const chain: Element[] = [];
    let cur: Element | null = el;
    while (cur && chain.length < 16) {
      chain.push(cur);
      cur = cur.parentElement;
    }
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      try {
        chain[i].dispatchEvent(new win.PointerEvent("pointerenter", { ...common, bubbles: false }));
      } catch {
        // ignore if PointerEvent unavailable
      }
      chain[i].dispatchEvent(new win.MouseEvent("mouseenter", { ...common, bubbles: false }));
    }
    el.dispatchEvent(new win.MouseEvent("mouseover", common));
    el.dispatchEvent(new win.MouseEvent("mousemove", common));
    return true;
  };

  // ---------- Unified Fill (Single Target Handle + Verification + React/Vue Fallback) ----------
  const prepareFill = (handleId: number): PreparedFillResult => {
    const el = getHandle(handleId);
    if (!el || el.nodeType !== 1) {
      return {
        ok: false,
        focused: false,
        selectedAll: false,
        hasContent: false,
        isEditable: false,
        reason: "Target detached before fill",
      };
    }
    const htmlEl = el as HTMLElement;
    if (typeof htmlEl.focus === "function") {
      try {
        htmlEl.focus({ preventScroll: true });
      } catch {
        htmlEl.focus();
      }
    }
    const tag = el.tagName.toLowerCase();
    const inputType = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    const isPassword = inputType === "password";

    if (tag === "input" || tag === "textarea") {
      const inp = el as HTMLInputElement;
      const len = (inp.value || "").length;
      let selectedAll = false;
      try {
        inp.select();
        selectedAll = true;
      } catch {
        // input[type=email|number|date] can throw on select()
        try {
          if (typeof inp.setSelectionRange === "function") {
            inp.setSelectionRange(0, len);
            selectedAll = true;
          }
        } catch {
          selectedAll = false;
        }
      }
      return {
        ok: true,
        focused: true,
        selectedAll,
        hasContent: len > 0,
        isEditable: true,
        tag,
        inputType,
        isPassword,
      };
    }

    if (htmlEl.isContentEditable) {
      const win = el.ownerDocument?.defaultView || window;
      const doc = el.ownerDocument || document;
      const sel = win.getSelection();
      const range = doc.createRange();
      range.selectNodeContents(el);
      sel?.removeAllRanges();
      sel?.addRange(range);
      return {
        ok: true,
        focused: true,
        selectedAll: true,
        hasContent: (el.textContent || "").length > 0,
        isEditable: true,
        tag,
      };
    }

    return {
      ok: true,
      focused: true,
      selectedAll: false,
      hasContent: false,
      isEditable: false,
      tag,
    };
  };

  const verifyOrFallbackFill = (handleId: number, expectedValue: string): VerifyFillResult => {
    const el = getHandle(handleId);
    if (!el || el.nodeType !== 1) {
      return { ok: false, fallbackUsed: false, length: 0 };
    }
    const tag = el.tagName.toLowerCase();
    const win = el.ownerDocument?.defaultView || window;

    if (tag === "input" || tag === "textarea") {
      const inp = el as HTMLInputElement;
      if (inp.value === expectedValue) {
        return { ok: true, fallbackUsed: false, length: inp.value.length };
      }
      // React/Vue controlled-input compatible native prototype value setter
      const proto =
        tag === "textarea"
          ? (win as unknown as { HTMLTextAreaElement?: { prototype: unknown } })
              .HTMLTextAreaElement?.prototype
          : (win as unknown as { HTMLInputElement?: { prototype: unknown } })
              .HTMLInputElement?.prototype;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : undefined;
      if (setter) {
        setter.call(inp, expectedValue);
      } else {
        inp.value = expectedValue;
      }
      try {
        inp.dispatchEvent(
          new win.InputEvent("input", {
            bubbles: true,
            composed: true,
            inputType: "insertText",
            data: expectedValue,
          }),
        );
      } catch {
        inp.dispatchEvent(new win.Event("input", { bubbles: true }));
      }
      inp.dispatchEvent(new win.Event("change", { bubbles: true }));
      return { ok: inp.value === expectedValue, fallbackUsed: true, length: inp.value.length };
    }

    const htmlEl = el as HTMLElement;
    if (htmlEl.isContentEditable) {
      const cur = (htmlEl.innerText || htmlEl.textContent || "").replace(/\r\n/g, "\n").trim();
      if (cur === expectedValue.trim()) {
        return { ok: true, fallbackUsed: false, length: expectedValue.length };
      }
      htmlEl.textContent = expectedValue;
      try {
        htmlEl.dispatchEvent(
          new win.InputEvent("input", {
            bubbles: true,
            composed: true,
            inputType: "insertText",
            data: expectedValue,
          }),
        );
      } catch {
        htmlEl.dispatchEvent(new win.Event("input", { bubbles: true }));
      }
      return { ok: true, fallbackUsed: true, length: expectedValue.length };
    }

    return { ok: true, fallbackUsed: false, length: expectedValue.length };
  };

  // ---------- Native Select ----------
  const selectOption = (target: string, desired: string): SelectOptionResult => {
    const { el } = findOnce(target, false);
    if (!el || el.tagName.toLowerCase() !== "select") {
      return { ok: false, reason: `Select element not found: ${target}` };
    }
    const selEl = el as HTMLSelectElement;
    const opts = Array.from(selEl.options);
    const match =
      opts.find((o) => o.value === desired) ||
      opts.find((o) => (o.textContent || "").trim() === desired) ||
      opts.find((o) => (o.textContent || "").trim().toLowerCase().includes(desired.toLowerCase()));
    if (!match) {
      return {
        ok: false,
        reason: `Option '${desired}' not found in select (${opts
          .map((o) => o.value || o.textContent?.trim())
          .slice(0, 8)
          .join(", ")})`,
      };
    }
    const win = selEl.ownerDocument?.defaultView || window;
    selEl.value = match.value;
    selEl.dispatchEvent(new win.Event("input", { bubbles: true }));
    selEl.dispatchEvent(new win.Event("change", { bubbles: true }));
    return {
      ok: true,
      value: selEl.value,
      label: (match.textContent || "").trim(),
    };
  };

  // ---------- Smart Read (Text / Markdown / Links + Shadow/Iframe Piercing + Explicit Scope Guard) ----------
  const isHiddenForRead = (el: Element): boolean => {
    if ((el as HTMLElement).hidden || el.getAttribute("aria-hidden") === "true") return true;
    const t = el.tagName;
    if (t === "SCRIPT" || t === "STYLE" || t === "NOSCRIPT" || t === "TEMPLATE" || t === "SVG") {
      return true;
    }
    const st = (el as HTMLElement).style;
    if (st && (st.display === "none" || st.visibility === "hidden")) return true;
    return false;
  };

  const extractCleanText = (root: Element, skipChrome: boolean): string => {
    const BLOCK_TAGS = new Set([
      "P",
      "DIV",
      "SECTION",
      "ARTICLE",
      "MAIN",
      "H1",
      "H2",
      "H3",
      "H4",
      "H5",
      "H6",
      "LI",
      "TR",
      "BLOCKQUOTE",
      "PRE",
      "HR",
      "HEADER",
      "FOOTER",
      "ASIDE",
    ]);
    const CHROME_TAGS = new Set(["NAV", "FOOTER", "ASIDE"]);
    const out: string[] = [];

    const walk = (node: Node): void => {
      if (node.nodeType === 3) {
        const s = (node.nodeValue || "").replace(/[ \t\r\n]+/g, " ");
        if (s.trim()) out.push(s);
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node as Element;
      if (isHiddenForRead(el)) return;
      if (skipChrome && CHROME_TAGS.has(el.tagName)) return;
      if (el.tagName === "BR") {
        out.push("\n");
        return;
      }
      const isBlock = BLOCK_TAGS.has(el.tagName);
      if (isBlock) out.push("\n");
      if (el.shadowRoot) {
        for (let c = el.shadowRoot.firstChild; c; c = c.nextSibling) walk(c);
      }
      for (let c = el.firstChild; c; c = c.nextSibling) walk(c);
      if (el.tagName === "IFRAME") {
        try {
          const fdoc = (el as HTMLIFrameElement).contentDocument;
          if (fdoc?.body) walk(fdoc.body);
        } catch {
          // cross-origin
        }
      }
      if (isBlock) out.push("\n");
    };

    walk(root);
    return out
      .join("")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  };

  const extractMarkdown = (root: Element, skipChrome: boolean): string => {
    const CHROME_TAGS = new Set(["NAV", "FOOTER", "ASIDE"]);
    const out: string[] = [];

    const walk = (node: Node): void => {
      if (node.nodeType === 3) {
        const s = (node.nodeValue || "").replace(/[ \t\r\n]+/g, " ");
        if (s.trim()) out.push(s);
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node as Element;
      if (isHiddenForRead(el)) return;
      if (skipChrome && CHROME_TAGS.has(el.tagName)) return;
      const tag = el.tagName;

      if (tag === "BR") {
        out.push("\n");
        return;
      }
      if (/^H[1-6]$/.test(tag)) {
        const lvl = Number(tag[1]);
        const txt = fastVisibleText(el, 200);
        if (txt) out.push(`\n\n${"#".repeat(lvl)} ${txt}\n\n`);
        return;
      }
      if (tag === "A") {
        const href = (el as HTMLAnchorElement).href || el.getAttribute("href") || "";
        const txt = fastVisibleText(el, 140);
        if (txt && href && !href.startsWith("javascript:") && href !== "#") {
          out.push(`[${txt}](${href})`);
          return;
        }
      }
      if (tag === "LI") {
        out.push("\n- ");
        for (let c = el.firstChild; c; c = c.nextSibling) walk(c);
        return;
      }
      if (tag === "CODE" && el.parentElement?.tagName !== "PRE") {
        const txt = (el.textContent || "").trim();
        if (txt) {
          out.push(`\`${txt}\``);
          return;
        }
      }
      if (tag === "PRE") {
        const txt = (el.textContent || "").trim();
        if (txt) {
          out.push(`\n\`\`\`\n${txt}\n\`\`\`\n`);
          return;
        }
      }
      const block = tag === "P" || tag === "DIV" || tag === "SECTION" || tag === "ARTICLE" || tag === "TR" || tag === "BLOCKQUOTE";
      if (block) out.push("\n");
      if (el.shadowRoot) {
        for (let c = el.shadowRoot.firstChild; c; c = c.nextSibling) walk(c);
      }
      for (let c = el.firstChild; c; c = c.nextSibling) walk(c);
      if (block) out.push("\n");
    };

    walk(root);
    return out
      .join("")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  };

  const extractLinks = (root: Element): Array<{ text: string; href: string }> => {
    const links: Array<{ text: string; href: string }> = [];
    const seen = new Set<string>();
    const anchors = queryAllDeep("a[href]", root);
    for (let i = 0; i < anchors.length && links.length < 150; i += 1) {
      const a = anchors[i] as HTMLAnchorElement;
      const href = a.href || a.getAttribute("href") || "";
      if (!href || href.startsWith("javascript:") || href === "#") continue;
      if (!isVisible(a, false, 0.02, true)) continue;
      const text = resolveLabel(a, "a", "");
      const key = `${href}|${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({ text, href });
    }
    return links;
  };

  const readPage = (scope: string, maxChars: number, format: string): ReadPageResult => {
    const trimmedScope = (scope || "").trim();
    let container: Element | null = null;
    let skipChrome = false;

    if (trimmedScope) {
      container = queryFirstDeep(trimmedScope);
      if (!container) {
        return {
          ok: false,
          error: `Read scope selector not found: ${trimmedScope}`,
          url: window.location.href,
          title: document.title,
          text: "",
          length: 0,
          truncated: false,
        };
      }
    } else {
      const articles = Array.from(document.querySelectorAll("article")).filter((a) =>
        isVisible(a, false, 0.02, false),
      );
      const mains = Array.from(document.querySelectorAll('main, [role="main"]')).filter((m) =>
        isVisible(m, false, 0.02, false),
      );

      // Single primary <article> wins over wrapper <main> (avoids sidebar/nav/form noise).
      if (articles.length === 1) {
        const artText = extractCleanText(articles[0], false);
        if (artText.length >= 40) {
          container = articles[0];
        }
      }
      if (!container && mains.length > 0) {
        let bestMain: Element | null = null;
        let bestLen = 0;
        for (let i = 0; i < mains.length; i += 1) {
          const l = (mains[i].textContent || "").trim().length;
          if (l > bestLen) {
            bestMain = mains[i];
            bestLen = l;
          }
        }
        if (bestMain && bestLen >= 40) {
          container = bestMain;
          skipChrome = true;
        }
      }
      if (!container && articles.length > 1) {
        // Multi-article page without <main> -> pick parent or body skipping chrome
        container = document.body;
        skipChrome = true;
      }
      if (!container) {
        container = document.body || document.documentElement;
        skipChrome = true;
      }
    }

    const fmt = (format || "text").toLowerCase();
    if (fmt === "links") {
      const links = extractLinks(container);
      const text = links.map((l) => `${l.text} => ${l.href}`).join("\n");
      return {
        ok: true,
        url: window.location.href,
        title: document.title,
        text,
        length: text.length,
        truncated: false,
        links,
      };
    }

    const raw =
      fmt === "markdown"
        ? extractMarkdown(container, skipChrome)
        : extractCleanText(container, skipChrome);
    const limit = Math.max(200, Math.min(maxChars || 8000, 50_000));
    const truncated = raw.length > limit;
    return {
      ok: true,
      url: window.location.href,
      title: document.title,
      text: truncated ? raw.slice(0, limit) : raw,
      length: raw.length,
      truncated,
    };
  };

  // ---------- Smart Scroll (Window + Auto Inner Scroll Container + Target) ----------
  const findScrollableContainer = (explicitTarget?: string): Element | null => {
    if (explicitTarget) {
      const { el } = findOnce(explicitTarget, false);
      if (el) return el;
    }
    const docEl = document.scrollingElement || document.documentElement;
    if (docEl && docEl.scrollHeight > docEl.clientHeight + 8) {
      return null; // window itself is scrollable
    }
    // SPA inner scroll container auto-detection (pick largest visible overflow-y scrollable container)
    let best: Element | null = null;
    let bestArea = 0;
    const candidates = document.querySelectorAll("main, [role='main'], section, div");
    const cap = Math.min(candidates.length, 400);
    for (let i = 0; i < cap; i += 1) {
      const el = candidates[i];
      if (el.scrollHeight <= el.clientHeight + 16) continue;
      const st = window.getComputedStyle(el);
      if (st.overflowY !== "auto" && st.overflowY !== "scroll") continue;
      const r = el.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea && r.height >= 120) {
        best = el;
        bestArea = area;
      }
    }
    return best;
  };

  const scrollPage = (opts: {
    target?: string;
    direction?: string;
    delta?: number;
  }): ScrollPageResult => {
    const dir = (opts.direction || "").toLowerCase();
    const hasDelta = typeof opts.delta === "number" && !Number.isNaN(opts.delta);

    // If target is specified with NO direction and NO delta -> scroll that element into view.
    if (opts.target && !dir && !hasDelta) {
      const { el } = findOnce(opts.target, false);
      if (el) {
        el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      }
      const docEl = document.scrollingElement || document.documentElement;
      const scrollY = Math.round(window.scrollY || docEl.scrollTop || 0);
      const scrollHeight = Math.round(docEl.scrollHeight || 0);
      const clientHeight = Math.round(window.innerHeight || docEl.clientHeight || 0);
      return {
        scrolledY: 0,
        scrollY,
        scrollHeight,
        clientHeight,
        atTop: scrollY <= 2,
        atBottom: scrollY + clientHeight >= scrollHeight - 4,
        container: "window",
      };
    }

    const container = findScrollableContainer(opts.target);
    if (container) {
      const before = container.scrollTop;
      const pageStep = Math.max(200, Math.round(container.clientHeight * 0.85));
      if (dir === "top") container.scrollTop = 0;
      else if (dir === "bottom") container.scrollTop = container.scrollHeight;
      else if (dir === "up") container.scrollTop -= hasDelta ? Math.abs(opts.delta!) : pageStep;
      else if (dir === "down") container.scrollTop += hasDelta ? Math.abs(opts.delta!) : pageStep;
      else container.scrollTop += hasDelta ? opts.delta! : 500;

      const after = Math.round(container.scrollTop);
      return {
        scrolledY: Math.round(after - before),
        scrollY: after,
        scrollHeight: Math.round(container.scrollHeight),
        clientHeight: Math.round(container.clientHeight),
        atTop: after <= 2,
        atBottom: after + container.clientHeight >= container.scrollHeight - 4,
        container: describeElement(container),
      };
    }

    const docEl = document.scrollingElement || document.documentElement;
    const before = window.scrollY || docEl.scrollTop || 0;
    const pageStep = Math.max(300, Math.round((window.innerHeight || 800) * 0.85));
    if (dir === "top") window.scrollTo(0, 0);
    else if (dir === "bottom") window.scrollTo(0, docEl.scrollHeight);
    else if (dir === "up") window.scrollBy(0, -(hasDelta ? Math.abs(opts.delta!) : pageStep));
    else if (dir === "down") window.scrollBy(0, hasDelta ? Math.abs(opts.delta!) : pageStep);
    else window.scrollBy(0, hasDelta ? opts.delta! : 500);

    const after = Math.round(window.scrollY || docEl.scrollTop || 0);
    const scrollHeight = Math.round(docEl.scrollHeight || 0);
    const clientHeight = Math.round(window.innerHeight || docEl.clientHeight || 0);
    return {
      scrolledY: Math.round(after - before),
      scrollY: after,
      scrollHeight,
      clientHeight,
      atTop: after <= 2,
      atBottom: after + clientHeight >= scrollHeight - 4,
      container: "window",
    };
  };

  // ---------- Unified Event-Driven Wait ----------
  const waitInPage = async (opts: WaitInPageOptions): Promise<WaitInPageResult> => {
    const timeoutMs = Math.max(0, opts.timeoutMs ?? 15_000);
    const target = (opts.target || "").trim();
    const textNeedle = (opts.text || "").trim();
    const urlNeedle = (opts.url || "").trim();
    const state = opts.state || "visible";

    // Pure delay wait when no predicate is supplied
    if (!target && !textNeedle && !urlNeedle) {
      const waitDur = Math.min(timeoutMs, 30_000);
      await new Promise((r) => setTimeout(r, waitDur));
      return { ok: true, matched: `delay:${waitDur}ms` };
    }

    const deadline = Date.now() + timeoutMs;
    const checkPredicate = (): { done: boolean; matched?: string } => {
      if (urlNeedle) {
        if (!window.location.href.includes(urlNeedle)) return { done: false };
        if (!target && !textNeedle) return { done: true, matched: window.location.href };
      }
      if (textNeedle) {
        const bodyText = (document.body?.textContent || "");
        const hasText = bodyText.includes(textNeedle);
        if (state === "hidden" || state === "detached") {
          if (hasText) return { done: false };
          if (!target) return { done: true, matched: `hidden:${textNeedle}` };
        } else {
          if (!hasText) return { done: false };
          if (!target) return { done: true, matched: `text:${textNeedle}` };
        }
      }
      if (target) {
        if (state === "attached") {
          const { el } = findOnce(target, false);
          return el ? { done: true, matched: target } : { done: false };
        }
        if (state === "detached") {
          const { el } = findOnce(target, false);
          return !el ? { done: true, matched: `detached:${target}` } : { done: false };
        }
        if (state === "hidden") {
          const { el } = findOnce(target, true);
          return !el ? { done: true, matched: `hidden:${target}` } : { done: false };
        }
        const { el } = findOnce(target, true);
        return el ? { done: true, matched: target } : { done: false };
      }
      return { done: false };
    };

    while (true) {
      const res = checkPredicate();
      if (res.done) return { ok: true, matched: res.matched };
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const desc = target || (textNeedle ? `text "${textNeedle}"` : `url "${urlNeedle}"`);
        return { ok: false, reason: `Timed out after ${timeoutMs}ms waiting for ${state} ${desc}` };
      }
      await waitForDomOrTick(Math.min(180, remaining));
    }
  };

  const waitForDomSettle = (
    quietMs: number,
    maxWaitMs: number,
    minTextLen = 0,
  ): Promise<WaitSettleResult> =>
    new Promise((resolve) => {
      const qMs = Math.max(80, Math.min(quietMs || 300, 3000));
      const mMs = Math.max(qMs, Math.min(maxWaitMs || 5000, 20_000));
      const started = Date.now();
      let mutations = 0;
      let done = false;
      let quietTimer: ReturnType<typeof setTimeout> | undefined;
      let obs: MutationObserver | null = null;

      const hasEnoughText = (): boolean => {
        if (minTextLen <= 0) return true;
        return (document.body?.textContent || "").trim().length >= minTextLen;
      };

      const finish = (settled: boolean) => {
        if (done) return;
        done = true;
        if (quietTimer) clearTimeout(quietTimer);
        clearTimeout(maxTimer);
        if (obs) obs.disconnect();
        resolve({ settled, mutations, elapsedMs: Date.now() - started });
      };

      const armQuiet = () => {
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(() => {
          if (hasEnoughText()) finish(true);
          else armQuiet();
        }, qMs);
      };

      const maxTimer = setTimeout(() => finish(false), mMs);
      if (typeof MutationObserver === "function") {
        try {
          obs = new MutationObserver((records) => {
            treeDirty = true;
            mutations += records.length;
            armQuiet();
          });
          obs.observe(document.body || document.documentElement || document, {
            childList: true,
            subtree: true,
          });
        } catch {
          // timer-only fallback
        }
      }
      armQuiet();
    });

  const locateElement = (target: string): Element | null => findOnce(target, false).el;

  g.__pondRt = {
    v: version,
    snapshot,
    resolveTarget,
    armClickProbe,
    readClickProbe,
    fallbackClick,
    armHoverProbe,
    readHoverProbe,
    fallbackHover,
    prepareFill,
    verifyOrFallbackFill,
    selectOption,
    readPage,
    scrollPage,
    waitInPage,
    waitForDomSettle,
    locateElement,
  };
  return true;
}
