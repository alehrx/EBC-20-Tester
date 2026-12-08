"use strict";

const $ = (id) => document.getElementById(id);
const api = async (path, opts) => {
  const r = await fetch(path, opts);
  const body = await r.json().catch(() => ({}));
  if (!r.ok || body.error) throw new Error(body.error || ("HTTP " + r.status));
  return body;
};
const post = (path, data) =>
  api(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data || {}),
  });

let TESTS = [];
let CELLS = [];
let since = 0;
let samples = [];      // [t, v, i]
let running = false;

// Remember port / cell / test between visits. Per-browser convenience only;
// a blocked or wiped storage just means choosing again.
const remember = (key, value) => { try { localStorage.setItem("ebc." + key, value); } catch (e) {} };
const recall = (key) => { try { return localStorage.getItem("ebc." + key); } catch (e) { return null; } };

/* ---------------- tabs ---------------- */

document.querySelectorAll(".tab").forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".panel").forEach((p) => p.classList.add("hidden"));
    btn.classList.add("active");
    $("tab-" + btn.dataset.tab).classList.remove("hidden");
  };
});

/* ---------------- bootstrap ---------------- */

async function bootstrap() {
  const b = await api("/api/bootstrap");
  CELLS = b.cells;
  TESTS = b.tests;

  const port = $("port");
  port.innerHTML = "";
  if (!b.ports.length) {
    port.innerHTML = '<option value="">(no serial ports found)</option>';
    $("porthint").textContent =
      "No ports. Is the tester plugged in and switched on?";
  } else {
    b.ports.forEach((p) => {
      const o = document.createElement("option");
      o.value = p.device;
      o.textContent = p.device + " - " + p.description + (p.likely ? "  (likely the tester)" : "");
      port.appendChild(o);
    });
    const likely = b.ports.find((p) => p.likely);
    const saved = recall("port");
    if (saved && b.ports.some((p) => p.device === saved)) port.value = saved;
    else if (likely) port.value = likely.device;
    const notes = [];
    if (!likely) notes.push("No port looks like the tester (a CH340). Check that it is plugged in and switched on, then Rescan.");
    if (b.platform === "darwin") notes.push("On macOS the /dev/tty.* twins are hidden: opening one hangs, so only /dev/cu.* is offered.");
    $("porthint").textContent = notes.join(" ");
  }

  // The cell is always an explicit choice. A blank "use the test's own cell"
  // default is dangerous: C-rates scale by capacity, so a test that names a
  // 7 Ah cell, run on a 1.9 Ah cell, drives 3.7x the intended current.
  const cell = $("cell");
  cell.innerHTML = "";
  CELLS.forEach((c) => {
    const o = document.createElement("option");
    o.value = c.id;
    o.textContent = c.id + "  -  " + c.capacity_ah + " Ah, " + c.min_v + "-" + c.max_v + " V";
    cell.appendChild(o);
  });
  const savedCell = recall("cell");
  if (savedCell && CELLS.some((c) => c.id === savedCell)) cell.value = savedCell;
  const savedPar = parseInt(recall("parallel"), 10);
  $("parallel").value = savedPar >= 1 && savedPar <= 50 ? savedPar : 1;

  const test = $("test");
  test.innerHTML = "";
  TESTS.forEach((t) => {
    const o = document.createElement("option");
    o.value = t.value;
    o.textContent = t.value + "  [" + t.type + "]";
    test.appendChild(o);
  });
  const savedTest = recall("test");
  if (savedTest && TESTS.some((t) => t.value === savedTest)) test.value = savedTest;

  renderCellList();
  renderProtocolList();
  fillBuilderCells();
  describeTest();
  loadPreview();
}

// Number of cells in parallel, or 0 when the box holds no valid number.
function parallelCount() {
  const n = Number($("parallel").value);
  return Number.isInteger(n) && n >= 1 && n <= 50 ? n : 0;
}

// The selected cell as the module actually connected: n cells in parallel
// have n times the capacity, at the voltage of one cell.
function selectedModule() {
  const c = CELLS.find((x) => x.id === $("cell").value);
  const n = parallelCount();
  if (!c || !n) return null;
  return {
    id: n > 1 ? c.id + "_" + n + "P" : c.id,
    cell: c.id, n: n,
    capacity_ah: c.capacity_ah * n,
    min_v: c.min_v, max_v: c.max_v,
  };
}

function describeTest() {
  const t = TESTS.find((x) => x.value === $("test").value);
  const m = selectedModule();
  const hint = $("testhint");
  hint.classList.remove("warn");
  if (!parallelCount()) {
    hint.classList.add("warn");
    return (hint.textContent = "Cells in parallel must be a whole number from 1 to 50.");
  }
  if (!t) return (hint.textContent = "");
  const parts = [];
  if (t.description) parts.push(t.description);
  if (m) parts.push("Runs on " + (m.n > 1 ? m.n + " x " + m.cell + " in parallel (" + m.capacity_ah.toFixed(3) + " Ah)" : m.cell) +
    ": 1C = " + m.capacity_ah.toFixed(3) + " A.");
  if (t.cell && m && t.cell !== m.cell) {
    parts.push('This file was written for "' + t.cell + '"; your selection overrides it.');
    hint.classList.add("warn");
  }
  hint.textContent = parts.join("  ");
}
$("test").onchange = () => { remember("test", $("test").value); describeTest(); loadPreview(); };
$("cell").onchange = () => { remember("cell", $("cell").value); describeTest(); loadPreview(); };
$("parallel").oninput = () => {
  if (parallelCount()) remember("parallel", String(parallelCount()));
  describeTest(); loadPreview();
};
$("port").onchange = () => remember("port", $("port").value);

/* ---------------- port + run ---------------- */

$("rescan").onclick = () => bootstrap();
$("connect").onclick = async () => {
  try {
    await post("/api/open", { port: $("port").value });
  } catch (e) {
    flash($("status"), e.message, true);
  }
};
$("disconnect").onclick = () => post("/api/close").catch(() => {});

$("start").onclick = async () => {
  const t = $("test").value;
  const c = selectedModule();
  if (!parallelCount()) return flash($("status"), "Cells in parallel must be a whole number from 1 to 50.", true);
  if (!t || !c) return flash($("status"), "Choose a cell and a test first.", true);
  const msg = [
    "Start this test?",
    "",
    "Test:  " + t,
    "Cell:  " + c.cell + "  x " + c.n + " in parallel",
    "Module:  " + c.capacity_ah.toFixed(3) + " Ah, " + c.min_v + "-" + c.max_v + " V",
    "1C on this module = " + c.capacity_ah.toFixed(3) + " A",
    "Port:  " + $("port").value,
    "Data:  " + ($("save").checked ? "saved to CSV" : "NOT saved"),
    "",
    "Check that the cell and the number in parallel match what is connected.",
    "This drives real current. Never leave a charging cell unattended.",
  ].join("\n");
  if (!confirm(msg)) return;
  samples = [];
  since = 0;
  try {
    await post("/api/start", { test: t, cell: c.cell, parallel: c.n, save: $("save").checked });
  } catch (e) {
    flash($("status"), e.message, true);
  }
};

$("stop").onclick = async () => {
  $("stop").disabled = true;
  try {
    await post("/api/stop");
  } catch (e) {
    flash($("status"), e.message, true);
  }
};

function flash(el, text, bad) {
  el.textContent = text;
  el.classList.toggle("error", !!bad);
}

/* ---------------- polling ---------------- */

async function poll() {
  try {
    const s = await api("/api/state?since=" + since);
    if (s.samples && s.samples.length) {
      samples = samples.concat(s.samples);
      if (samples.length > 20000) samples = samples.slice(-20000);
    }
    since = s.next_index;
    render(s);
  } catch (e) {
    $("badge").textContent = "server unreachable";
    $("badge").className = "badge error";
  } finally {
    setTimeout(poll, 1000);
  }
}

function render(s) {
  $("rv").textContent = s.voltage == null ? "--" : s.voltage.toFixed(3);
  $("ri").textContent = s.current == null ? "--" : (s.current >= 0 ? "+" : "") + s.current.toFixed(3);
  $("badge").textContent = s.status;
  $("badge").className = "badge " + s.status;

  running = s.status === "running";
  $("stop").disabled = !running;
  $("start").disabled = running || !(s.status === "idle" || s.status === "finished" || s.status === "stopped");
  $("connect").disabled = running;
  $("disconnect").disabled = running;

  const fallback = {
    disconnected: "Not connected. Choose the tester's port and press Connect.",
    connecting: "Opening the port...",
  }[s.status] || "-";
  if (running && s.stale_s != null && s.stale_s > 5) {
    // The tester goes quiet now and then while it keeps its setpoint; say
    // so rather than letting the page look frozen.
    flash($("status"), "No readings from the tester for " + Math.round(s.stale_s) +
      " s. It keeps the current setpoint meanwhile; the software reconnects only after 60 s.", false);
    $("status").classList.add("warn");
  } else {
    $("status").classList.remove("warn");
    flash($("status"), s.message || fallback, s.status === "error");
  }
  const lr = s.last_run;
  const box = $("lastrun");
  if (lr && !running) {
    const label = { finished: "Finished", stopped: "Stopped by you", error: "ENDED WITH AN ERROR" }[lr.status] || lr.status;
    box.className = "lastrun " + lr.status;
    box.innerHTML = "";
    const head = document.createElement("b");
    head.textContent = "Last run, " + lr.ended + ": " + label;
    const body = document.createElement("div");
    body.textContent = lr.test + " on " + lr.cell + "  |  " + fmtTime(lr.elapsed_s || 0) +
      "  |  " + (lr.cumulative_ah || 0).toFixed(4) + " Ah  |  " + (lr.message || "");
    const file = document.createElement("div");
    file.className = "path";
    file.textContent = lr.csv ? "Saved: " + lr.csv : "Not saved";
    box.append(head, body, file);
    box.hidden = false;
  } else {
    box.hidden = true;
  }

  $("selapsed").textContent = s.elapsed_s ? fmtTime(s.elapsed_s) : "--";
  $("smode").textContent = s.mode || "--";
  $("scum").textContent = (running || s.cumulative_ah) ? s.cumulative_ah.toFixed(4) + " Ah" : "--";
  $("scsv").textContent = s.csv || (s.status === "running" ? "(not saving)" : "--");

  renderProgress(s);
  draw();
}

function fmtTime(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), x = Math.floor(sec % 60);
  return (h ? h + "h " : "") + (h || m ? m + "m " : "") + x + "s";
}

/* ---------------- chart ---------------- */

const W = 900, H = 380, PAD_L = 56, PAD_R = 56, PAD_T = 14, PAD_B = 28;

// Time window shown, in seconds of the run; 0 = everything since the start.
let rangeS = Number(recall("range") || 0);

function markRange() {
  document.querySelectorAll("#range button").forEach((b) =>
    b.classList.toggle("active", Number(b.dataset.s) === rangeS));
}
document.querySelectorAll("#range button").forEach((b) => {
  b.onclick = () => {
    rangeS = Number(b.dataset.s);
    remember("range", String(rangeS));
    markRange();
    draw();
  };
});
markRange();

function visibleSamples() {
  if (!rangeS || !samples.length) return samples;
  const from = samples[samples.length - 1][0] - rangeS;
  // Samples are in time order, so find the first one inside the window.
  let lo = 0, hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid][0] < from) lo = mid + 1; else hi = mid;
  }
  return samples.slice(lo);
}

function draw() {
  const svg = $("chart");
  const view = visibleSamples();
  if (!view.length) {
    svg.innerHTML = '<text x="450" y="190" text-anchor="middle" fill="currentColor" opacity=".4" font-size="14">no data yet</text>';
    return;
  }
  // Until the run is longer than the window, show the whole run; after
  // that the window scrolls, always ending at the newest sample.
  const t1 = view[view.length - 1][0];
  const t0 = rangeS ? Math.max(samples[0][0], t1 - rangeS) : view[0][0];
  const span = Math.max(t1 - t0, 1);
  const vs = view.map((s) => s[1]), is = view.map((s) => s[2]);
  const vlo = Math.min(...vs), vhi = Math.max(...vs);
  const ilo = Math.min(...is, 0), ihi = Math.max(...is, 0);
  const vpad = Math.max((vhi - vlo) * 0.1, 0.02);
  const ipad = Math.max((ihi - ilo) * 0.1, 0.05);

  const x = (t) => PAD_L + ((t - t0) / span) * (W - PAD_L - PAD_R);
  const yv = (v) => PAD_T + (1 - (v - (vlo - vpad)) / ((vhi + vpad) - (vlo - vpad))) * (H - PAD_T - PAD_B);
  const yi = (i) => PAD_T + (1 - (i - (ilo - ipad)) / ((ihi + ipad) - (ilo - ipad))) * (H - PAD_T - PAD_B);

  // Decimate so a long run stays responsive, but always keep the newest
  // sample so the trace reaches the right edge.
  const step = Math.max(1, Math.floor(view.length / 1200));
  const picked = [];
  for (let k = 0; k < view.length; k += step) picked.push(view[k]);
  if (picked[picked.length - 1] !== view[view.length - 1]) picked.push(view[view.length - 1]);
  let pv = "", pi = "";
  picked.forEach((s, k) => {
    pv += (k ? "L" : "M") + x(s[0]).toFixed(1) + " " + yv(s[1]).toFixed(1);
    pi += (k ? "L" : "M") + x(s[0]).toFixed(1) + " " + yi(s[2]).toFixed(1);
  });

  const parts = [];
  parts.push('<line x1="' + PAD_L + '" y1="' + yi(0).toFixed(1) + '" x2="' + (W - PAD_R) + '" y2="' + yi(0).toFixed(1) + '" stroke="currentColor" opacity=".18" stroke-dasharray="4 4"/>');
  parts.push(axisLabel(PAD_L - 8, yv(vhi), vhi.toFixed(2), "end", "var(--v)"));
  parts.push(axisLabel(PAD_L - 8, yv(vlo), vlo.toFixed(2), "end", "var(--v)"));
  parts.push(axisLabel(W - PAD_R + 8, yi(ihi), ihi.toFixed(2), "start", "var(--i)"));
  parts.push(axisLabel(W - PAD_R + 8, yi(ilo), ilo.toFixed(2), "start", "var(--i)"));
  // Time labels show the run's own elapsed time, so a scrolled window still
  // tells you where in the test you are.
  parts.push(axisLabel(PAD_L, H - 8, fmtTime(t0), "start", "currentColor"));
  parts.push(axisLabel((PAD_L + W - PAD_R) / 2, H - 8, fmtTime((t0 + t1) / 2), "middle", "currentColor"));
  parts.push(axisLabel(W - PAD_R, H - 8, fmtTime(t1), "end", "currentColor"));
  parts.push('<path d="' + pi + '" fill="none" stroke="var(--i)" stroke-width="1.6"/>');
  parts.push('<path d="' + pv + '" fill="none" stroke="var(--v)" stroke-width="1.8"/>');
  svg.innerHTML = parts.join("");
}

function axisLabel(x, y, text, anchor, fill) {
  return '<text x="' + x.toFixed(1) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="' + anchor + '" font-size="11" fill="' + fill + '" opacity=".85">' + text + "</text>";
}

/* ---------------- preview of the planned test ---------------- */

let PLAN = null;          // preview of the selected test on the selected cell
let PLAN_ERR = "";
let RUN_PLAN = null;      // plan of the test that is actually running
let RUN_ID = null;
let previewSeq = 0;
let wasRunning = false;

const KIND_COLOR = {
  discharge: "var(--dis)", profile: "var(--dis)", pulses: "var(--dis)",
  charge: "var(--chg)", rest: "var(--rest)",
};
const esc = (s) => String(s).replace(/[&<>"]/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function fmtDur(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (h) return h + "h " + String(m).padStart(2, "0") + "m";
  if (m) return m + " min" + (m < 10 && s ? " " + s + " s" : "");
  return s + " s";
}

async function loadPreview() {
  const t = $("test").value, c = $("cell").value, n = parallelCount();
  if (!t || !c) return;
  const seq = ++previewSeq;
  if (!n) { PLAN = null; PLAN_ERR = "cells in parallel must be a whole number from 1 to 50"; if (!running) renderPlan(PLAN, null, PLAN_ERR); return; }
  try {
    const p = await api("/api/plan?test=" + encodeURIComponent(t) + "&cell=" + encodeURIComponent(c) + "&parallel=" + n);
    if (seq !== previewSeq) return;        // a newer selection already won
    PLAN = p; PLAN_ERR = "";
  } catch (e) {
    if (seq !== previewSeq) return;
    PLAN = null; PLAN_ERR = e.message;
  }
  if (!running) renderPlan(PLAN, null, PLAN_ERR);
}

function currentText(s) {
  if (s.kind === "rest") return "0 A";
  if (s.cccv === "cv") return s.i_cc.toFixed(2) + " → " + s.i_cut.toFixed(s.i_cut < 0.1 ? 3 : 2) + " A charge";
  return (s.kind === "profile" ? "peak " : "") + Math.abs(s.current_a).toFixed(2) + " A " +
    (s.current_a > 0 ? "charge" : "discharge");
}

function renderPlan(plan, prog, err) {
  const svg = $("pchart");
  if (!plan) {
    $("ptitle").textContent = "Preview";
    $("ptotal").textContent = "";
    svg.innerHTML = '<text x="450" y="90" text-anchor="middle" fill="currentColor" opacity=".55" font-size="13">' +
      esc(err ? "Preview not available: " + err : "Choose a cell and a test") + "</text>";
    $("ptable").innerHTML = "";
    $("pnotes").innerHTML = "";
    return;
  }
  $("ptitle").textContent = (prog ? "Running: " : "Preview: ") + plan.test + " on " + plan.cell;
  $("ptotal").textContent = (plan.exact ? "Total " : "Total ≈ ") + fmtDur(plan.total_s);
  drawPlanChart(plan, prog);

  const rows = ["<tr><th>#</th><th>Phase</th><th>Current</th><th>Length</th><th>Ends when</th></tr>"];
  plan.segments.forEach((s, i) => {
    const cls = prog ? (i < prog.index ? "done" : i === prog.index ? "active" : "") : "";
    rows.push('<tr class="' + cls + '"><td class="num">' + (i + 1) + "</td>" +
      '<td><span class="dot" style="background:' + KIND_COLOR[s.kind] + '"></span>' + esc(s.label) + "</td>" +
      '<td class="num">' + currentText(s) + "</td>" +
      '<td class="num">' + (s.exact ? "" : "≈ ") + fmtDur(s.duration_s) + "</td>" +
      "<td>" + esc(s.until) + "</td></tr>");
  });
  $("ptable").innerHTML = rows.join("");
  $("pnotes").innerHTML = plan.notes.map((n) => "<li>" + esc(n) + "</li>").join("");
}

// unit "A" draws amps; "C" draws C-rate of the plan's cell (or module).
function drawPlanChart(plan, prog, svgId = "pchart", unit = "A") {
  const W2 = 900, H2 = 170, L = 56, R = 12, T = 10, B = 24;
  const total = Math.max(plan.total_s, 1);
  const per = unit === "C" ? 1 / plan.capacity_ah : 1;
  const pts = plan.points.map((p) => [p[0], p[1] * per]);
  const u = unit === "C" ? "C" : " A";
  // Segment labels carry amps ("Discharge 2.85 A"); restate them in C.
  const relabel = (text) => unit === "C"
    ? text.replace(/(\d+(?:\.\d+)?) A\b/g, (m, a) => +(a * per).toFixed(2) + "C") : text;
  const is = pts.map((p) => p[1]);
  const ihi = Math.max(0, ...is), ilo = Math.min(0, ...is);
  const pad = Math.max((ihi - ilo) * 0.12, 0.05);
  const x = (t) => L + (t / total) * (W2 - L - R);
  const y = (i) => T + (1 - (i - (ilo - pad)) / ((ihi + pad) - (ilo - pad))) * (H2 - T - B);
  const parts = [];

  // One tinted band per phase; a dashed edge where the length is estimated.
  let t0 = 0;
  plan.segments.forEach((s, i) => {
    const t1 = t0 + s.duration_s, xa = x(t0), xb = x(t1);
    parts.push('<rect x="' + xa.toFixed(1) + '" y="' + T + '" width="' + Math.max(xb - xa, 0.6).toFixed(1) +
      '" height="' + (H2 - T - B) + '" fill="' + KIND_COLOR[s.kind] + '" opacity="' + (i % 2 ? 0.10 : 0.17) + '"/>');
    if (!s.exact) {
      parts.push('<line x1="' + xb.toFixed(1) + '" y1="' + T + '" x2="' + xb.toFixed(1) + '" y2="' + (H2 - B) +
        '" stroke="currentColor" opacity=".4" stroke-dasharray="3 3"/>');
    }
    if (xb - xa > 70) {
      const lab = relabel(s.label);
      const short = lab.length > 22 ? lab.slice(0, 21) + "…" : lab;
      parts.push('<text x="' + ((xa + xb) / 2).toFixed(1) + '" y="' + (T + 12) +
        '" text-anchor="middle" font-size="10" fill="currentColor" opacity=".65">' + esc(short) + "</text>");
    }
    t0 = t1;
  });

  parts.push('<line x1="' + L + '" y1="' + y(0).toFixed(1) + '" x2="' + (W2 - R) + '" y2="' + y(0).toFixed(1) +
    '" stroke="currentColor" opacity=".3"/>');
  let d = "";
  pts.forEach((p, k) => { d += (k ? "L" : "M") + x(p[0]).toFixed(1) + " " + y(p[1]).toFixed(1); });
  parts.push('<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="1.6" opacity=".9"/>');

  if (ihi > 0) parts.push(axisLabel(L - 6, y(ihi), "+" + ihi.toFixed(2) + u, "end", "currentColor"));
  parts.push(axisLabel(L - 6, y(0), "0" + u, "end", "currentColor"));
  if (ilo < 0) parts.push(axisLabel(L - 6, y(ilo), ilo.toFixed(2) + u, "end", "currentColor"));
  parts.push(axisLabel(L, H2 - 6, "start", "start", "currentColor"));
  parts.push(axisLabel(W2 - R, H2 - 6, (plan.exact ? "" : "≈ ") + fmtDur(total), "end", "currentColor"));

  if (prog && prog.fraction != null) {
    const xn = x(prog.fraction * total);
    parts.push('<line x1="' + xn.toFixed(1) + '" y1="' + (T - 2) + '" x2="' + xn.toFixed(1) + '" y2="' + (H2 - B) +
      '" stroke="var(--accent)" stroke-width="2.5"/>');
    parts.push('<text x="' + xn.toFixed(1) + '" y="' + (H2 - 8) +
      '" text-anchor="middle" font-size="11" font-weight="700" fill="var(--accent)">now</text>');
  }
  $(svgId).innerHTML = parts.join("");
}

/* ---------------- progress bar ---------------- */

function renderProgress(s) {
  // Load the running test's own plan once per run (also after a reload).
  if (running && s.run_id && s.run_id !== RUN_ID) {
    RUN_ID = s.run_id;
    RUN_PLAN = null;
    api("/api/plan?current=1").then((p) => { RUN_PLAN = p; }).catch(() => { RUN_PLAN = null; });
  }
  if (running) renderPlan(RUN_PLAN || PLAN, s.progress, "");
  else if (wasRunning) renderPlan(PLAN, null, PLAN_ERR);   // back to the preview
  wasRunning = running;

  const box = $("progress"), lr = s.last_run;
  let frac = null, label = "", cls = "";
  if (running && s.progress) {
    frac = s.progress.fraction;
    const seg = RUN_PLAN && RUN_PLAN.segments[s.progress.index];
    cls = seg ? "k-" + seg.kind : "";
    const n = RUN_PLAN ? RUN_PLAN.segments.length : "?";
    const left = s.progress.remaining_s == null ? "" :
      (s.progress.estimated ? "≈ " : "") + fmtDur(s.progress.remaining_s) + " left";
    label = "<b>Phase " + (s.progress.index + 1) + " of " + n + ":</b> " + esc(s.progress.label) +
      (left ? "  ·  " + left : "");
  } else if (running) {
    label = "Starting...";
  } else if (lr && lr.fraction != null) {
    frac = lr.fraction;
    cls = lr.status;
    label = { finished: "<b>Finished.</b>", stopped: "<b>Stopped</b> here.",
      error: "<b>Ended with an error</b> here." }[lr.status] || esc(lr.status);
  } else {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const pct = frac == null ? 0 : Math.round(frac * 100);
  $("pfill").style.width = "calc(" + pct + "% - 4px)";
  $("pfill").className = "fill " + cls;
  $("ppct").textContent = frac == null ? "" : pct + "%";
  $("pbar").setAttribute("aria-valuenow", String(pct));
  const quiet = running ? s.quiet_count : (lr ? lr.quiet_count : 0);
  const longest = running ? s.quiet_longest_s : (lr ? lr.quiet_longest_s : 0);
  if (quiet) {
    label += '<br><span class="quietnote">The tester went quiet ' + quiet + (quiet === 1 ? " time" : " times") +
      " (longest " + Math.round(longest) + " s).</span>";
  }
  $("plabel").innerHTML = label;
}

/* ---------------- definition editors ---------------- */

const TEST_TEMPLATE = {
  name: "my_test",
  type: "protocol",
  sample_period_s: 1.0,
  max_duration_s: 7200,
  repeat: 1,
  order: ["discharge", "charge"],
  discharge: { protocol: "crate", c_rate: 1.0, v_min: 3.0, rest_after_s: 600 },
  charge: { protocol: "cc_cv", c_rate: 1.0, v_max: 4.2, cutoff_c: 0.05, rest_after_s: 600 },
};

$("testjson").value = JSON.stringify(TEST_TEMPLATE, null, 2);
$("testname").value = TEST_TEMPLATE.name;

async function saveDefinition(kind, nameBox, area, msg) {
  let parsed;
  try {
    parsed = JSON.parse($(area).value);
  } catch (e) {
    return setMsg(msg, "Not valid JSON: " + e.message, true);
  }
  try {
    const r = await post("/api/definition", { kind: kind, name: $(nameBox).value.trim(), json: parsed });
    setMsg(msg, "Saved to " + r.path, false);
    await bootstrap();
  } catch (e) {
    setMsg(msg, e.message, true);
  }
}

function setMsg(id, text, bad) {
  const el = $(id);
  el.textContent = text;
  el.className = "msg " + (bad ? "bad" : "ok");
}

/* ---------------- saved protocols ---------------- */

let EDITING = null;      // file name of the protocol open in the builder, or null

function renderProtocolList() {
  const rows = ["<tr><th>Protocol</th><th>Type</th><th>Description</th><th></th></tr>"];
  TESTS.forEach((t) => {
    rows.push('<tr' + (t.value === EDITING ? ' class="editing"' : "") + "><td><b>" + esc(t.value) + "</b></td>" +
      '<td><span class="tag">' + esc(t.type) + "</span></td>" +
      '<td class="desc">' + esc(t.description || "") + "</td>" +
      '<td class="acts"><button type="button" class="secondary" data-edit="' + esc(t.value) + '">Edit</button>' +
      '<button type="button" class="danger" data-delete="' + esc(t.value) + '">Delete</button></td></tr>');
  });
  if (!TESTS.length) rows.push('<tr><td colspan="4" class="desc">No protocols yet.</td></tr>');
  $("plist").innerHTML = rows.join("");
}

$("plist").addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.edit) return editProtocol(b.dataset.edit);
  if (b.dataset.delete) {
    const name = b.dataset.delete;
    if (!confirm('Delete the protocol "' + name + '"?\n\nA copy is kept in config/tests/.trash.')) return;
    try {
      await post("/api/delete-test", { name: name });
      if (EDITING === name) newProtocol();
      await bootstrap();
      setMsg("bmsg", 'Deleted "' + name + '".', false);
    } catch (err) {
      setMsg("bmsg", err.message, true);
    }
  }
});

async function editProtocol(name) {
  let j;
  try {
    j = (await api("/api/definition?kind=test&name=" + encodeURIComponent(name))).json;
  } catch (e) {
    return setMsg("bmsg", e.message, true);
  }
  // The JSON editor always gets the file as it is.
  $("testjson").value = JSON.stringify(j, null, 2);
  $("testname").value = name.split("/").pop();
  setMsg("testmsg", "", false);
  const r = toBuilder(j);
  if (r.error) {
    newProtocol();
    $("advanced").open = true;
    setMsg("testmsg", 'The builder cannot open "' + name + '": ' + r.error + ". Edit it here instead.", true);
    $("advanced").scrollIntoView({ behavior: "smooth" });
    return;
  }
  $("advanced").open = false;
  EDITING = name;
  BSTEPS = r.steps;
  BEXTRA = r.extra;
  $("bname").value = name.split("/").pop();
  $("bdesc").value = j.description || "";
  $("brepeat").value = j.repeat || 1;
  $("blimit").value = j.type !== "rest" && j.max_duration_s ? +(j.max_duration_s / 3600).toFixed(2) : 10;
  $("btitle").textContent = "Editing: " + name;
  const note = $("bnote");
  note.hidden = !r.converted;
  note.textContent = r.converted
    ? 'This protocol was written in the older "' + j.type + '" format. Saving it here rewrites it in the builder ' +
      "format with the same phases; the original is kept in config/tests/.trash."
    : "";
  setMsg("bmsg", "", false);
  renderProtocolList();
  renderBuilder();
  $("builder").scrollIntoView({ behavior: "smooth" });
}

function newProtocol() {
  EDITING = null;
  BSTEPS = [];
  BEXTRA = {};
  $("bname").value = "";
  $("bdesc").value = "";
  $("brepeat").value = 1;
  $("blimit").value = 10;
  $("btitle").textContent = "New protocol";
  $("bnote").hidden = true;
  renderProtocolList();
  renderBuilder();
}

$("pnew").onclick = () => {
  if (BSTEPS.length && !confirm("Start a new protocol? Unsaved changes in the builder are lost.")) return;
  newProtocol();
  setMsg("bmsg", "", false);
  $("builder").scrollIntoView({ behavior: "smooth" });
};

/* ---------------- protocol builder ---------------- */

// USABC Dynamic Stress Test: 20 steps, 360 s, as percent of the peak.
// Negative = discharge, positive = charge (regenerative braking).
const DST_PROFILE = [
  [0, 16], [-12.5, 28], [-25, 12], [12.5, 8], [0, 16], [-12.5, 24], [-25, 12],
  [12.5, 8], [0, 16], [-12.5, 24], [-25, 12], [12.5, 8], [0, 16], [-12.5, 36],
  [-100, 8], [-62.5, 24], [25, 8], [-25, 32], [50, 8], [0, 44],
].map(([c, d]) => ({ current: c, duration_s: d }));

// Fields: [key, label, input step, optional]. An empty optional voltage or
// cutoff means "the cell's own value", exactly as the runner reads it.
const PHASES = {
  cccv: { title: "Charge CC-CV", cls: "k-charge",
    make: () => ({ c_rate: 1, cutoff_c: 0.05 }),
    fields: [["c_rate", "C-rate", 0.01], ["v_max", "V max", 0.01, true], ["cutoff_c", "Stop at current (C)", 0.01, true]],
    say: (s) => "Charge at " + s.c_rate + "C to " + volts(s.v_max, "max") + ", then hold it until the current falls to " +
      (s.cutoff_c ? s.cutoff_c + "C" : "the cell's taper current") + limitText(s) + "." },
  cc_charge: { title: "Charge CC (no CV)", cls: "k-charge",
    make: () => ({ c_rate: 1 }),
    fields: [["c_rate", "C-rate", 0.01], ["v_max", "V max", 0.01, true]],
    say: (s) => "Charge at " + s.c_rate + "C and stop as soon as the voltage reaches " + volts(s.v_max, "max") + limitText(s) + "." },
  cc_dis: { title: "Discharge CC", cls: "k-discharge",
    make: () => ({ c_rate: 1 }),
    fields: [["c_rate", "C-rate", 0.01], ["v_min", "V min", 0.01, true]],
    say: (s) => "Discharge at " + s.c_rate + "C until " + volts(s.v_min, "min") + limitText(s) + "." },
  pulse: { title: "Pulse discharge", cls: "k-discharge",
    make: () => ({ c_rate: 1, pulse_s: 60, pulse_rest_s: 600 }),
    fields: [["c_rate", "C-rate", 0.01], ["pulse_s", "Pulse (s)", 1], ["pulse_rest_s", "Rest between (s)", 1], ["v_min", "V min", 0.01, true]],
    say: (s) => s.pulse_s + " s pulses at " + s.c_rate + "C with " + s.pulse_rest_s +
      " s rest between them, until " + volts(s.v_min, "min") + limitText(s) + "." },
  dst: { title: "DST discharge", cls: "k-discharge",
    make: () => ({ c_rate: 1 }),
    fields: [["c_rate", "Peak C-rate", 0.01], ["v_min", "V min", 0.01, true]],
    say: (s) => (s.builtin ? "Older built-in staircase (not the standard DST), peak " + s.c_rate + "C"
      : "DST cycle (360 s, peak " + s.c_rate + "C discharge, regen up to " + +(s.c_rate / 2).toFixed(3) + "C charge)") +
      " repeated until " + volts(s.v_min, "min") + limitText(s) + "." },
  rest: { title: "Rest", cls: "k-rest",
    make: () => ({ minutes: 60 }),
    fields: [["minutes", "Duration (min)", 1]],
    say: (s) => "Zero current for " + s.minutes + " min." },
};

const blank = (v) => v === undefined || v === null || v === "";
const volts = (v, which) => (blank(v) ? "the cell's " + which + " voltage" : v + " V");
const limitText = (s) => (blank(s.limit_min) ? "" : " (or " + s.limit_min + " min, whichever comes first)");

let BSTEPS = [];   // [{type, ...values}]
let BEXTRA = {};   // other top-level keys of the file being edited, kept as they are

// Builder phase -> the runner's "sequence" step.
function stepToJson(s) {
  const o = {};
  const put = (k, v) => { if (!blank(v)) o[k] = v; };
  switch (s.type) {
    case "cccv": Object.assign(o, { kind: "charge", protocol: "cc_cv", c_rate: s.c_rate }); put("v_max", s.v_max); put("cutoff_c", s.cutoff_c); break;
    case "cc_charge": Object.assign(o, { kind: "charge", protocol: "cc", c_rate: s.c_rate }); put("v_max", s.v_max); break;
    case "cc_dis": Object.assign(o, { kind: "discharge", protocol: "crate", c_rate: s.c_rate }); put("v_min", s.v_min); break;
    case "pulse": Object.assign(o, { kind: "discharge", protocol: "hppc", c_rate: s.c_rate, pulse_s: s.pulse_s,
      pulse_rest_s: s.pulse_rest_s }); put("v_min", s.v_min); break;
    case "dst": Object.assign(o, { kind: "discharge", protocol: "dst", c_rate: s.c_rate }); put("v_min", s.v_min);
      if (!s.builtin) o.profile = s.profile || DST_PROFILE; break;
    case "rest": return { kind: "rest", duration_s: Math.round(s.minutes * 60) };
  }
  if (!blank(s.limit_min)) o.max_duration_s = Math.round(s.limit_min * 60);
  return o;
}

// A "sequence" step -> builder phase, or null when the builder cannot show it.
function stepFromJson(j) {
  if (!j || typeof j !== "object") return null;
  const lim = j.max_duration_s ? { limit_min: +(j.max_duration_s / 60).toFixed(3) } : {};
  if (j.kind === "rest") return { type: "rest", minutes: +(j.duration_s / 60).toFixed(3) };
  if (j.kind === "charge") {
    if ((j.protocol || "cc_cv") === "cc") return Object.assign({ type: "cc_charge", c_rate: j.c_rate, v_max: j.v_max }, lim);
    return Object.assign({ type: "cccv", c_rate: j.c_rate, v_max: j.v_max, cutoff_c: j.cutoff_c }, lim);
  }
  if (j.kind === "discharge") {
    if (j.protocol === "crate") return Object.assign({ type: "cc_dis", c_rate: j.c_rate, v_min: j.v_min }, lim);
    if (j.protocol === "hppc") return Object.assign({ type: "pulse", c_rate: j.c_rate, pulse_s: j.pulse_s,
      pulse_rest_s: j.pulse_rest_s, v_min: j.v_min }, lim);
    if (j.protocol === "dst") return Object.assign({ type: "dst", c_rate: j.c_rate, v_min: j.v_min,
      profile: j.profile, builtin: !j.profile }, lim);
  }
  return null;
}

// Any saved protocol -> builder phases. Older formats are turned into the
// same phases the runner would execute for them.
const LEGACY_KEYS = ["name", "type", "description", "repeat", "max_duration_s", "steps", "order", "discharge",
  "charge", "current", "pulse_current", "pulse_s", "rest_s", "v_min", "v_cutoff", "profile"];

function toBuilder(j) {
  if (!j || typeof j !== "object") return { error: "not a protocol" };
  if (j.current_unit && String(j.current_unit).toUpperCase() === "A")
    return { error: "its currents are in amps, and the builder works in C-rates" };
  const withRest = (kind, cfg) => {
    const out = [Object.assign({ kind: kind }, cfg)];
    delete out[0].rest_after_s;
    if (Number(cfg.rest_after_s) > 0) out.push({ kind: "rest", duration_s: Number(cfg.rest_after_s) });
    return out;
  };
  // A stand-alone discharge or pulse test ends with a recovery rest.
  const recovery = () => {
    const r = j.voltage_cutoff_rest_s === undefined ? 600 : Number(j.voltage_cutoff_rest_s);
    return r > 0 ? [{ kind: "rest", duration_s: r }] : [];
  };
  let raw, converted = true;
  switch (j.type) {
    case "sequence": raw = j.steps || []; converted = false; break;
    case "protocol":
      raw = [];
      (j.order || ["discharge", "charge"]).forEach((p) => { if (j[p]) raw = raw.concat(withRest(p, j[p])); });
      break;
    case "charge":
      raw = j.charge && typeof j.charge === "object" ? withRest("charge", j.charge)
        : [{ kind: "charge", protocol: "cc_cv", c_rate: j.current }];
      break;
    case "discharge":
      raw = [{ kind: "discharge", protocol: "crate", c_rate: j.current, v_min: j.v_cutoff }].concat(recovery());
      break;
    case "hppc":
      raw = [{ kind: "discharge", protocol: "hppc", c_rate: j.pulse_current, pulse_s: j.pulse_s,
        pulse_rest_s: j.rest_s, v_min: j.v_min }].concat(recovery());
      break;
    case "rest":
      raw = [{ kind: "rest", duration_s: j.max_duration_s }];
      break;
    default:
      return { error: 'a "' + j.type + '" test is not something the builder can show' };
  }
  const steps = raw.map(stepFromJson);
  if (!steps.length) return { error: "it has no phases" };
  if (steps.some((x) => !x)) return { error: "one of its phases is not a kind the builder knows" };
  const extra = {};
  Object.keys(j).forEach((k) => { if (!LEGACY_KEYS.includes(k)) extra[k] = j[k]; });
  if (converted) delete extra.voltage_cutoff_rest_s;
  return { steps: steps, extra: extra, converted: converted };
}

function builderJson() {
  const limitH = Number($("blimit").value);
  const o = Object.assign({ sample_period_s: 1 }, BEXTRA, {
    name: $("bname").value.trim() || "my_protocol",
    type: "sequence",
    description: $("bdesc").value.trim(),
    max_duration_s: limitH > 0 ? Math.round(limitH * 3600) : 36000,
    current_unit: "C",
    repeat: Math.max(1, Math.round(Number($("brepeat").value) || 1)),
    steps: BSTEPS.map(stepToJson),
  });
  if (!o.description) delete o.description;
  return o;
}

// What is wrong with a phase, or "" when nothing is.
function stepProblem(s) {
  for (const [key, label, , optional] of PHASES[s.type].fields) {
    if (optional && blank(s[key])) continue;
    if (!(Number(s[key]) > 0)) return label + " must be a number above 0" + (optional ? ", or empty." : ".");
  }
  if (s.c_rate > 5) return "C-rate above 5C: check this is intended.";
  if (!blank(s.v_max) && (s.v_max < 2 || s.v_max > 4.5)) return "V max " + s.v_max + " V is outside 2-4.5 V.";
  if (!blank(s.v_min) && (s.v_min < 1.5 || s.v_min > 4.2)) return "V min " + s.v_min + " V is outside 1.5-4.2 V.";
  return "";
}

function renderBuilder() {
  const list = $("bsteps");
  list.innerHTML = "";
  BSTEPS.forEach((s, i) => {
    const def = PHASES[s.type];
    const li = document.createElement("li");
    li.className = "bstep " + def.cls;
    const fields = def.fields.map(([key, label, stepv, optional]) =>
      "<label>" + esc(label) + '<input type="number" min="0" step="' + stepv + '" data-i="' + i +
      '" data-k="' + key + '" value="' + (blank(s[key]) ? "" : s[key]) + '"' +
      (optional ? ' placeholder="' + (key === "limit_min" ? "none" : "cell's") + '"' : "") + "></label>").join("");
    const problem = stepProblem(s);
    li.innerHTML =
      '<div class="bstep-head"><span class="num">' + (i + 1) + ".</span><b>" + esc(def.title) + "</b>" +
      (s.type === "dst" && s.profile && JSON.stringify(s.profile) !== JSON.stringify(DST_PROFILE)
        ? '<span class="hint-inline">custom profile kept from the file</span>' : "") +
      // No field for a per-phase time limit any more; one already in a
      // file is kept, and said, rather than silently dropped.
      (!blank(s.limit_min) ? '<span class="hint-inline">time limit of ' + s.limit_min +
        ' min kept from the file</span>' : "") +
      '<span class="tools">' +
      '<button type="button" data-mv="-1" data-i="' + i + '" title="Move up"' + (i === 0 ? " disabled" : "") + ">↑</button>" +
      '<button type="button" data-mv="1" data-i="' + i + '" title="Move down"' + (i === BSTEPS.length - 1 ? " disabled" : "") + ">↓</button>" +
      '<button type="button" data-dup="' + i + '" title="Duplicate">⧉</button>' +
      '<button type="button" data-del="' + i + '" title="Remove">✕</button></span></div>' +
      '<div class="bstep-fields">' + fields + "</div>" +
      '<div class="bstep-say' + (problem ? " bad" : "") + '">' + esc(problem || def.say(s)) + "</div>";
    list.appendChild(li);
  });
  $("bempty").hidden = BSTEPS.length > 0;
  schedulePreview();
}

document.querySelectorAll("[data-add]").forEach((b) => {
  b.onclick = () => {
    const type = b.dataset.add;
    BSTEPS.push(Object.assign({ type: type }, PHASES[type].make()));
    renderBuilder();
  };
});

$("bsteps").addEventListener("input", (e) => {
  const el = e.target;
  if (el.dataset.k === undefined) return;
  const s = BSTEPS[+el.dataset.i];
  s[el.dataset.k] = el.value === "" ? "" : Number(el.value);
  // Update the sentence without rebuilding the inputs, so the cursor stays
  // where the user is typing.
  const say = el.closest(".bstep").querySelector(".bstep-say");
  const problem = stepProblem(s);
  say.textContent = problem || PHASES[s.type].say(s);
  say.className = "bstep-say" + (problem ? " bad" : "");
  schedulePreview();
});

$("bsteps").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.mv) {
    const i = +b.dataset.i, j = i + Number(b.dataset.mv);
    [BSTEPS[i], BSTEPS[j]] = [BSTEPS[j], BSTEPS[i]];
  } else if (b.dataset.dup !== undefined) {
    const i = +b.dataset.dup;
    BSTEPS.splice(i + 1, 0, JSON.parse(JSON.stringify(BSTEPS[i])));
  } else if (b.dataset.del !== undefined) {
    BSTEPS.splice(+b.dataset.del, 1);
  } else return;
  renderBuilder();
});

["brepeat", "blimit"].forEach((id) => $(id).addEventListener("input", schedulePreview));

/* ---- live preview of the protocol being built ---- */

function fillBuilderCells() {
  const sel = $("bcell"), keep = sel.value || $("cell").value;
  sel.innerHTML = "";
  CELLS.forEach((c) => {
    const o = document.createElement("option");
    o.value = c.id;
    o.textContent = c.id + " (" + c.capacity_ah + " Ah)";
    sel.appendChild(o);
  });
  if (CELLS.some((c) => c.id === keep)) sel.value = keep;
}
$("bcell").onchange = schedulePreview;
$("bpar").oninput = schedulePreview;

let previewTimer = null, bpreviewSeq = 0;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(builderPreview, 350);
}

function builderMessage(text) {
  $("bchart").innerHTML = '<text x="450" y="90" text-anchor="middle" fill="currentColor" opacity=".55" font-size="13">' +
    esc(text) + "</text>";
  $("btotal").textContent = "";
  $("bnotes").innerHTML = "";
}

async function builderPreview() {
  if (!BSTEPS.length) return builderMessage("Add phases to see the current profile");
  const bad = BSTEPS.findIndex((s) => stepProblem(s) && !/check this|outside/.test(stepProblem(s)));
  if (bad >= 0) return builderMessage("Phase " + (bad + 1) + ": " + stepProblem(BSTEPS[bad]));
  if (!$("bcell").value) return builderMessage("Add a cell in the Cells tab to see the preview");
  const seq = ++bpreviewSeq;
  try {
    const plan = await post("/api/plan-draft", { json: builderJson(), cell: $("bcell").value,
      parallel: Number($("bpar").value) || 1 });
    if (seq !== bpreviewSeq) return;
    drawPlanChart(plan, null, "bchart", "C");
    $("btotal").textContent = (plan.exact ? "Total " : "Total ≈ ") + fmtDur(plan.total_s);
    $("bnotes").innerHTML = plan.notes.map((n) => "<li>" + esc(n) + "</li>").join("");
  } catch (e) {
    if (seq === bpreviewSeq) builderMessage("Preview not available: " + e.message);
  }
}

/* ---- saving ---- */

$("bsave").onclick = async () => {
  if (!BSTEPS.length) return setMsg("bmsg", "Add at least one phase first.", true);
  const bad = BSTEPS.findIndex((s) => stepProblem(s) && !/check this|outside/.test(stepProblem(s)));
  if (bad >= 0) return setMsg("bmsg", "Phase " + (bad + 1) + ": " + stepProblem(BSTEPS[bad]), true);
  const name = $("bname").value.trim();
  if (!name) return setMsg("bmsg", "Give the protocol a name first.", true);
  const exists = TESTS.some((t) => t.value === name);
  if (exists && name !== EDITING &&
      !confirm('A protocol named "' + name + '" already exists. Replace it?\n\nThe old one is kept in config/tests/.trash.')) return;
  const warn = BSTEPS.map((s, i) => [i, stepProblem(s)]).filter(([, p]) => p);
  if (warn.length && !confirm("Please check:\n\n" + warn.map(([i, p]) => "Phase " + (i + 1) + ": " + p).join("\n") +
      "\n\nSave anyway?")) return;
  try {
    const json = builderJson();
    await post("/api/definition", { kind: "test", name: name, json: json });
    EDITING = name;
    $("btitle").textContent = "Editing: " + name;
    $("bnote").hidden = true;
    $("testjson").value = JSON.stringify(json, null, 2);
    $("testname").value = name;
    await bootstrap();
    setMsg("bmsg", 'Saved "' + name + '". It is in the Test list on the Run tab.', false);
  } catch (e) {
    setMsg("bmsg", e.message, true);
  }
};

/* ---- the JSON editor (Advanced) ---- */

$("testsave").onclick = async () => {
  const name = $("testname").value.trim();
  if (TESTS.some((t) => t.value === name) && name !== EDITING &&
      !confirm('A protocol named "' + name + '" already exists. Replace it?\n\nThe old one is kept in config/tests/.trash.')) return;
  await saveDefinition("test", "testname", "testjson", "testmsg");
};


renderBuilder();

/* ---------------- cells ---------------- */

let EDITING_CELL = null;   // file name of the cell open in the form, or null
let CORIG = {};            // the file as loaded, so keys the form does not show survive

// Typical datasheet voltages per chemistry: [V max, V min, nominal, storage].
const CHEM = {
  NMC: [4.2, 2.75, 3.65, 3.8], NCA: [4.2, 2.7, 3.6, 3.7], LCO: [4.2, 3.0, 3.7, 3.8],
  LMO: [4.2, 2.5, 3.7, 3.8], LFP: [3.65, 2.5, 3.2, 3.3], LTO: [2.8, 1.5, 2.4, 2.5],
};
const TESTER_MAX_CHARGE_A = 5, TESTER_MAX_DISCHARGE_A = 20;

function renderCellList() {
  const rows = ["<tr><th>Cell</th><th>Chemistry</th><th>Capacity</th><th>Window</th><th>Description</th><th></th></tr>"];
  CELLS.forEach((c) => {
    rows.push("<tr" + (c.file === EDITING_CELL ? ' class="editing"' : "") + "><td><b>" + esc(c.id) + "</b></td>" +
      '<td><span class="tag">' + esc(c.chemistry || "?") + "</span></td>" +
      '<td class="num">' + c.capacity_ah + " Ah</td>" +
      '<td class="num">' + c.min_v + "-" + c.max_v + " V</td>" +
      '<td class="desc">' + esc(c.description || "") + "</td>" +
      '<td class="acts"><button type="button" class="secondary" data-cedit="' + esc(c.file) + '">Edit</button>' +
      '<button type="button" class="danger" data-cdelete="' + esc(c.file) + '" data-cid="' + esc(c.id) + '">Delete</button></td></tr>');
  });
  if (!CELLS.length) rows.push('<tr><td colspan="6" class="desc">No cells yet.</td></tr>');
  $("clist").innerHTML = rows.join("");
}

$("clist").addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.cedit) return editCell(b.dataset.cedit);
  if (b.dataset.cdelete) {
    const file = b.dataset.cdelete, id = b.dataset.cid;
    if (!confirm('Delete the cell "' + id + '"?\n\nProtocols that name it, and interrupted runs on it, will no longer ' +
        "find it. A copy is kept in config/cells/.trash.")) return;
    try {
      await post("/api/delete-cell", { name: file });
      if (EDITING_CELL === file) newCell();
      await bootstrap();
      setMsg("cmsg", 'Deleted "' + id + '".', false);
    } catch (err) {
      setMsg("cmsg", err.message, true);
    }
  }
});

const CFIELDS = [
  // [input id, path in the file]
  ["c_cap", ["nominal_capacity_ah"]], ["c_vnom", ["nominal_voltage_v"]],
  ["c_vmax", ["voltage", "max_v"]], ["c_vmin", ["voltage", "min_v"]], ["c_vsto", ["voltage", "storage_v"]],
  ["c_imc", ["current", "max_charge_a"]], ["c_imd", ["current", "max_discharge_a"]],
  ["c_isc", ["current", "standard_charge_a"]], ["c_isd", ["current", "standard_discharge_a"]],
  ["c_taper", ["safety", "charge_taper_a"]], ["c_hmax", ["safety", "hard_max_v"]], ["c_hmin", ["safety", "hard_min_v"]],
];
// May be left empty: the loader then derives them, as noted in the box.
const COPTIONAL = ["c_vnom", "c_vsto", "c_isc", "c_isd", "c_taper", "c_hmax", "c_hmin"];

const getPath = (o, p) => p.reduce((a, k) => (a && typeof a === "object" ? a[k] : undefined), o);

function fillCellForm(j) {
  $("c_id").value = j.id || "";
  $("c_desc").value = j.description || "";
  const chem = String(j.chemistry || "NMC").toUpperCase();
  $("c_chem").value = CHEM[chem] ? chem : "Other";
  CFIELDS.forEach(([id, p]) => { const v = getPath(j, p); $(id).value = v === undefined ? "" : v; });
  cellChanged();
}

async function editCell(file) {
  let j;
  try {
    j = (await api("/api/definition?kind=cell&name=" + encodeURIComponent(file))).json;
  } catch (e) {
    return setMsg("cmsg", e.message, true);
  }
  EDITING_CELL = file;
  CORIG = j;
  $("ctitle").textContent = "Editing: " + (j.id || file);
  setMsg("cmsg", "", false);
  fillCellForm(j);
  renderCellList();
  $("cform").scrollIntoView({ behavior: "smooth" });
}

function newCell() {
  EDITING_CELL = null;
  CORIG = {};
  $("ctitle").textContent = "New cell";
  const [vmax, vmin, vnom, vsto] = CHEM.NMC;
  fillCellForm({ chemistry: "NMC", nominal_voltage_v: vnom,
    voltage: { max_v: vmax, min_v: vmin, storage_v: vsto },
    safety: { hard_max_v: +(vmax + 0.05).toFixed(2), hard_min_v: +(vmin - 0.05).toFixed(2) } });
  renderCellList();
}

$("cnew").onclick = () => {
  newCell();
  setMsg("cmsg", "", false);
  $("cform").scrollIntoView({ behavior: "smooth" });
};

$("c_typical").onclick = () => {
  const t = CHEM[$("c_chem").value];
  if (!t) return setMsg("cmsg", "No typical values for this chemistry: enter them from the datasheet.", true);
  if ($("c_vmax").value && !confirm("Replace the voltages with typical " + $("c_chem").value +
      " values?\n\nAlways check them against the datasheet.")) return;
  const [vmax, vmin, vnom, vsto] = t;
  $("c_vmax").value = vmax; $("c_vmin").value = vmin; $("c_vnom").value = vnom; $("c_vsto").value = vsto;
  $("c_hmax").value = +(vmax + 0.05).toFixed(2); $("c_hmin").value = +(vmin - 0.05).toFixed(2);
  cellChanged();
};

const num = (id) => ($(id).value === "" ? null : Number($(id).value));

// The cell as the file will hold it, built over the loaded file.
function cellJson() {
  const j = JSON.parse(JSON.stringify(CORIG));
  j.id = $("c_id").value.trim();
  j.description = $("c_desc").value.trim();
  j.chemistry = $("c_chem").value;
  CFIELDS.forEach(([id, p]) => {
    let o = j;
    p.slice(0, -1).forEach((k) => { if (typeof o[k] !== "object" || !o[k]) o[k] = {}; o = o[k]; });
    const v = num(id), last = p[p.length - 1];
    if (v === null) delete o[last]; else o[last] = v;
  });
  // A key order that reads like the datasheet.
  const order = ["id", "description", "chemistry", "nominal_capacity_ah", "nominal_voltage_v", "voltage", "current", "safety"];
  const out = {};
  order.forEach((k) => { if (j[k] !== undefined) out[k] = j[k]; });
  Object.keys(j).forEach((k) => { if (!(k in out)) out[k] = j[k]; });
  return out;
}

// [level, text]: level "bad" blocks saving, "warn" asks first, "ok" informs.
function cellChecks() {
  const out = [];
  const id = $("c_id").value.trim();
  const v = Object.fromEntries(CFIELDS.map(([i]) => [i, num(i)]));
  if (!id) out.push(["bad", "Give the cell an ID: it is also the file name."]);
  else if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(id)) out.push(["bad", "The ID may hold only letters, digits, dot, dash and underscore."]);
  else {
    const other = CELLS.find((c) => c.id === id && c.file !== EDITING_CELL);
    if (other) out.push(["warn", 'A cell "' + id + '" already exists: saving replaces it.']);
  }
  CFIELDS.forEach(([i]) => {
    if (v[i] === null && !COPTIONAL.includes(i)) out.push(["bad", $(i).closest("label").firstChild.textContent.trim() + " is missing."]);
    else if (v[i] !== null && !(v[i] > 0)) out.push(["bad", $(i).closest("label").firstChild.textContent.trim() + " must be above 0."]);
  });
  const cap = v.c_cap, vmax = v.c_vmax, vmin = v.c_vmin;
  if (vmax !== null && vmin !== null && vmin >= vmax) out.push(["bad", "V min must be below V max."]);
  const hmax = v.c_hmax ?? (vmax !== null ? +(vmax + 0.05).toFixed(3) : null);
  const hmin = v.c_hmin ?? (vmin !== null ? +(vmin - 0.05).toFixed(3) : null);
  if (hmax !== null && vmax !== null && hmax < vmax) out.push(["bad", "Hard max V must be at or above V max."]);
  if (hmin !== null && vmin !== null && hmin > vmin) out.push(["bad", "Hard min V must be at or below V min."]);
  if (hmax !== null && vmax !== null && hmax - vmax > 0.1) out.push(["warn", "Hard max V is " + (hmax - vmax).toFixed(2) + " V above V max: the cell could be overcharged before the emergency stop."]);
  if (hmin !== null && vmin !== null && vmin - hmin > 0.2) out.push(["warn", "Hard min V is " + (vmin - hmin).toFixed(2) + " V below V min: the cell could be overdischarged before the emergency stop."]);
  [["c_vnom", "Nominal voltage"], ["c_vsto", "Storage voltage"]].forEach(([i, name]) => {
    if (v[i] !== null && vmax !== null && vmin !== null && (v[i] < vmin || v[i] > vmax)) out.push(["warn", name + " is outside V min-V max."]);
  });
  const t = CHEM[$("c_chem").value];
  if (t && vmax !== null && vmax > t[0] + 0.05) out.push(["warn", "V max " + vmax + " V is above the usual " + t[0] + " V for " + $("c_chem").value + ": check the datasheet."]);
  if (t && vmin !== null && vmin < t[1] - 0.25) out.push(["warn", "V min " + vmin + " V is below the usual " + t[1] + " V for " + $("c_chem").value + ": check the datasheet."]);
  if (v.c_isc !== null && v.c_imc !== null && v.c_isc > v.c_imc) out.push(["warn", "Standard charge is above max charge."]);
  if (v.c_isd !== null && v.c_imd !== null && v.c_isd > v.c_imd) out.push(["warn", "Standard discharge is above max discharge."]);
  if (cap > 0) {
    out.push(["ok", "1C = " + cap.toFixed(3) + " A."]);
    if (v.c_imc > TESTER_MAX_CHARGE_A) out.push(["ok", "The tester charges at most " + TESTER_MAX_CHARGE_A + " A (" + (TESTER_MAX_CHARGE_A / cap).toFixed(2) + "C on this cell): faster charges are capped."]);
    if (v.c_imd > TESTER_MAX_DISCHARGE_A) out.push(["ok", "The tester discharges at most " + TESTER_MAX_DISCHARGE_A + " A: faster discharges are capped."]);
    if (v.c_taper === null) out.push(["ok", "End of CV charge left empty: " + (0.02 * cap).toFixed(3) + " A (C/50) is used."]);
  }
  if (v.c_hmax === null && vmax !== null) out.push(["ok", "Hard max V left empty: V max + 0.05 V is used."]);
  if (v.c_hmin === null && vmin !== null) out.push(["ok", "Hard min V left empty: V min - 0.05 V is used."]);
  return out;
}

function drawCellChart() {
  const vmax = num("c_vmax"), vmin = num("c_vmin");
  const svg = $("cchart");
  if (vmax === null || vmin === null || !(vmax > vmin)) {
    svg.innerHTML = '<text x="450" y="60" text-anchor="middle" fill="currentColor" opacity=".55" font-size="13">' +
      "Enter V max and V min to see the window</text>";
    return;
  }
  const hmax = num("c_hmax") ?? vmax + 0.05, hmin = num("c_hmin") ?? vmin - 0.05;
  const lo = Math.min(hmin, vmin) - 0.25, hi = Math.max(hmax, vmax) + 0.25;
  const W = 900, L = 10, R = 10, y0 = 36, h = 22;
  const x = (val) => L + ((val - lo) / (hi - lo)) * (W - L - R);
  const p = [];
  const band = (a, b, color, op) => p.push('<rect x="' + x(a).toFixed(1) + '" y="' + y0 + '" width="' +
    Math.max(x(b) - x(a), 0).toFixed(1) + '" height="' + h + '" fill="' + color + '" opacity="' + op + '"/>');
  band(lo, hmin, "var(--bad)", 0.55); band(hmin, vmin, "var(--warn)", 0.45);
  band(vmin, vmax, "var(--chg)", 0.45);
  band(vmax, hmax, "var(--warn)", 0.45); band(hmax, hi, "var(--bad)", 0.55);
  // Labels in rows so they never collide: normal limits just below the
  // bar, emergency stops one row lower, nominal and storage above it.
  const tick = (val, label, row, strong) => {
    const xv = x(val), above = row < 0;
    const ty = above ? y0 - 8 + (row + 1) * 14 : y0 + h + 4 + row * 15;
    p.push('<line x1="' + xv.toFixed(1) + '" y1="' + (above ? ty + 3 : y0) + '" x2="' + xv.toFixed(1) +
      '" y2="' + (above ? y0 + h : ty - 10) + '" stroke="currentColor" stroke-width="' + (strong ? 1.6 : 1) + '"' +
      (strong ? "" : ' stroke-dasharray="3 2"') + ' opacity="' + (strong ? 0.9 : 0.6) + '"/>');
    const anchor = xv < 60 ? "start" : xv > W - 60 ? "end" : "middle";
    p.push('<text x="' + xv.toFixed(1) + '" y="' + ty + '" text-anchor="' + anchor +
      '" font-size="11" fill="currentColor">' + esc(label) + "</text>");
  };
  const same = (a, b) => Math.abs(a - b) < 0.0005;
  tick(vmin, "min " + vmin.toFixed(2) + (same(hmin, vmin) ? " = stop" : ""), 1, true);
  tick(vmax, "max " + vmax.toFixed(2) + (same(hmax, vmax) ? " = stop" : ""), 1, true);
  if (!same(hmin, vmin)) tick(hmin, "stop " + hmin.toFixed(2), 2, true);
  if (!same(hmax, vmax)) tick(hmax, "stop " + hmax.toFixed(2), 2, true);
  const vnom = num("c_vnom"), vsto = num("c_vsto");
  if (vnom !== null) tick(vnom, "nominal " + vnom.toFixed(2), -1, false);
  if (vsto !== null) tick(vsto, "storage " + vsto.toFixed(2),
    vnom !== null && Math.abs(x(vsto) - x(vnom)) < 110 ? -2 : -1, false);
  svg.innerHTML = p.join("");
}

function cellChanged() {
  const cap = num("c_cap");
  document.querySelectorAll(".crate").forEach((el) => {
    const a = num(el.dataset.of);
    el.textContent = cap > 0 && a !== null ? "= " + (a / cap).toFixed(a / cap < 0.1 ? 3 : 2) + "C" : "";
  });
  const checks = cellChecks();
  $("cchecks").innerHTML = checks.map(([lvl, t]) => '<li class="' + lvl + '">' + esc(t) + "</li>").join("");
  $("csum").textContent = cap > 0 ? cap + " Ah · 1C = " + cap.toFixed(3) + " A" : "";
  drawCellChart();
}

document.querySelectorAll("#cform input, #cform select").forEach((el) => el.addEventListener("input", cellChanged));

$("csave").onclick = async () => {
  const checks = cellChecks();
  const bad = checks.filter(([l]) => l === "bad");
  if (bad.length) return setMsg("cmsg", bad[0][1], true);
  const warn = checks.filter(([l]) => l === "warn");
  if (warn.length && !confirm("Please check:\n\n" + warn.map(([, t]) => "- " + t).join("\n") + "\n\nSave anyway?")) return;
  const j = cellJson();
  const file = j.id;                      // the file is named after the cell
  // Replacing another cell with the same id: delete its file first, so the
  // id stays unique (the server refuses a duplicate).
  const other = CELLS.find((c) => c.id === file && c.file !== file);
  if (EDITING_CELL && file !== EDITING_CELL && !(other && other.file === EDITING_CELL) &&
      !confirm('The ID changed: this saves a new cell "' + file + '" and keeps "' + EDITING_CELL + '" as it is. Continue?')) return;
  try {
    if (other) await post("/api/delete-cell", { name: other.file });
    await post("/api/definition", { kind: "cell", name: file, json: j });
    EDITING_CELL = file;
    CORIG = j;
    $("ctitle").textContent = "Editing: " + file;
    await bootstrap();
    setMsg("cmsg", 'Saved "' + file + '". It is in the Cell list on the Run tab.', false);
  } catch (e) {
    setMsg("cmsg", e.message, true);
  }
};

newCell();

window.addEventListener("beforeunload", (e) => {
  if (running) {
    e.preventDefault();
    e.returnValue = "A test is running. Closing this page does not stop it.";
  }
});

bootstrap().then(poll).catch((e) => flash($("status"), e.message, true));
