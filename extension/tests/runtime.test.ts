// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  installPondPageRuntime,
  POND_RT_VERSION,
  type PondPageRuntime,
} from "../src/background/page-runtime";

function stubRect(el: Element, rect: Partial<DOMRect>): void {
  const full = {
    width: 100,
    height: 32,
    top: 10,
    left: 10,
    right: 110,
    bottom: 42,
    x: 10,
    y: 10,
    toJSON: () => ({}),
    ...rect,
  } as DOMRect;
  el.getBoundingClientRect = () => full;
  el.getClientRects = () => [full] as unknown as DOMRectList;
}

function getRt(): PondPageRuntime {
  installPondPageRuntime(POND_RT_VERSION);
  return (window as unknown as { __pondRt: PondPageRuntime }).__pondRt;
}

describe("Pond compiled-once page runtime (accuracy & perf)", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    delete (window as unknown as { __pondRt?: unknown }).__pondRt;
  });

  it("resolves <label for>, aria-checked/expanded, filters sr-only ghosts, and early-exits at maxElements", () => {
    document.body.innerHTML = `
      <label for="work-email">Work Email</label>
      <input id="work-email" type="text" required />
      <div id="aria-chk" role="checkbox" aria-checked="true" aria-expanded="false">Remember me</div>
      <a id="sr-ghost" href="/skip" style="width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)">Skip to main</a>
      <button id="b1">First</button>
      <button id="b2">Second</button>
      <button id="b3">Third</button>
    `;
    stubRect(document.getElementById("work-email")!, { width: 180, height: 32 });
    stubRect(document.getElementById("aria-chk")!, { width: 120, height: 24 });
    stubRect(document.getElementById("sr-ghost")!, { width: 1, height: 1 });
    stubRect(document.getElementById("b1")!, { width: 80, height: 30 });
    stubRect(document.getElementById("b2")!, { width: 80, height: 30 });
    stubRect(document.getElementById("b3")!, { width: 80, height: 30 });

    const rt = getRt();
    const full = rt.snapshot({ maxElements: 50 });
    expect(full.lines[0]).toContain('input "Work Email" [required]');
    expect(full.lines[1]).toContain('checkbox "Remember me" [checked] [collapsed]');
    expect(full.lines.join("\n")).not.toContain("Skip to main");

    const capped = rt.snapshot({ maxElements: 2 });
    expect(capped.elements).toHaveLength(2);
    expect(capped.truncated).toBe(true);
    expect(capped.remainingCandidates).toBeGreaterThanOrEqual(2);
  });

  it("ranks text= and :has-text() to innermost interactive button instead of outer wrapper div", async () => {
    document.body.innerHTML = `
      <div id="app">
        <div id="outer-wrap">
          <span>Header noise</span>
          <button id="real-go-btn" type="button">Submit Order</button>
        </div>
      </div>
    `;
    stubRect(document.getElementById("app")!, { width: 1200, height: 800, left: 0, top: 0 });
    stubRect(document.getElementById("outer-wrap")!, { width: 600, height: 300, left: 20, top: 20 });
    stubRect(document.getElementById("real-go-btn")!, { width: 120, height: 36, left: 400, top: 200 });

    const rt = getRt();
    const box1 = await rt.resolveTarget("text=Submit Order", false, false, false, false, 500);
    expect(box1.found).toBe(true);
    expect(box1.tag).toBe("button");
    expect(Math.round(box1.x!)).toBe(460);
    expect(Math.round(box1.y!)).toBe(218);

    const box2 = await rt.resolveTarget("div:has-text('Submit Order')", false, false, false, false, 500);
    expect(box2.found).toBe(true);
    expect(Math.round(box2.x!)).toBe(320); // outer-wrap (innermost matching div), not #app (600)
  });

  it("recovers detached @eN ref on same URL when element re-mounts with matching id", async () => {
    document.body.innerHTML = `<button id="save-btn">Save Draft</button>`;
    stubRect(document.getElementById("save-btn")!, { left: 50, top: 60, width: 100, height: 30 });

    const rt = getRt();
    const snap = rt.snapshot(20);
    expect(snap.elements[0].ref).toBe("@e1");

    // Simulate React unmounting & re-mounting the exact same button
    document.body.innerHTML = `<button id="save-btn">Save Draft</button>`;
    stubRect(document.getElementById("save-btn")!, { left: 50, top: 60, width: 100, height: 30 });

    const resolved = await rt.resolveTarget("@e1", false, false, false, false, 300);
    expect(resolved.found).toBe(true);
    expect(resolved.tag).toBe("button");
  });

  it("extracts markdown, links, and rejects missing explicit read scope cleanly", () => {
    document.body.innerHTML = `
      <nav><a href="/nav">Nav Noise</a></nav>
      <article id="main-post">
        <h1>Launch Notes</h1>
        <p>Check the <a href="https://example.com/pricing">Pricing Page</a> and <code>pond</code>.</p>
      </article>
    `;
    for (const el of document.querySelectorAll("nav, nav a, article, h1, p, a, code")) {
      stubRect(el, { width: 100, height: 24 });
    }

    const rt = getRt();
    const md = rt.readPage("", 4000, "markdown");
    expect(md.ok).toBe(true);
    expect(md.text).toContain("# Launch Notes");
    expect(md.text).toContain("[Pricing Page](https://example.com/pricing)");
    expect(md.text).toContain("`pond`");
    expect(md.text).not.toContain("Nav Noise");

    const links = rt.readPage("", 4000, "links");
    expect(links.links).toEqual([{ text: "Pricing Page", href: "https://example.com/pricing" }]);

    const badScope = rt.readPage("#nonexistent-scope", 4000, "text");
    expect(badScope.ok).toBe(false);
    expect(badScope.error).toContain("not found");
  });

  it("supports verifyOrFallbackFill, waitInPage delay/text, and inner scroll containers", async () => {
    document.body.innerHTML = `
      <input id="ctrl" type="text" value="old" />
      <div id="drawer" style="overflow-y: auto; height: 100px;"></div>
    `;
    const inp = document.getElementById("ctrl") as HTMLInputElement;
    stubRect(inp, { width: 160, height: 30 });
    let inputFired = 0;
    inp.addEventListener("input", () => {
      inputFired += 1;
    });

    const rt = getRt();
    const box = await rt.resolveTarget("#ctrl", false, false, false, false, 300);
    expect(box.found).toBe(true);
    const verify = rt.verifyOrFallbackFill(box.handleId!, "new-value-42");
    expect(verify.ok).toBe(true);
    expect(verify.fallbackUsed).toBe(true);
    expect(inp.value).toBe("new-value-42");
    expect(inputFired).toBeGreaterThanOrEqual(1);

    const delayWait = await rt.waitInPage({ timeoutMs: 25 });
    expect(delayWait.ok).toBe(true);
    expect(delayWait.matched).toContain("delay:");

    const textWait = await rt.waitInPage({ text: "missing-xyz", timeoutMs: 40 });
    expect(textWait.ok).toBe(false);

    const settled = await rt.waitForDomSettle(80, 400, 0);
    expect(settled.settled).toBe(true);
  });

  it("intercepts target=_blank anchor clicks silently without suppressing page-level preventDefault", async () => {
    document.body.innerHTML = `
      <a id="blank-normal" href="https://example.com/new-tab" target="_blank">Open External</a>
      <a id="blank-guarded" href="https://example.com/blocked" target="_blank">SPA Guarded</a>
    `;
    const normal = document.getElementById("blank-normal") as HTMLAnchorElement;
    const guarded = document.getElementById("blank-guarded") as HTMLAnchorElement;
    stubRect(normal, { width: 120, height: 30, left: 20, top: 20 });
    stubRect(guarded, { width: 120, height: 30, left: 20, top: 80 });

    let pageSawGuarded = false;
    guarded.addEventListener("click", (ev) => {
      pageSawGuarded = true;
      ev.preventDefault();
    });

    const rt = getRt();

    // 1. Normal target=_blank via fallbackClick: default navigation suppressed, href returned for silent chrome.tabs.create
    const box1 = await rt.resolveTarget("#blank-normal", false, false, false, false, 300);
    expect(box1.found).toBe(true);
    const fb1 = rt.fallbackClick(box1.handleId!);
    expect(fb1.clicked).toBe(true);
    expect(fb1.defaultPrevented).toBe(false);
    expect(fb1.blankHref).toBe("https://example.com/new-tab");

    // 2. Normal target=_blank via armed click probe (simulated CDP mouse click)
    const box1b = await rt.resolveTarget("#blank-normal", false, false, false, false, 300, "click");
    const ev1 = new MouseEvent("click", { bubbles: true, cancelable: true });
    normal.dispatchEvent(ev1);
    expect(ev1.defaultPrevented).toBe(true); // Chromium NEW_FOREGROUND_TAB prevented!
    const probe1 = rt.readClickProbe();
    expect(probe1.delivered).toBe(true);
    expect(probe1.defaultPrevented).toBe(false); // Page did NOT prevent it; Pond hijacked silently
    expect(probe1.interceptedBlankHref).toBe("https://example.com/new-tab");

    // 3. Page-guarded preventDefault target=_blank: respects page preventDefault, no blankHref opened
    const box2 = await rt.resolveTarget("#blank-guarded", false, false, false, false, 300, "click");
    const ev2 = new MouseEvent("click", { bubbles: true, cancelable: true });
    guarded.dispatchEvent(ev2);
    expect(pageSawGuarded).toBe(true);
    const probe2 = rt.readClickProbe();
    expect(probe2.delivered).toBe(true);
    expect(probe2.defaultPrevented).toBe(true);
    expect(probe2.interceptedBlankHref).toBeUndefined();
  });
});
