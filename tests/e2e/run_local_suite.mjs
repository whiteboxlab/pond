import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startFixtureServer } from "./fixture_server.mjs";
import { PondTestClient, assert } from "./pond_client.mjs";

const client = new PondTestClient();
const SESSION = "e2e-local";
const results = [];

async function runCase(id, name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const ms = Date.now() - t0;
    results.push({ id, name, ok: true, ms, detail: detail || "" });
    console.log(`[PASS] ${String(id).padStart(2, "0")} ${name} (${ms} ms)${detail ? ` — ${detail}` : ""}`);
  } catch (err) {
    const ms = Date.now() - t0;
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ id, name, ok: false, ms, error: msg });
    console.error(`[FAIL] ${String(id).padStart(2, "0")} ${name} (${ms} ms) — ${msg}`);
  }
}

async function main() {
  const st = await client.status();
  assert(st.relay_running && st.browsers.length > 0, "Pond relay must be running with >=1 paired browser");
  console.log(`Connected to Pond relay v${st.version} on :${st.port} (${st.browsers[0].browser_id})`);

  const fixture = await startFixtureServer();
  const baseUrl = fixture.baseUrl;
  const uploadTmp = path.join(os.tmpdir(), `pond_upload_${Date.now()}.txt`);
  fs.writeFileSync(uploadTmp, "PondUploadPayload-7788\n", "utf8");

  try {
    // 01: Snapshot basics & password masking
    await runCase(1, "Snapshot basics & password masking", async () => {
      await client.cmd("navigate", { session: SESSION, url: `${baseUrl}/`, wait_until: "load" });
      const snap = await client.cmd("snapshot", { session: SESSION, max_elements: 80 });
      const joined = snap.lines.join("\n");
      assert(joined.includes('[masked]'), "Password input must be masked");
      assert(!joined.includes("SuperSecretPassword99!"), "Password plaintext leaked into snapshot");
      assert(joined.includes('select "Region"'), "Select element missing from snapshot");
      return `${snap.elements.length} elements`;
    });

    // 02: Form controls (text, email, textarea, checkbox, radio, select) & submit
    await runCase(2, "Full form controls + Chinese & special chars", async () => {
      await client.cmd("fill", { session: SESSION, target: "#inp-name", value: 'WhiteBox "Pond" 测试 🚀' });
      await client.cmd("fill", { session: SESSION, target: "#inp-email", value: "whitebox@example.com" });
      await client.cmd("fill", { session: SESSION, target: "#inp-bio", value: "第一行简介 / Pond Pure CDP" });
      await client.cmd("click", { session: SESSION, target: "#chk-agree" });
      await client.cmd("click", { session: SESSION, target: "#rad-b" });
      await client.cmd("select", { session: SESSION, target: "#sel-region", value: "China Mainland" });
      await client.cmd("click", { session: SESSION, target: "#btn-submit" });

      const raw = await client.cmd("eval", {
        session: SESSION,
        value: "document.getElementById('form-output').textContent",
      });
      const parsed = JSON.parse(raw.value);
      assert(parsed.name === 'WhiteBox "Pond" 测试 🚀', `Unexpected name: ${parsed.name}`);
      assert(parsed.email === "whitebox@example.com", `Unexpected email: ${parsed.email}`);
      assert(parsed.agree === true, "Checkbox not checked");
      assert(parsed.plan === "pro", `Unexpected radio plan: ${parsed.plan}`);
      assert(parsed.region === "cn", `Unexpected select region: ${parsed.region}`);

      const snap = await client.cmd("snapshot", { session: SESSION, scope: "#sec-form" });
      const joined = snap.lines.join("\n");
      assert(joined.includes("[checked]"), "Snapshot should annotate [checked]");
      return "all 6 fields echoed";
    });

    // 03: Select by raw option value
    await runCase(3, "Native <select> by value", async () => {
      const sel = await client.cmd("select", { session: SESSION, target: "#sel-region", value: "jp" });
      assert(sel.value === "jp" && sel.label === "Japan", `Unexpected select response: ${JSON.stringify(sel)}`);
      return `${sel.value} (${sel.label})`;
    });

    // 04: Controlled input repeated overwrite (no stale concatenation)
    await runCase(4, "Controlled input overwrite & input event firing", async () => {
      await client.cmd("fill", { session: SESSION, target: "#inp-controlled", value: "first-pass" });
      await client.cmd("fill", { session: SESSION, target: "#inp-controlled", value: "second-clean" });
      const val = await client.cmd("eval", {
        session: SESSION,
        value: "({ v: document.getElementById('inp-controlled').value, n: Number(document.getElementById('controlled-events').textContent) })",
      });
      assert(val.value.v === "second-clean", `Expected 'second-clean', got '${val.value.v}'`);
      assert(val.value.n >= 2, `Expected >=2 input events, got ${val.value.n}`);
      return `events=${val.value.n}`;
    });

    // 05: Contenteditable rich editor fill & overwrite
    await runCase(5, "Contenteditable rich editor fill & overwrite", async () => {
      await client.cmd("fill", { session: SESSION, target: "#rich-editor", value: "Pond 富文本覆盖写入完成" });
      const val = await client.cmd("eval", {
        session: SESSION,
        value: "document.getElementById('rich-editor').innerText.trim()",
      });
      assert(val.value === "Pond 富文本覆盖写入完成", `Unexpected rich text: '${val.value}'`);
      return "overwritten cleanly";
    });

    // 06: 2-level nested open Shadow DOM snapshot, fill & click
    await runCase(6, "Nested 2-level open Shadow DOM", async () => {
      const snap = await client.cmd("snapshot", { session: SESSION, scope: "#sec-shadow" });
      const btnLine = snap.elements.find((e) => e.label === "Deep Shadow Button");
      const inpLine = snap.elements.find((e) => e.label === "Shadow Input");
      assert(btnLine && inpLine, `Shadow elements missing: ${JSON.stringify(snap.lines)}`);
      await client.cmd("fill", { session: SESSION, target: inpLine.ref, value: "shadow-ok" });
      await client.cmd("click", { session: SESSION, target: btnLine.ref });
      const res = await client.cmd("eval", {
        session: SESSION,
        value: "document.getElementById('shadow-result').textContent",
      });
      assert(res.value === "clicked:shadow-ok", `Unexpected shadow result: ${res.value}`);
      return `${inpLine.ref} -> ${btnLine.ref}`;
    });

    // 07: Local file upload via CDP DOM.setFileInputFiles
    await runCase(7, "Local file upload via CDP", async () => {
      await client.cmd("upload", { session: SESSION, target: "#inp-file", files: [uploadTmp] });
      await client.cmd("wait", { session: SESSION, target: "#upload-result", timeout_ms: 3000 });
      const deadline = Date.now() + 3000;
      let txt = "";
      while (Date.now() < deadline) {
        const res = await client.cmd("eval", {
          session: SESSION,
          value: "document.getElementById('upload-result').textContent",
        });
        txt = res.value;
        if (txt.includes("PondUploadPayload-7788")) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert(txt.includes("PondUploadPayload-7788"), `Unexpected upload echo: ${txt}`);
      return txt;
    });

    // 08: Hover menu reveal & click
    await runCase(8, "Hover menu reveal & click", async () => {
      await client.cmd("hover", { session: SESSION, target: "#btn-hover-trigger" });
      await client.cmd("click", { session: SESSION, target: "#btn-hover-item" });
      const res = await client.cmd("eval", {
        session: SESSION,
        value: "document.getElementById('hover-result').textContent",
      });
      assert(res.value === "hover-clicked", `Hover action failed: ${res.value}`);
      return "revealed & clicked";
    });

    // 09: Modifier keyboard combos (Control+K & Shift+Enter)
    await runCase(9, "Modifier keyboard combos", async () => {
      await client.cmd("press", { session: SESSION, key: "Control+K" });
      let res = await client.cmd("eval", {
        session: SESSION,
        value: "document.getElementById('key-result').textContent",
      });
      assert(res.value === "combo:Control+K", `Control+K failed: ${res.value}`);

      await client.cmd("press", { session: SESSION, key: "Shift+Enter" });
      res = await client.cmd("eval", {
        session: SESSION,
        value: "document.getElementById('key-result').textContent",
      });
      assert(res.value === "combo:Shift+Enter", `Shift+Enter failed: ${res.value}`);
      return "Control+K & Shift+Enter";
    });

    // 10: Native JS dialogs (alert, confirm dismiss, prompt text) without hanging
    await runCase(10, "Native JS alert/confirm/prompt non-blocking", async () => {
      // Alert (default auto-accept)
      const c1 = await client.cmd("click", { session: SESSION, target: "#btn-alert" });
      assert(c1.dialog && c1.dialog.type === "alert", `Missing alert metadata: ${JSON.stringify(c1)}`);
      let out = await client.cmd("eval", { session: SESSION, value: "document.getElementById('dialog-result').textContent" });
      assert(out.value === "alert:done", `Alert did not resume: ${out.value}`);

      // Confirm (preset dismiss=false)
      await client.cmd("dialog", { session: SESSION, accept: false });
      await client.cmd("click", { session: SESSION, target: "#btn-confirm" });
      out = await client.cmd("eval", { session: SESSION, value: "document.getElementById('dialog-result').textContent" });
      assert(out.value === "confirm:false", `Confirm dismiss failed: ${out.value}`);

      // Prompt (preset accept=true with prompt_text)
      await client.cmd("dialog", { session: SESSION, accept: true, prompt_text: "WhiteBox" });
      await client.cmd("click", { session: SESSION, target: "#btn-prompt" });
      out = await client.cmd("eval", { session: SESSION, value: "document.getElementById('dialog-result').textContent" });
      assert(out.value === "prompt:WhiteBox", `Prompt value failed: ${out.value}`);
      return "alert + confirm(false) + prompt(WhiteBox)";
    });

    // 11: target="_blank" new tab detection & direct inspection
    await runCase(11, "target=_blank popup tab tracking", async () => {
      const clickRes = await client.cmd("click", { session: SESSION, target: "#lnk-blank" });
      assert(
        Array.isArray(clickRes.openedTabs) && clickRes.openedTabs.length >= 1,
        `Expected openedTabs in click result: ${JSON.stringify(clickRes)}`,
      );
      const childTabId = clickRes.openedTabs[0].tabId;
      await client.cmd("wait", { tab_id: childTabId, target: "#popup-marker", timeout_ms: 8000 });
      const text = await client.cmd("read", { tab_id: childTabId });
      assert(text.text.includes("POPUP_TAB_READY_2026"), `Popup content mismatch: ${text.text}`);
      await client.cmd("tabs_close", { tab_id: childTabId });
      return `tracked child tabId=${childTabId}`;
    });

    // 12: Blob download capture_arm + capture_read
    await runCase(12, "Blob download capture_arm & capture_read", async () => {
      await client.cmd("capture_arm", { session: SESSION });
      await client.cmd("click", { session: SESSION, target: "#btn-blob" });
      const cap = await client.cmd("capture_read", { session: SESSION, timeout_ms: 8000 });
      assert(cap.ready === true, "Blob capture did not become ready");
      assert(cap.filename === "pond-sample.txt", `Unexpected filename: ${cap.filename}`);
      const decoded = Buffer.from(cap.base64, "base64").toString("utf8");
      assert(decoded === "PondBlobPayload-2026-OK", `Decoded mismatch: ${decoded}`);
      return `${cap.filename} (${decoded.length} bytes)`;
    });

    // 13: Scroll + viewport_only filtering + offscreen click auto-scroll
    await runCase(13, "Scroll, viewport_only snapshot & offscreen click", async () => {
      const topSnap = await client.cmd("snapshot", { session: SESSION, viewport_only: true });
      assert(!topSnap.elements.some((e) => e.label === "Bottom Anchor Button"), "Offscreen button leaked into viewport_only snapshot");
      await client.cmd("scroll", { session: SESSION, value: "1600" });
      await client.cmd("click", { session: SESSION, target: "#btn-bottom" });
      const res = await client.cmd("eval", { session: SESSION, value: "document.getElementById('bottom-result').textContent" });
      assert(res.value === "bottom-clicked", "Bottom button click failed");
      return "viewport_only + offscreen click ok";
    });

    // 14: Same-origin nested iframes (level 1 & level 2) snapshot, fill & click
    await runCase(14, "Same-origin nested iframes (L1 & L2)", async () => {
      await client.cmd("navigate", { session: SESSION, url: `${baseUrl}/iframe-host`, wait_until: "load" });
      await client.cmd("wait", { session: SESSION, target: "#f2-btn", timeout_ms: 6000 });
      const snap = await client.cmd("snapshot", { session: SESSION });
      const f1Inp = snap.elements.find((e) => e.label === "Level 1 Input" && e.inFrame);
      const f1Btn = snap.elements.find((e) => e.label === "Level 1 Save" && e.inFrame);
      const f2Btn = snap.elements.find((e) => e.label === "Nested Level 2 Button" && e.inFrame);
      assert(f1Inp && f1Btn && f2Btn, `Missing iframe elements in snapshot: ${JSON.stringify(snap.lines)}`);

      await client.cmd("fill", { session: SESSION, target: f1Inp.ref, value: "iframe-val-99" });
      await client.cmd("click", { session: SESSION, target: f1Btn.ref });
      await client.cmd("click", { session: SESSION, target: f2Btn.ref });

      const check = await client.cmd("eval", {
        session: SESSION,
        value: `({
          f1: document.getElementById('frame-lvl1').contentDocument.getElementById('f1-status').textContent,
          f2: document.getElementById('frame-lvl1').contentDocument.getElementById('frame-lvl2').contentDocument.getElementById('f2-status').textContent
        })`,
      });
      assert(check.value.f1 === "f1:iframe-val-99", `L1 iframe failed: ${check.value.f1}`);
      assert(check.value.f2 === "f2-clicked", `L2 nested iframe failed: ${check.value.f2}`);
      return `${f1Btn.ref} & ${f2Btn.ref} clicked accurately`;
    });

    // 15: Occlusion guard refuses obscured target, succeeds after modal dismissed
    await runCase(15, "Occlusion guard rejects obscured click, passes when clear", async () => {
      await client.cmd("navigate", { session: SESSION, url: `${baseUrl}/occlusion`, wait_until: "load" });
      const errMsg = await client.expectCmdFail("click", {
        session: SESSION,
        target: "#target-covered",
        timeout_ms: 900,
      });
      assert(errMsg.toLowerCase().includes("obscured"), `Expected obscured error, got: ${errMsg}`);

      await client.cmd("click", { session: SESSION, target: "#btn-dismiss-modal" });
      await client.cmd("click", { session: SESSION, target: "#target-covered" });
      const res = await client.cmd("eval", {
        session: SESSION,
        value: "document.getElementById('occ-result').textContent",
      });
      assert(res.value === "target-clicked", `Target not clicked after dismissing modal: ${res.value}`);
      return "blocked by modal -> dismissed -> clicked";
    });

    // 16: Delayed mount + moving element stability wait
    await runCase(16, "Dynamic delayed mount & moving target stability", async () => {
      await client.cmd("navigate", { session: SESSION, url: `${baseUrl}/dynamic`, wait_until: "load" });
      await client.cmd("click", { session: SESSION, target: "#moving-btn", timeout_ms: 5000 });
      const res = await client.cmd("eval", {
        session: SESSION,
        value: "document.getElementById('dyn-result').textContent",
      });
      // body has margin: 24px, settled style is left=320px, top=230px => viewport rect 344,254
      assert(res.value === "clicked@344,254", `Clicked before element settled: ${res.value}`);
      return res.value;
    });

    // 17: Smart read extraction (best <article> over empty <main>) + max_chars truncation
    await runCase(17, "Smart article read extraction & truncation", async () => {
      await client.cmd("navigate", { session: SESSION, url: `${baseUrl}/page-a`, wait_until: "load" });
      const full = await client.cmd("read", { session: SESSION });
      assert(full.text.includes("Pond Architecture Overview"), `Main article missed: ${full.text}`);
      const cut = await client.cmd("read", { session: SESSION, max_chars: 220 });
      assert(cut.truncated === true && cut.text.length === 220, `Truncation mismatch: len=${cut.text.length}, trunc=${cut.truncated}`);
      return `full=${full.length} chars, truncated=220`;
    });

    // 18: History back/forward/reload + stale @eN detection across navigation
    await runCase(18, "History back/forward/reload & stale @eN guard", async () => {
      const snapA = await client.cmd("snapshot", { session: SESSION });
      const linkA = snapA.elements.find((e) => e.label === "Go to Page B");
      assert(linkA, "Go to Page B link missing");
      await client.cmd("click", { session: SESSION, target: linkA.ref });
      await client.cmd("wait", { session: SESSION, target: "#b-btn", timeout_ms: 5000 });

      const staleErr = await client.expectCmdFail("click", {
        session: SESSION,
        target: linkA.ref,
        timeout_ms: 600,
      });
      assert(
        staleErr.toLowerCase().includes("stale") || staleErr.toLowerCase().includes("not found"),
        `Unexpected stale ref error: ${staleErr}`,
      );

      const backRes = await client.cmd("back", { session: SESSION });
      assert(backRes.url.endsWith("/page-a"), `Back URL wrong: ${backRes.url}`);
      const fwdRes = await client.cmd("forward", { session: SESSION });
      assert(fwdRes.url.endsWith("/page-b"), `Forward URL wrong: ${fwdRes.url}`);
      const relRes = await client.cmd("reload", { session: SESSION, force: true });
      assert(relRes.url.endsWith("/page-b"), `Reload URL wrong: ${relRes.url}`);
      return "stale ref caught + back/forward/reload ok";
    });

    // 19: Screenshot PNG integrity
    await runCase(19, "Screenshot PNG magic header & size", async () => {
      const shot = await client.cmd("screenshot", { session: SESSION, full_page: false, allow_focus: true });
      const buf = Buffer.from(shot.base64, "base64");
      assert(buf.length > 2000, `PNG unexpectedly small: ${buf.length}`);
      assert(
        buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47,
        "Invalid PNG header bytes",
      );
      return `${buf.length} bytes PNG`;
    });

    // 20: Security boundaries (401 no token, 403 CSRF Origin, blocked schemes) & 5-way concurrency
    await runCase(20, "Security guards (401/403/schemes) & 5-session concurrency", async () => {
      const unauth = await client.rawFetch("/api/status");
      assert(unauth.status === 401, `Expected 401 without token, got ${unauth.status}`);

      const csrf = await client.rawFetch("/api/status", {
        headers: {
          Authorization: `Bearer ${client.token}`,
          Origin: "https://evil.example",
        },
      });
      assert(csrf.status === 403, `Expected 403 with Origin header, got ${csrf.status}`);

      for (const badUrl of ["chrome://settings", "edge://flags", "file:///C:/Windows/win.ini"]) {
        const err = await client.expectCmdFail("navigate", { session: SESSION, url: badUrl });
        assert(err.toLowerCase().includes("blocked"), `Scheme should be blocked (${badUrl}): ${err}`);
      }

      const sessions = ["conc-1", "conc-2", "conc-3", "conc-4", "conc-5"];
      await Promise.all(
        sessions.map((s, idx) =>
          client.cmd("navigate", {
            session: s,
            url: `${baseUrl}/${idx % 2 === 0 ? "page-a" : "page-b"}`,
            wait_until: "load",
          }),
        ),
      );
      const reads = await Promise.all(sessions.map((s) => client.cmd("read", { session: s })));
      reads.forEach((r, idx) => {
        const expected = idx % 2 === 0 ? "Pond Architecture Overview" : "Arrived at Page B";
        assert(r.text.includes(expected), `Concurrent session ${sessions[idx]} mismatched content`);
      });
      const listDuringConc = await client.cmd("tabs_list", {});
      assert(
        listDuringConc.pondGroupCount <= 1,
        `Expected at most 1 Pond tab group under 5-way concurrency, got ${listDuringConc.pondGroupCount}`,
      );
      if (Array.isArray(listDuringConc.groups)) {
        for (const g of listDuringConc.groups) {
          assert(g.collapsed === true, `Pond group "${g.title}" expanded unexpectedly under 5-way concurrency`);
        }
      }
      await Promise.all(sessions.map((s) => client.cmd("tabs_group_close", { session: s })));
      return `401/403 + 3 schemes + 5 concurrent sessions in ${listDuringConc.pondGroupCount} group`;
    });

    // 21: Precision text= innermost match + <label for> + aria-checked + sr-only filter
    await runCase(21, "Precision text= ranking, <label for>, aria-checked & sr-only filter", async () => {
      await client.cmd("navigate", { session: SESSION, url: `${baseUrl}/precision`, wait_until: "load" });
      const snap = await client.cmd("snapshot", { session: SESSION, max_elements: 40 });
      const joined = snap.lines.join("\n");
      assert(joined.includes('input "Work Email" [required]'), `Missing <label for> resolution: ${joined}`);
      assert(joined.includes('checkbox "Remember me" [checked]'), `Missing aria-checked: ${joined}`);
      assert(!joined.includes("Skip hidden ghost"), `sr-only ghost leaked into snapshot: ${joined}`);

      await client.cmd("click", { session: SESSION, target: "text=Submit Order" });
      const out = await client.cmd("eval", {
        session: SESSION,
        value: "document.getElementById('prec-click-out').textContent",
      });
      assert(out.value === "exact:prec-go-btn", `text= clicked wrong element: ${out.value}`);
      return "Work Email + [checked] + exact button hit";
    });

    // 22: tabs_open honesty (opens new tab at actual URL) & session group cleanup
    await runCase(22, "tabs_open opens real new tab at true URL", async () => {
      const t1 = await client.cmd("tabs_open", { session: "open-honesty", url: `${baseUrl}/page-a` });
      const t2 = await client.cmd("tabs_open", { session: "open-honesty", url: `${baseUrl}/page-b` });
      assert(t1.tabId !== t2.tabId, `Expected distinct tabIds, got ${t1.tabId} and ${t2.tabId}`);
      assert(t2.url.endsWith("/page-b"), `Expected /page-b URL, got ${t2.url}`);
      const actualHref = await client.cmd("eval", { tab_id: t2.tabId, value: "location.href" });
      assert(actualHref.value.endsWith("/page-b"), `Actual DOM href mismatch: ${actualHref.value}`);
      const closed = await client.cmd("tabs_group_close", { session: "open-honesty" });
      assert(closed.closedCount === 2, `Expected 2 closed tabs, got ${closed.closedCount}`);
      return `tab ${t1.tabId} & ${t2.tabId} verified & cleaned`;
    });

    // 23: Batched multi-step action in a single roundtrip
    await runCase(23, "Batch multi-step fill + click + eval in 1 roundtrip", async () => {
      const batch = await client.cmd("batch", {
        session: SESSION,
        steps: [
          { action: "fill", target: "#prec-email", value: "turbo@whitebox.dev" },
          { action: "click", target: "#prec-go-btn" },
          { action: "eval", value: "document.getElementById('prec-email').value" },
        ],
      });
      assert(batch.completed === 3, `Expected 3 batch steps completed, got ${JSON.stringify(batch)}`);
      assert(batch.results[2].result.value === "turbo@whitebox.dev", `Batch eval mismatch: ${JSON.stringify(batch.results[2])}`);
      return "3 steps in 1 roundtrip";
    });

    // 24: Read markdown/links + missing scope error + inner container scroll + flexible wait
    await runCase(24, "Read markdown/links, scope guard, inner scroll & flexible wait", async () => {
      const md = await client.cmd("read", { session: SESSION, format: "markdown" });
      assert(md.text.includes("# Precision Guide"), `Markdown heading missing: ${md.text}`);
      assert(md.text.includes("[Page B Link]("), `Markdown link missing: ${md.text}`);
      assert(!md.text.includes("Navigation Noise"), `Nav noise leaked into article read: ${md.text}`);

      const links = await client.cmd("read", { session: SESSION, format: "links" });
      assert(
        Array.isArray(links.links) && links.links.some((l) => l.text === "Page B Link"),
        `Links extraction missed Page B Link: ${JSON.stringify(links)}`,
      );

      const badScopeErr = await client.expectCmdFail("read", { session: SESSION, scope: "#does-not-exist" });
      assert(badScopeErr.toLowerCase().includes("not found"), `Missing scope should fail loudly: ${badScopeErr}`);

      const scr = await client.cmd("scroll", { session: SESSION, target: "#inner-drawer", direction: "down", value: "400" });
      assert(scr.scrollY >= 350 && scr.container.includes("inner-drawer"), `Inner scroll failed: ${JSON.stringify(scr)}`);

      const wDelay = await client.cmd("wait", { session: SESSION, timeout_ms: 40 });
      assert(wDelay.ready === true, `Delay wait failed: ${JSON.stringify(wDelay)}`);
      const wText = await client.cmd("wait", { session: SESSION, text: "Precision Guide", timeout_ms: 2000 });
      assert(wText.ready === true, `Text wait failed: ${JSON.stringify(wText)}`);
      return `md+links+scroll(${scr.scrollY}px)+wait ok`;
    });

    // 25: preventDefault target=_blank guard + JPEG screenshot format
    await runCase(25, "preventDefault target=_blank guard & JPEG screenshot", async () => {
      const clickRes = await client.cmd("click", { session: SESSION, target: "#lnk-prevented-blank" });
      assert(!clickRes.openedTabs || clickRes.openedTabs.length === 0, `Should not open tab when preventDefault() called: ${JSON.stringify(clickRes)}`);
      const state = await client.cmd("eval", { session: SESSION, value: "document.getElementById('prevented-out').textContent" });
      assert(state.value === "prevented-ok", `Click handler did not run: ${state.value}`);

      const jpg = await client.cmd("screenshot", { session: SESSION, format: "jpeg", quality: 75, allow_focus: true });
      const buf = Buffer.from(jpg.base64, "base64");
      assert(jpg.mimeType === "image/jpeg" && buf[0] === 0xff && buf[1] === 0xd8, "Invalid JPEG header bytes");
      return `preventDefault respected + ${buf.length} bytes JPEG`;
    });

    // 26: One-hop compound navigate (wait_for + wait_settle_ms + inline markdown/snapshot return)
    await runCase(26, "One-hop compound navigate with inline markdown & snapshot", async () => {
      const resMd = await client.cmd("navigate", {
        session: SESSION,
        url: `${baseUrl}/precision`,
        wait_until: "domcontentloaded",
        wait_for: "#prec-go-btn",
        wait_settle_ms: 100,
        return: "markdown",
      });
      assert(resMd.read && resMd.read.text.includes("# Precision Guide"), `Missing inline markdown: ${JSON.stringify(resMd)}`);

      const resSnap = await client.cmd("navigate", {
        session: SESSION,
        url: `${baseUrl}/page-a`,
        wait_until: "domcontentloaded",
        return: "snapshot",
        max_elements: 20,
      });
      assert(
        resSnap.snapshot && resSnap.snapshot.elements.some((e) => e.label === "Go to Page B"),
        `Missing inline snapshot: ${JSON.stringify(resSnap)}`,
      );
      return `inline md (${resMd.read.length} chars) + inline snap (${resSnap.snapshot.elements.length} els)`;
    });

    // 27: Parallel fetch_many across 4 URLs with partial error resilience & zero tab leak
    await runCase(27, "Parallel fetch_many (4 URLs, partial error guard, zero tab leak)", async () => {
      const beforeTabs = (await client.cmd("tabs_list", {})).tabs.length;
      const fetched = await client.cmd("fetch_many", {
        urls: [
          `${baseUrl}/page-a`,
          `${baseUrl}/page-b`,
          `${baseUrl}/precision`,
          "chrome://settings",
        ],
        concurrency: 3,
        format: "markdown",
        max_chars: 2000,
      });
      assert(fetched.count === 4 && fetched.okCount === 3, `Unexpected fetch_many counts: ${JSON.stringify(fetched)}`);
      assert(fetched.items[0].text.includes("Pond Architecture Overview"), "Item 0 content mismatch");
      assert(fetched.items[1].text.includes("Arrived at Page B"), "Item 1 content mismatch");
      assert(fetched.items[2].text.includes("# Precision Guide"), "Item 2 content mismatch");
      assert(fetched.items[3].ok === false && fetched.items[3].error.toLowerCase().includes("blocked"), "Item 3 should report blocked");

      const afterList = await client.cmd("tabs_list", {});
      const afterTabs = afterList.tabs.length;
      assert(afterTabs === beforeTabs, `fetch_many leaked tabs: before=${beforeTabs}, after=${afterTabs}`);
      if (Array.isArray(afterList.groups)) {
        for (const g of afterList.groups) {
          assert(g.collapsed === true, `Pond group "${g.title}" expanded unexpectedly after fetch_many`);
        }
      }
      return `3/4 ok in parallel, 0 leaked tabs`;
    });
  } finally {
    await client.cmd("tabs_group_close", { session: SESSION }).catch(() => {});
    await fixture.close();
    fs.rmSync(uploadTmp, { force: true });
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`\nLocal Deterministic E2E Summary: ${passed}/${results.length} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
