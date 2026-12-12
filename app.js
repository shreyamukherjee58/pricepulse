// Price Pulse frontend (plain JavaScript, no external runtime dependencies)

const API_BASE = window.location.protocol === "file:" ? "http://localhost:8000" : "";

const SAMPLE_CSV = `sku,name,size,unit,cost,price,units_prev,units_now
GL-001,Organic Aloe Gel 200 ml,200,ml,150,299,120,70
GL-002,Organic Granola Honey Oats 400 g,400,g,180,219,200,260
GL-003,Organic Coconut Oil 500 ml,500,ml,210,330,90,88
GL-004,Organic Turmeric Face Wash 100 ml,100,ml,60,189,40,45`;

let STATE = null;
let selectedSku = null;
let activeFilter = "all";
let searchQuery = "";

// ---------- helpers ----------
const $ = (id) => document.getElementById(id);

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const fmt = (n, d = 0) =>
  n == null || Number.isNaN(Number(n)) ? "–" :
  Number(n).toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d });

const rs = (n) => (n == null ? "–" : "\u20B9" + fmt(n, 0));

const pct = (n, d = 1) => (n == null ? "–" : (n > 0 ? "+" : "") + fmt(n, d) + "%");

const badge = (cls, text) => `<span class="badge ${esc(cls)}">${esc(text)}</span>`;

const elasticityText = () =>
  STATE?.elasticity_range ? `${STATE.elasticity_range[0]} to ${STATE.elasticity_range[1]}` : "-0.8 to -1.5";

function toast(text, isErr = false) {
  const box = $("toast-container");
  const el = document.createElement("div");
  el.className = "toast" + (isErr ? " err" : "");
  el.textContent = text;
  box.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(8px)";
    el.style.transition = "all 0.2s ease";
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

function sayModal(text, isErr = false) {
  const el = $("msg");
  el.textContent = text;
  el.className = isErr ? "neg" : "pos";
}

// ---------- API ----------
async function api(path, body) {
  const opts = body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
  const res = await fetch(API_BASE + path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function ping() {
  const el = $("status");
  try {
    await api("/api/health");
    el.innerHTML = `<span class="dot"></span>Backend connected`;
    el.className = "pill ok";
  } catch {
    el.innerHTML = `<span class="dot"></span>Backend unreachable`;
    el.className = "pill bad";
  }
}

async function refresh(startedAt) {
  STATE = await api("/api/state");
  if (!STATE.products.some((p) => p.sku === selectedSku)) {
    selectedSku = STATE.products.length ? STATE.products[0].sku : null;
  }
  render();
  if (startedAt) {
    const secs = ((performance.now() - startedAt) / 1000).toFixed(2);
    const t = $("timer");
    t.textContent = `Insight ready in ${secs} s`;
    t.hidden = false;
  }
}

// ---------- rendering ----------
function render() {
  if (!STATE) return;
  $("asof").textContent = `Data as of ${STATE.as_of} · all competitor data is synthetic`;
  renderSummary();
  renderFilterPills();
  renderTable();
  renderRecs();
  renderHeld();
  renderMatches();
  renderWhatif();
  renderDecisions();
}

function renderSummary() {
  const s = STATE.summary;
  const rules = STATE.rules || { min_margin: 25, max_products: 150 };
  const card = ({ label, value, sub, cls = "", filter = null }) => {
    const active = filter && activeFilter === filter ? " active-filter" : "";
    const clickAttr = filter ? `data-kpi-filter="${esc(filter)}"` : "";
    return `
      <div class="kpi-card ${cls}${filter ? " clickable" : ""}${active}" ${clickAttr}>
        <div class="kpi-top">
          <span class="kpi-label">${esc(label)}</span>
        </div>
        <div class="kpi-value">${esc(value)}</div>
        <div class="kpi-sub">${esc(sub)}</div>
      </div>`;
  };

  $("summary").innerHTML =
    card({ label: "Total SKUs", value: s.total, sub: `of ${rules.max_products} Pro limit`, filter: "all" }) +
    card({ label: "Raise Opportunities", value: s.raise, sub: "Margin or demand signal", cls: "raise", filter: "raise" }) +
    card({ label: "Lower Alerts", value: s.lower, sub: "Overpriced + falling sales", cls: "lower", filter: "lower" }) +
    card({ label: "Hold / Optimal", value: s.hold, sub: "Within bounds or held", cls: "hold", filter: "hold" }) +
    card({
      label: "Floor Compliance",
      value: `${s.floor_ok}/${s.total}`,
      sub: `Proposals ≥ ${fmt(rules.min_margin, 0)}% floor`,
      cls: "guard",
    });
}

function renderFilterPills() {
  document.querySelectorAll(".filter-pill[data-filter]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.filter === activeFilter);
  });
}

function positionInfo(p) {
  const m = p.market;
  if (m.n_valid === 0) return { label: "No fresh data", cls: "" };
  if (p.price > m.high) return { label: "Above market", cls: "above" };
  if (p.price < m.low) return { label: "Below market", cls: "below" };
  return { label: "In range", cls: "in" };
}

function renderRangeBar(p) {
  const m = p.market;
  if (m.n_valid === 0) {
    return `<span class="muted">No fresh verified comps</span>`;
  }
  const minVal = Math.min(m.low, p.price) * 0.94;
  const maxVal = Math.max(m.high, p.price) * 1.06;
  const span = Math.max(maxVal - minVal, 1);
  const toPct = (v) => Math.max(2, Math.min(98, ((v - minVal) / span) * 100));

  const left = toPct(m.low);
  const right = toPct(m.high);
  const med = toPct(m.median);
  const ours = toPct(p.price);
  const posCls = p.price > m.high ? "above" : p.price < m.low ? "below" : "";

  return `
    <div class="range-viz" title="Our price ${rs(p.price)} vs market ${rs(m.low)}–${rs(m.high)} (median ${rs(m.median)})">
      <div class="range-track">
        <div class="range-band" style="left:${left.toFixed(1)}%; width:${Math.max(2, right - left).toFixed(1)}%"></div>
        <div class="range-median" style="left:${med.toFixed(1)}%"></div>
        <div class="range-ours ${posCls}" style="left:${ours.toFixed(1)}%"></div>
      </div>
      <div class="range-nums">
        <span>${rs(m.low)}</span>
        <span>Med <strong>${rs(m.median)}</strong></span>
        <span>${rs(m.high)}</span>
      </div>
    </div>`;
}

function marginClass(p) {
  const rules = STATE.rules || { min_margin: 25, thin_margin: 30 };
  if (p.margin < rules.min_margin - 1e-6) return "breach";
  if (p.margin < rules.thin_margin) return "thin";
  return "healthy";
}

function renderTable() {
  const q = searchQuery.trim().toLowerCase();
  const rows = STATE.products.filter((p) => {
    const matchesFilter = activeFilter === "all" || p.rec.action === activeFilter;
    const matchesSearch = !q || p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q);
    return matchesFilter && matchesSearch;
  });

  if (!rows.length) {
    $("tbody").innerHTML = `
      <tr>
        <td colspan="8">
          <div class="empty-state">No products match the current filter.</div>
        </td>
      </tr>`;
    return;
  }

  $("tbody").innerHTML = rows.map((p) => {
    const pos = positionInfo(p);
    const trendCls = p.trend_pct < 0 ? "neg" : p.trend_pct > 0 ? "pos" : "muted";
    const trendArrow = p.trend_pct > 0 ? "▲" : p.trend_pct < 0 ? "▼" : "•";
    return `
      <tr data-sku="${esc(p.sku)}" class="${p.sku === selectedSku ? "sel" : ""}">
        <td>
          <div class="prod-name">${esc(p.name)}</div>
          <div class="prod-meta">
            <span class="sku-tag">${esc(p.sku)}</span>
            <span>${fmt(p.size)} ${esc(p.unit)}</span>
          </div>
        </td>
        <td class="num">
          <div class="price-main">${rs(p.price)}</div>
          <div class="price-sub">Floor ${rs(p.floor ?? p.rec.floor)}</div>
        </td>
        <td class="num">
          <div class="mono">${rs(p.cost)}</div>
          <div><span class="margin-pill ${marginClass(p)}">${fmt(p.margin, 1)}%</span></div>
        </td>
        <td class="num">
          <span class="trend-chip ${trendCls}">${trendArrow} ${pct(p.trend_pct)}</span>
          <div class="price-sub">${fmt(p.units_prev)} → ${fmt(p.units_now)} u</div>
        </td>
        <td class="range-col">${renderRangeBar(p)}</td>
        <td class="num mono">${p.market.n_valid}<span class="muted">/${p.market.rows.length}</span></td>
        <td><span class="pos-tag ${pos.cls}">${esc(pos.label)}</span></td>
        <td>${badge(p.rec.action, p.rec.action)}</td>
      </tr>`;
  }).join("");
}

function renderRecs() {
  const recs = STATE.products.filter((p) => p.rec.action !== "hold");
  $("rec-count").textContent = recs.length;

  if (!recs.length) {
    $("recs").innerHTML = `<div class="empty-state">No price changes recommended right now. All products are within guardrails and market targets.</div>`;
    return;
  }

  $("recs").innerHTML = recs.map((p) => {
    const r = p.rec;
    const s = p.scenario;
    const deltaPct = r.old_price ? ((r.new_price - r.old_price) / r.old_price) * 100 : 0;
    let be = "n/a";
    if (s && s.breakeven_change != null) {
      const b = s.breakeven_change * 100;
      be = `${b >= 0 ? "rise" : "fall"} by up to ${fmt(Math.abs(b), 0)}%`;
    }
    return `
      <article class="rec ${esc(r.action)}">
        <div class="rec-head">
          <div class="rec-title">
            <span>${esc(p.name)}</span>
            ${badge(r.action, r.action)}
          </div>
          <div class="price-move">
            <span class="old">${rs(r.old_price)}</span>
            <span>→</span>
            <span class="new">${rs(r.new_price)}</span>
            <span class="muted">(${pct(deltaPct, 1)})</span>
          </div>
        </div>

        <ul class="reasons">${r.reasons.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>

        <div class="metric-strip">
          <div class="metric-cell">
            <div class="label">Gross margin</div>
            <div class="val">${fmt(r.margin_old, 1)}% → <strong>${fmt(r.margin_new, 1)}%</strong></div>
          </div>
          <div class="metric-cell">
            <div class="label">Profit / unit</div>
            <div class="val">${rs(r.gp_unit_old)} → <strong>${rs(r.gp_unit_new)}</strong></div>
          </div>
          <div class="metric-cell">
            <div class="label">Your floor</div>
            <div class="val"><strong>${rs(r.floor)}</strong></div>
          </div>
        </div>

        ${s ? `
        <div class="scenario ${esc(r.action)}">
          <div class="scenario-head">
            <span class="label">90-day gross profit test</span>
            <span class="muted">ASSUMED elasticity ${esc(elasticityText())}</span>
          </div>
          <div><strong>${rs(s.gp_low)}</strong> to <strong>${rs(s.gp_high)}</strong> vs ${rs(s.gp_old)} today.</div>
          <div class="muted">To maintain today's gross profit, unit volume must ${be}. A sensitivity test, not a forecast.</div>
        </div>` : ""}

        <div class="muted" style="margin-top:8px; font-size:12px;">${esc(r.note)}</div>

        <div class="actions">
          <button class="accept" data-act="accept" data-sku="${esc(p.sku)}" data-price="${r.new_price}">Accept ${rs(r.new_price)}</button>
          <button class="reject" data-act="reject" data-sku="${esc(p.sku)}" data-price="${r.new_price}">Reject</button>
        </div>
      </article>`;
  }).join("");
}

function renderHeld() {
  const held = STATE.products.filter((p) => p.rec.action === "hold");
  $("held-count").textContent = held.length;
  $("held").innerHTML = held.length
    ? held.map((p) => `<li><strong>${esc(p.name)}</strong> (${esc(p.sku)}): ${esc(p.rec.reasons.join(" "))}</li>`).join("")
    : `<li class="muted">No products currently held.</li>`;
}

function renderMatches() {
  const p = STATE.products.find((x) => x.sku === selectedSku);
  if (!p) {
    $("match-title").textContent = "Select a product to inspect listings";
    $("match-meta").innerHTML = "";
    $("match-body").innerHTML = `<div class="empty-state">No product selected.</div>`;
    return;
  }

  $("match-title").textContent = `${p.name} · Our pack ${fmt(p.size)} ${p.unit}`;
  const m = p.market;
  $("match-meta").innerHTML = m.n_valid > 0
    ? `
      <span class="meta-chip">Low ${rs(m.low)}</span>
      <span class="meta-chip">Median ${rs(m.median)}</span>
      <span class="meta-chip">High ${rs(m.high)}</span>
      <span class="meta-chip">${m.n_valid} used</span>`
    : `<span class="meta-chip">0 valid comps</span>`;

  const rows = m.rows;
  if (!rows.length) {
    $("match-body").innerHTML = `<div class="empty-state">No competitor listings found for ${esc(p.sku)}.</div>`;
    return;
  }

  $("match-body").innerHTML = `
    <div class="comp-list">
      ${rows.map((r) => `
        <div class="comp-card ${r.fresh ? "" : "stale"}">
          <div class="comp-top">
            <div class="comp-store-row">
              <span class="comp-store">${esc(r.store)}</span>
              ${badge(r.status, r.status)}
              ${r.fresh ? badge("fresh", `Fresh · ${r.age}d`) : badge("stale-badge", `Stale · ${r.age}d`)}
            </div>
            <div class="comp-price-row">
              <div class="match-bar" title="Match score">
                <div class="match-meter ${esc(r.status)}"><span style="width:${r.score}%"></span></div>
                <span class="mono" style="font-size:12px;">${r.score}%</span>
              </div>
              <span class="comp-equiv">${rs(r.equiv)}</span>
            </div>
          </div>
          <div class="comp-title">${esc(r.title)} <span class="muted">(listed ${rs(r.listed)})</span></div>
          <div class="comp-meta">
            <span><strong>${esc(r.source)}</strong> · ${esc(r.why)}</span>
            <span class="mono">${esc(r.observed)}</span>
          </div>
        </div>`).join("")}
    </div>
    <p class="muted" style="margin:10px 0 0; font-size:12px;">
      Only fresh "auto" matches (&ge;90% similarity, &le;${STATE.rules?.stale_days ?? 14} days old) count toward the market median (${m.n_valid} used).
    </p>`;
}

function renderWhatif() {
  const sel = $("wi-sku");
  const prevVal = sel.value;
  sel.innerHTML = STATE.products
    .map((p) => `<option value="${esc(p.sku)}">${esc(p.name)} (${esc(p.sku)})</option>`)
    .join("");

  if (selectedSku && STATE.products.some((p) => p.sku === selectedSku)) {
    sel.value = selectedSku;
  } else if (prevVal && STATE.products.some((p) => p.sku === prevVal)) {
    sel.value = prevVal;
  }

  const p = STATE.products.find((x) => x.sku === sel.value);
  const matchBtn = $("wi-match-median");
  if (matchBtn) {
    matchBtn.disabled = !(p && p.market && p.market.median != null);
  }
  runWhatif();
}

async function runWhatif() {
  const sku = $("wi-sku").value;
  const change = Number($("wi-pct").value);
  $("wi-pct-label").textContent = pct(change, 0);
  if (!sku) return;

  const p = STATE.products.find((x) => x.sku === sku);
  try {
    const s = await api("/api/whatif", { sku, change_pct: change });
    const simMargin = p ? ((s.new_price - p.cost) / s.new_price) * 100 : null;
    $("wi-out").innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:baseline; flex-wrap:wrap; gap:8px;">
        <div>
          Simulated price: <strong class="mono" style="font-size:18px;">${rs(s.new_price)}</strong>
          <span class="muted">(${pct(change, 0)} from ${rs(s.old_price)})</span>
        </div>
        ${simMargin != null ? `<span class="margin-pill ${s.below_floor ? "breach" : "healthy"}">Margin ${fmt(simMargin, 1)}%</span>` : ""}
      </div>

      ${s.below_floor ? `
      <div class="floor-alert">
        <span>⚠ Below your margin floor of ${rs(s.floor)} — blocked by server guardrail.</span>
      </div>` : ""}

      <div class="sim-grid">
        <div class="sim-card">
          <div class="label">90-day revenue</div>
          <div class="val">${rs(s.rev_low)} – ${rs(s.rev_high)}</div>
          <div class="muted" style="font-size:12px;">vs ${rs(s.rev_old)} today</div>
        </div>
        <div class="sim-card">
          <div class="label">90-day gross profit</div>
          <div class="val">${rs(s.gp_low)} – ${rs(s.gp_high)}</div>
          <div class="muted" style="font-size:12px;">vs ${rs(s.gp_old)} today</div>
        </div>
      </div>

      <div class="muted" style="margin-top:10px; font-size:12px;">
        Assumes constant elasticity ${esc(elasticityText())}. Not measured. Not a forecast.
      </div>`;
  } catch (err) {
    $("wi-out").innerHTML = `<div class="floor-alert">${esc(err.message)}</div>`;
  }
}

function renderDecisions() {
  const d = STATE.decisions;
  $("decision-count").textContent = d.length;
  $("decisions").innerHTML = d.length
    ? d.map((x) => `
      <li class="decision-item">
        <div class="decision-left">
          <div><strong>${esc(x.name)}</strong> <span class="sku-tag">${esc(x.sku)}</span></div>
          <div class="decision-time">${esc(x.time)} · ${rs(x.old_price)} → ${rs(x.proposed)}</div>
        </div>
        ${badge(x.accepted ? "raise" : "lower", x.accepted ? "Accepted" : "Rejected")}
      </li>`).join("")
    : `<li class="empty-state">No pricing decisions logged yet.</li>`;
}

// ---------- modal & CSV helpers ----------
function openModal() {
  $("msg").textContent = "";
  $("upload-modal").hidden = false;
}

function closeModal() {
  $("upload-modal").hidden = true;
}

function exportCsv() {
  if (!STATE || !STATE.products.length) return;
  const header = ["sku", "name", "size", "unit", "cost", "price", "margin_pct", "market_low", "market_median", "market_high", "rec_action", "rec_price"];
  const lines = [header.join(",")];
  for (const p of STATE.products) {
    const safeName = `"${String(p.name).replace(/"/g, '""')}"`;
    lines.push([
      p.sku, safeName, p.size, p.unit, p.cost, p.price, p.margin,
      p.market.low ?? "", p.market.median ?? "", p.market.high ?? "",
      p.rec.action, p.rec.new_price,
    ].join(","));
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `price-pulse-${STATE.as_of}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  toast("Exported price-pulse CSV.");
}

// ---------- actions ----------
async function upload() {
  const t0 = performance.now();
  try {
    const r = await api("/api/catalogue", { csv: $("csv").value });
    selectedSku = null;
    await refresh(t0);
    closeModal();
    toast(`Loaded ${r.count} products into Price Pulse.`);
  } catch (err) {
    sayModal(err.message, true);
  }
}

async function reset() {
  try {
    await api("/api/reset", {});
    $("csv").value = SAMPLE_CSV;
    selectedSku = null;
    activeFilter = "all";
    searchQuery = "";
    $("search").value = "";
    $("wi-pct").value = "-5";
    await refresh();
    toast("Demo reset to GreenLeaf sample data.");
  } catch (err) {
    toast(err.message, true);
  }
}

async function decide(e) {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const accepted = btn.dataset.act === "accept";
  try {
    await api("/api/decision", {
      sku: btn.dataset.sku,
      proposed: Number(btn.dataset.price),
      accepted,
    });
    await refresh();
    toast(accepted ? "Price change accepted and applied." : "Proposal rejected and logged.");
  } catch (err) {
    toast(err.message, true);
  }
}

function selectSku(sku) {
  if (!sku || sku === selectedSku) return;
  selectedSku = sku;
  document.querySelectorAll("#tbody tr[data-sku]").forEach((tr) => {
    tr.classList.toggle("sel", tr.dataset.sku === selectedSku);
  });
  renderMatches();
  renderWhatif();
}

// ---------- init ----------
function init() {
  $("csv").value = SAMPLE_CSV;

  // Header & modal buttons
  $("btn-open-upload").onclick = openModal;
  $("btn-close-upload").onclick = closeModal;
  $("upload-modal").onclick = (e) => {
    if (e.target === $("upload-modal")) closeModal();
  };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("upload-modal").hidden) closeModal();
  });

  $("btn-browse-file").onclick = () => $("file").click();
  $("btn-load-sample").onclick = () => {
    $("csv").value = SAMPLE_CSV;
    sayModal("Sample CSV restored in editor.");
  };
  $("btn-upload").onclick = upload;
  $("btn-reset").onclick = reset;
  $("btn-export").onclick = exportCsv;

  // File input & drag-and-drop
  $("file").onchange = async (e) => {
    const f = e.target.files[0];
    if (f) {
      $("csv").value = await f.text();
      sayModal(`Loaded "${f.name}" into editor. Click Apply catalogue.`);
    }
  };
  const dz = $("drop-zone");
  dz.ondragover = (e) => { e.preventDefault(); dz.classList.add("dragover"); };
  dz.ondragleave = () => dz.classList.remove("dragover");
  dz.ondrop = async (e) => {
    e.preventDefault();
    dz.classList.remove("dragover");
    const f = e.dataTransfer.files[0];
    if (f) {
      $("csv").value = await f.text();
      sayModal(`Loaded "${f.name}" into editor. Click Apply catalogue.`);
    }
  };

  // Search & filters
  $("search").oninput = (e) => {
    searchQuery = e.target.value;
    renderTable();
  };

  document.querySelectorAll(".filter-pill[data-filter]").forEach((btn) => {
    btn.onclick = () => {
      activeFilter = btn.dataset.filter;
      renderSummary();
      renderFilterPills();
      renderTable();
    };
  });

  $("summary").onclick = (e) => {
    const card = e.target.closest("[data-kpi-filter]");
    if (!card) return;
    activeFilter = card.dataset.kpiFilter;
    renderSummary();
    renderFilterPills();
    renderTable();
  };

  // Row selection & recommendations
  $("tbody").onclick = (e) => {
    const tr = e.target.closest("tr[data-sku]");
    if (tr) selectSku(tr.dataset.sku);
  };
  $("recs").onclick = decide;

  // What-if simulator
  $("wi-sku").onchange = (e) => selectSku(e.target.value);
  $("wi-pct").oninput = runWhatif;

  document.querySelectorAll(".preset-row .chip[data-pct]").forEach((btn) => {
    btn.onclick = () => {
      $("wi-pct").value = btn.dataset.pct;
      runWhatif();
    };
  });

  $("wi-match-median").onclick = () => {
    const p = STATE?.products.find((x) => x.sku === $("wi-sku").value);
    if (!p || !p.market || p.market.median == null) return;
    const rawPct = Math.round(((p.market.median / p.price) - 1) * 100);
    const clamped = Math.max(-20, Math.min(20, rawPct));
    $("wi-pct").value = String(clamped);
    if (rawPct !== clamped) {
      toast(`Market median is ${pct(rawPct, 0)} away; slider clamped to ${pct(clamped, 0)}.`);
    }
    runWhatif();
  };

  ping();
  refresh().catch((err) => toast(err.message, true));
}

document.addEventListener("DOMContentLoaded", init);
