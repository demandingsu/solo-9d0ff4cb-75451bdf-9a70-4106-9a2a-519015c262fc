/* 展厅播放器黑屏排查台前端逻辑（原生 JS，无构建依赖）。
 *
 * 异步协议（改造后）：
 * - 录入/清空读数、登记重启、重置、换表都调用 ?mode=async 接口，
 *   服务端只保存现场并立即返回（含新的 epoch/revision/state_token），
 *   推荐由每会话唯一的后台计算生成；
 * - 本页用 GET /api/analysis 轮询，只有 analysis_token 与当前
 *   state_token 完全一致的分析才允许渲染，因此迟到的旧结论/建议
 *   （哪怕换表前后检查 id 相同）都不会出现；
 * - 计算期间矩阵仍可连续录入；保存确认走行内“保存中/已保存”提示；
 * - 计算失败显示错误卡并可重试当前 state_token，现场输入不受影响。
 */
"use strict";

let DATA = null;
/* 最近一次渲染所对应的案例 epoch；用于判断焦点/草稿保护能否跨重绘保留。 */
let renderedEpoch = null;

/* 客户端操作序号：防止响应乱序 / 跨 epoch（重置、换表）的旧应答回滚页面。 */
let opSeq = 0;
let appliedOpSeq = 0;

/* 分析轮询控制（同一时刻最多一个轮询请求）。 */
let pollTimer = null;
let pollInFlight = false;
let pollFailCount = 0;

const $ = (id) => document.getElementById(id);

function esc(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function fmtDuration(sec) {
  if (sec == null) return "—";
  const s = Number(sec);
  if (!isFinite(s)) return "—";
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  return r === 0 ? `${m} 分钟` : `${m} 分 ${r} 秒`;
}

function phaseLabel(p) {
  return p === "post" ? "重启后" : "重启前";
}

function toast(msg, isError) {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast" + (isError ? " error" : "");
  t.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { t.hidden = true; }, 3200);
}

async function api(path, options) {
  const resp = await fetch(path, Object.assign({
    headers: { "Content-Type": "application/json" },
  }, options || {}));
  let payload = null;
  const text = await resp.text();
  if (text) {
    try { payload = JSON.parse(text); } catch (_e) { payload = { error: text }; }
  }
  if (!resp.ok) {
    const err = new Error((payload && (payload.error || payload.errors && payload.errors.join("；")))
      || `请求失败（${resp.status}）`);
    err.status = resp.status;
    err.payload = payload;
    throw err;
  }
  return payload;
}

/* ---------------- 状态套用与过期防护 ---------------- */
function nextOpSeq() {
  opSeq += 1;
  return opSeq;
}

function canApplyPayload(p, seq) {
  if (!DATA) return true;
  if (!p) return false;
  if (p.epoch === DATA.epoch) {
    // 同一代案例：只接受更新（或同版本）的服务端状态，防止旧应答回滚输入。
    return Number(p.revision || 0) >= Number(DATA.revision || 0);
  }
  // epoch 不同 = 发生过重置/换表/服务端新建会话：
  // 只有不早于“最后一次已套用操作”的应答才能换代，旧代迟到应答直接丢弃。
  return typeof seq === "number" && seq >= appliedOpSeq;
}

function applyStatePayload(p, seq) {
  if (!canApplyPayload(p, seq)) return false;
  DATA = p;
  if (typeof seq === "number") appliedOpSeq = Math.max(appliedOpSeq, seq);
  return true;
}

/** 只有与当前 state_token 对得上的 ready 分析才是可渲染的“新结论”。 */
function freshAnalysis() {
  if (!DATA || !DATA.analysis) return null;
  if (DATA.analysis_status === "ready" && DATA.analysis_token === DATA.state_token) {
    return DATA.analysis;
  }
  return null;
}

async function refresh(opts) {
  const seq = nextOpSeq();
  try {
    const payload = await api("/api/state?mode=async");
    if (applyStatePayload(payload, seq)) {
      rerender();
      kickPolling();
    }
  } catch (e) {
    if (opts && opts.silent) {
      kickPolling(1000);
    } else {
      $("matrix-slot").innerHTML =
        `<p class="loading" style="color:var(--red)">载入状态失败：${esc(e.message)}</p>`;
    }
  }
}

/* ---------------- 分析轮询 ---------------- */
function isSettled() {
  return !!DATA
    && DATA.analysis_status === "ready"
    && DATA.analysis_token === DATA.state_token;
}

function kickPolling(delay) {
  if (pollTimer) return;
  if (!DATA || isSettled()) return;
  pollTimer = setTimeout(() => {
    pollTick().catch((e) => {
      // 不让轮询循环因偶发渲染异常彻底停摆
      console.warn("analysis poll iteration failed:", e);
      pollInFlight = false;
      kickPolling(800);
    });
  }, typeof delay === "number" ? delay : 160);
}

async function pollTick() {
  pollTimer = null;
  if (!DATA || isSettled()) return;
  if (pollInFlight) { kickPolling(180); return; }
  pollInFlight = true;
  let p;
  try {
    p = await api("/api/analysis");
    pollFailCount = 0;
  } catch (_e) {
    pollInFlight = false;
    pollFailCount += 1;
    // 网络抖动时不要刷错误卡，按退避继续轮询。
    kickPolling(Math.min(2000, 400 * pollFailCount));
    return;
  }
  pollInFlight = false;
  if (!DATA) return;

  if (p.epoch !== DATA.epoch || p.state_token !== DATA.state_token) {
    // 服务端已有本页不知道的更新状态（例如另一标签页操作）：整状态重同步。
    await refresh({ silent: true });
    return;
  }

  DATA.analysis_status = p.analysis_status;
  DATA.analysis_error = p.analysis_error;
  DATA.analysis_token = p.analysis_token;
  DATA.spent_seconds = p.spent_seconds;
  DATA.server_now = p.server_now;
  // 服务端只在 analysis_token === state_token 时给出 analysis，否则为 null，
  // 因此这里不可能拿到可渲染的旧结论。
  DATA.analysis = p.analysis;

  if (p.analysis_status === "pending" || p.analysis_status === "computing"
      || p.analysis_status === "idle") {
    // 等待期只轻量维护“计算中”铬层，不重建矩阵，避免打断连续输入/点击。
    if (!document.querySelector("#recommend-slot .rec-computing")) {
      renderRecommendation();
    }
    if (!document.querySelector("#analysis-pill-slot .pill-busy")) renderPill();
    kickPolling(320);
    return;
  }

  // ready / error：完整重绘一次（ready 时刷新标红、暗淡、候选等分析驱动视图）。
  rerender();
}

async function retryAnalysis(btn) {
  if (btn) { btn.disabled = true; btn.textContent = "正在重新排队…"; }
  const seq = nextOpSeq();
  try {
    const p = await api("/api/analysis/retry", { method: "POST" });
    if (DATA && p.epoch === DATA.epoch && p.state_token === DATA.state_token) {
      DATA.analysis_status = p.analysis_status;
      DATA.analysis_error = p.analysis_error;
      DATA.analysis_token = p.analysis_token;
      DATA.analysis = p.analysis;
      rerender();
      kickPolling(200);
      toast("已用当前保存的现场重新计算建议。");
    } else {
      await refresh();
    }
    appliedOpSeq = Math.max(appliedOpSeq, seq);
  } catch (e) {
    toast("重试失败：" + e.message, true);
    if (btn) { btn.disabled = false; btn.textContent = "🔄 重试计算当前状态"; }
    kickPolling(800);
  }
}

/* ---------------- 焦点 / 未提交输入保护 ---------------- */
function captureMatrixFocus() {
  const el = document.activeElement;
  if (el && el.matches && el.matches("input[data-cid]")) {
    return {
      cid: el.dataset.cid,
      value: el.value,
      start: el.selectionStart,
      end: el.selectionEnd,
    };
  }
  return null;
}

function restoreMatrixFocus(m) {
  if (!m) return;
  const inp = $(`input-${m.cid}`);
  if (!inp || inp.disabled) return;
  // 关键：分析到达触发重绘时，保留维修员正在另一格输入、尚未提交的文字。
  if (m.value !== inp.value) inp.value = m.value;
  inp.focus();
  try { inp.setSelectionRange(m.start, m.end); } catch (_e) { /* noop */ }
}

function rerender() {
  const focus = captureMatrixFocus();
  const previousEpoch = renderedEpoch;
  render();
  // 只在同一代表案例内保留未提交输入；重置/换表会更换 epoch，
  // 即使新旧表检查 id 相同（如 C1/C2），也不能把旧表草稿带进新表输入框。
  if (focus && previousEpoch === DATA.epoch) {
    restoreMatrixFocus(focus);
  }
  renderedEpoch = DATA.epoch;
}

function focusInputEnd(cid) {
  const inp = $(`input-${cid}`);
  if (inp && !inp.disabled) {
    inp.focus();
    const len = inp.value.length;
    try { inp.setSelectionRange(len, len); } catch (_e) { /* noop */ }
  }
}

/* ---------------- 行内保存确认 ---------------- */
const rowFadeTimers = {};
function setRowSaveState(cid, kind, text) {
  const el = $(`save-state-${cid}`);
  if (!el) return;
  el.className = `save-state ${kind || ""}`.trim();
  el.textContent = text || "";
  if (rowFadeTimers[cid]) clearTimeout(rowFadeTimers[cid]);
  if (kind === "saved") {
    rowFadeTimers[cid] = setTimeout(() => {
      const cur = $(`save-state-${cid}`);
      if (cur && cur.classList.contains("saved")) cur.classList.add("faded");
    }, 1600);
  }
}

/* ---------------- 渲染：顶部元信息 ---------------- */
function renderMeta() {
  const t = DATA.table;
  $("table-meta").textContent =
    `${t.title} · ${t.faults.length} 种故障 · ${t.checks.length} 项检查 · 重启耗时 ${fmtDuration(t.restart_seconds)}`;
  document.title = t.title || "黑屏排查";
}

/* ---------------- 渲染：全局计算状态小药丸 ---------------- */
function renderPill() {
  const slot = $("analysis-pill-slot");
  if (!slot || !DATA) return;
  const status = DATA.analysis_status;
  if (freshAnalysis()) {
    slot.innerHTML = `<span class="analysis-pill pill-ready">✓ 建议已是最新</span>`;
    return;
  }
  if (status === "error") {
    slot.innerHTML = `<button type="button" class="analysis-pill pill-error" id="pill-retry">
      ⚠️ 建议计算失败 · 点此重试</button>`;
    const b = $("pill-retry");
    if (b) b.onclick = () => retryAnalysis($("btn-retry-analysis"));
    return;
  }
  slot.innerHTML = `<span class="analysis-pill pill-busy">
    <span class="spinner spinner-sm"></span> 建议计算中…现场已保存，可继续录入</span>`;
}

/* ---------------- 渲染：状态横幅（无匹配 / 已查明） ---------------- */
function renderBanner() {
  const a = freshAnalysis();
  const slot = $("banner-slot");
  if (!a) { slot.innerHTML = ""; return; }

  if (a.status === "single" && a.fault) {
    const f = a.fault;
    slot.innerHTML = `
      <div class="hero hero-green">
        <h2>✅ 只剩一种故障，已查明</h2>
        <div class="fault-result">
          <div><span class="fid">${esc(f.id)}</span><span class="fname">${esc(f.name)}</span></div>
          ${f.hint ? `<p class="hint">🛠 处置建议：${esc(f.hint)}</p>` : ""}
        </div>
        <div style="margin-top:12px">
          <button class="btn-solid" id="btn-new-case">🔄 开始下一台排查</button>
        </div>
      </div>`;
    $("btn-new-case").onclick = doReset;
    return;
  }

  if (a.status === "none") {
    const bad = (a.diagnostics || []).filter((d) => !d.matches_any);
    const conflict = bad.length === 0 && (a.diagnostics || []).length > 0;
    slot.innerHTML = `
      <div class="hero hero-red">
        <h2>⚠️ 实测读数与所有故障都不符，请核对</h2>
        <p class="lead">当前没有任何故障能同时满足已录入的读数。请检查测量方法、单位、取值或是否有录入错误（标红的输入框），可直接更正旧读数。</p>
        ${bad.length ? `<ul class="diagnostic-list">
          ${bad.map((d) => `<li class="bad">「${esc(d.check_id)}」录入的 <strong>${esc(d.value)}</strong> 不在该检查任何故障的预期读数中。</li>`).join("")}
        </ul>` : ""}
        ${conflict ? `<p class="lead" style="margin-top:8px">每条读数单独看都能对应某些故障，但没有故障能同时满足全部读数，存在相互矛盾的检查结果。</p>` : ""}
      </div>`;
    return;
  }

  slot.innerHTML = "";
}

/* ---------------- 渲染：计算中 / 失败卡 ---------------- */
function renderAnalysisPending(slot) {
  if (DATA.analysis_status === "error") {
    slot.innerHTML = `
      <div class="hero hero-red rec-error">
        <h2>⚠️ 推荐计算失败</h2>
        <p class="lead">读数、重启与换表后的现场记录都已保存，没有丢失；可以直接重试当前状态的计算，也可以继续录入或更正读数（会自动改算最新状态）。</p>
        ${DATA.analysis_error ? `<pre class="err-detail">${esc(DATA.analysis_error)}</pre>` : ""}
        <button class="btn-solid" id="btn-retry-analysis">🔄 重试计算当前状态</button>
      </div>`;
    const btn = $("btn-retry-analysis");
    if (btn) btn.onclick = () => retryAnalysis(btn);
    return;
  }

  slot.innerHTML = `
    <div class="hero hero-blue rec-computing" aria-live="polite">
      <h2><span class="spinner"></span> 正在计算推荐…</h2>
      <p class="lead">现场更新已确认保存。极小极大规则正在计算当前最后保存状态的建议；计算期间可以继续连续录入、登记重启或换表，完成后只会给出最新状态的结论。</p>
      <div class="skeleton-bar w80"></div>
      <div class="skeleton-bar w55"></div>
    </div>`;
}

/* ---------------- 渲染：推荐下一步 ---------------- */
function nextStepLabel(n) {
  if (!n) return "—";
  if (n.kind === "resolved" && n.fault) return `已查明：${n.fault.id} ${n.fault.name}`;
  if (n.kind === "check" && n.check) return `做 ${n.check.id}「${n.check.name}」（${fmtDuration(n.seconds)}）`;
  if (n.kind === "restart") return `登记重启（${fmtDuration(n.seconds)}）`;
  if (n.kind === "stop") return "结束检查，汇总分不清的故障组";
  return n.kind;
}

function renderRecommendation() {
  const slot = $("recommend-slot");
  const a = freshAnalysis();
  if (!a) {
    renderAnalysisPending(slot);
    return;
  }
  if (a.status !== "ready" || !a.recommendation) {
    slot.innerHTML = "";
    return;
  }
  const r = a.recommendation;
  const guaranteed = !!a.guaranteed;
  const cls = guaranteed ? "hero-blue" : "hero-amber";

  let actionHtml = "";
  if (r.kind === "check" && r.check) {
    const c = r.check;
    actionHtml = `
      <div class="rec-action">
        <div class="rec-icon">🔎</div>
        <div>
          <div class="rec-title">${esc(c.id)} · ${esc(c.name)}</div>
          <div class="rec-meta">
            <span class="badge ${c.phase === "post" ? "badge-post" : "badge-pre"}">${phaseLabel(c.phase)}</span>
            <span>预计耗时 ${fmtDuration(c.seconds)}</span>
          </div>
        </div>
        <div class="rec-time">
          <div class="num">${guaranteed ? fmtDuration(a.worst_remaining_seconds) : fmtDuration(a.policy_worst_seconds)}</div>
          <div class="cap">${guaranteed ? "最坏剩余耗时" : "最坏到结论/分组"}</div>
        </div>
      </div>
      <button class="btn-solid" id="btn-locate-${esc(c.id)}">👇 定位并录入该检查</button>`;
  } else if (r.kind === "restart") {
    actionHtml = `
      <div class="rec-action">
        <div class="rec-icon">🔁</div>
        <div>
          <div class="rec-title">登记并执行一次重启</div>
          <div class="rec-meta"><span>重启耗时 ${fmtDuration(r.seconds || DATA.table.restart_seconds)}</span>
          <span class="badge badge-warn">最多一次 · 重启后不能补做重启前检查</span></div>
        </div>
        <div class="rec-time">
          <div class="num">${guaranteed ? fmtDuration(a.worst_remaining_seconds) : fmtDuration(a.policy_worst_seconds)}</div>
          <div class="cap">${guaranteed ? "最坏剩余耗时（含重启）" : "最坏到结论/分组"}</div>
        </div>
      </div>
      <button class="btn-solid btn-restart" id="btn-restart-hero">🔴 登记重启（仅一次）</button>`;
  } else {
    actionHtml = `
      <div class="rec-action">
        <div class="rec-icon">🛑</div>
        <div><div class="rec-title">剩余检查已无法进一步区分当前故障</div>
        <div class="rec-meta">建议结束排查，按下方故障组安排人工复核/替换验证</div></div>
      </div>`;
  }

  let branchHtml = "";
  if (r.kind === "check" && Array.isArray(r.branches) && r.branches.length) {
    branchHtml = `
      <details class="branch-preview">
        <summary>查看适应性预案：不同读数后的下一步（${r.branches.length} 种预期结果）</summary>
        <ul>
          ${r.branches.map((b) => `
            <li>若读数为 <strong>${esc(b.reading)}</strong>
              <span class="muted">→ ${b.candidate_count} 种候选 [${b.candidate_ids.map(esc).join(", ")}]</span>
              <span class="arrow">⇒</span> ${esc(nextStepLabel(b.next))}
            </li>`).join("")}
        </ul>
      </details>`;
  } else if (r.kind === "restart" && r.next_after_restart) {
    branchHtml = `<p class="branch-preview" style="display:block">重启后的首选：<strong>${esc(nextStepLabel(r.next_after_restart))}</strong></p>`;
  }

  const heading = guaranteed
    ? "🧭 推荐下一步（最坏剩余耗时最短）"
    : "⚠️ 无法保证唯一查明 — 尽力缩小范围的推荐";
  const lead = guaranteed
    ? `极小极大计算：按推荐执行并随读数调整，无论实际是哪种故障，最坏再用 <strong>${fmtDuration(a.worst_remaining_seconds)}</strong> 即可唯一查明。`
    : `受阶段与“最多一次重启”限制，不存在保证唯一查明的检查顺序。下面优先把最坏情况下仍分不清的故障组降到最小，预计 <strong>${fmtDuration(a.policy_worst_seconds)}</strong> 后可得到确定结果或下方分组。`;

  slot.innerHTML = `
    <div class="hero ${cls}">
      <h2>${heading}</h2>
      <p class="lead">${lead}</p>
      ${actionHtml}
      ${branchHtml}
    </div>`;

  if (r.kind === "check" && r.check) {
    const btn = $(`btn-locate-${r.check.id}`);
    if (btn) btn.onclick = () => {
      const input = $(`input-${r.check.id}`);
      const row = $(`row-${r.check.id}`);
      if (row) row.scrollIntoView({ behavior: "smooth", block: "center" });
      if (input && !input.disabled) setTimeout(() => input.focus(), 250);
    };
  }
  const rb = $("btn-restart-hero");
  if (rb) rb.onclick = doRestart;
}

/* ---------------- 渲染：歧义组 ---------------- */
function renderGroups() {
  const a = freshAnalysis();
  const slot = $("groups-slot");
  if (!a) { slot.innerHTML = ""; return; }
  const groups = a.ambiguous_groups || [];
  if (!groups.length) { slot.innerHTML = ""; return; }
  slot.innerHTML = `
    <section class="hero hero-amber">
      <h2>🧩 仍分不清的故障组（${groups.length} 组）</h2>
      <p class="lead">即使把当前仍可做/仍可达的检查全部做完，同组故障的预期读数也完全一致，无法保证唯一查明：</p>
      <div class="group-list">
        ${groups.map((g, i) => `
          <div class="group-row">
            <div class="group-label">故障组 ${i + 1} · ${g.length} 种</div>
            <div class="chips">
              ${g.map((f) => `<span class="chip"><span class="cid-tag">${esc(f.id)}</span>${esc(f.name)}</span>`).join("")}
            </div>
          </div>`).join("")}
      </div>
    </section>`;
}

/* ---------------- 渲染：读数矩阵 + 录入 ---------------- */
function renderMatrix() {
  const t = DATA.table;
  const a = freshAnalysis(); // 计算中/失败时为 null：不显示任何来自旧分析的标红/暗淡
  const readings = DATA.state.readings || {};
  const touched = new Set(DATA.state.touched || []);
  const restarted = !!DATA.state.restarted;
  const candidateIds = new Set(a ? a.candidate_ids : []);
  const dimEnabled = !!a && a.status !== "none" && candidateIds.size > 0;
  const diagByCheck = {};
  if (a) (a.diagnostics || []).forEach((d) => { diagByCheck[d.check_id] = d; });

  const head = `
    <thead><tr>
      <th class="entry-head">检查项 / 实测录入</th>
      ${t.faults.map((f) => `
        <th class="fhead ${dimEnabled && !candidateIds.has(f.id) ? "dim" : ""}">
          <span class="fid">${esc(f.id)}</span>${esc(f.name)}
        </th>`).join("")}
    </tr></thead>`;

  const rows = t.checks.map((c) => {
    const val = readings[c.id] != null ? readings[c.id] : "";
    const diag = diagByCheck[c.id];
    const recorded = String(val).trim() !== "";
    const invalid = recorded && diag && !diag.matches_any;

    let disabled = false;
    let placeholder = "录入/选择实测读数";
    let lockBadge = "";
    if (c.phase === "post" && !restarted) {
      disabled = true;
      placeholder = "🔒 重启后才能做";
      lockBadge = `<span class="badge badge-lock">待重启</span>`;
    } else if (c.phase === "pre" && restarted && !touched.has(c.id)) {
      disabled = true;
      placeholder = "🔒 已重启，不能补做";
      lockBadge = `<span class="badge badge-lock">已错过</span>`;
    } else if (c.phase === "pre" && restarted && touched.has(c.id)) {
      lockBadge = `<span class="badge badge-done">可更正</span>`;
    }

    const matchIds = new Set(diag ? diag.matching_fault_ids : []);
    const warn = invalid
      ? `<div class="row-warn">该读数不在本检查的预期取值中，请核对（可直接更正）。</div>`
      : (recorded && c.phase === "pre" && restarted
          ? `<div class="row-hint-ok">已保留的重启前读数，可更正；重启状态与其他读数不受影响。</div>`
          : "");

    return `
      <tbody id="row-${esc(c.id)}" class="${recorded ? "row-recorded" : ""} ${invalid ? "row-invalid" : ""}">
        <tr>
          <td class="entry-cell">
            <div class="check-name">
              <span class="check-id">${esc(c.id)}</span>${esc(c.name)}
              <span class="badge ${c.phase === "post" ? "badge-post" : "badge-pre"}">${phaseLabel(c.phase)}</span>
              <span class="muted" style="font-weight:400;font-size:12px">${fmtDuration(c.seconds)}</span>
              ${lockBadge}
            </div>
            ${c.detail ? `<div class="check-detail">${esc(c.detail)}</div>` : ""}
            <div class="entry-row">
              <input list="dl-${esc(c.id)}" id="input-${esc(c.id)}" data-cid="${esc(c.id)}"
                value="${esc(val)}" placeholder="${esc(placeholder)}"
                ${disabled ? "disabled" : ""} autocomplete="off"
                class="${invalid ? "invalid" : ""}" />
              <datalist id="dl-${esc(c.id)}">
                ${(c.options || []).map((o) => `<option value="${esc(o)}"></option>`).join("")}
              </datalist>
              <button class="btn-clear" data-clear="${esc(c.id)}" title="清空该读数（保留其他读数）">✕</button>
            </div>
            <div class="save-state-line">
              <span class="save-state" id="save-state-${esc(c.id)}" role="status" aria-live="polite"></span>
            </div>
            ${warn}
          </td>
          ${t.faults.map((f) => {
            const isCand = !dimEnabled || candidateIds.has(f.id);
            const isHit = recorded && matchIds.has(f.id);
            return `<td class="exp-cell ${isCand ? "candidate" : "dim"} ${isHit ? "hit" : ""}">${esc(c.expected[f.id] || "—")}</td>`;
          }).join("")}
        </tr>
      </tbody>`;
  }).join("");

  $("matrix-slot").innerHTML = `<table class="matrix">${head}${rows}</table>`;

  // 绑定录入事件
  $("matrix-slot").querySelectorAll("input[data-cid]").forEach((inp) => {
    inp.addEventListener("change", () => saveReading(inp.dataset.cid, inp.value, false));
    inp.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        saveReading(inp.dataset.cid, inp.value, true);
      }
    });
  });
  $("matrix-slot").querySelectorAll("button[data-clear]").forEach((btn) => {
    btn.addEventListener("click", () => clearReading(btn.dataset.clear));
  });
}

/* ---------------- 渲染：侧栏状态/耗时/候选 ---------------- */
function renderSide() {
  const t = DATA.table;
  const s = DATA.state;
  const a = freshAnalysis();
  const restarted = !!s.restarted;
  const busy = !a;

  $("phase-card").innerHTML = `
    <h2>现场阶段</h2>
    <span class="phase-pill ${restarted ? "phase-post" : "phase-pre"}">
      ${restarted ? "🔁 已重启 · 重启后阶段" : "🕓 重启前阶段"}
    </span>
    <div class="restart-box">
      ${restarted ? `
        <div><span class="badge badge-done">已登记重启（仅一次）</span></div>
        <div class="kv"><span class="k">重启耗时</span><span class="val">${fmtDuration(t.restart_seconds)}</span></div>
        <div class="restart-clock" id="restart-tick"
          data-registered="${s.restart_registered_at || ""}"
          data-server-now="${DATA.server_now || ""}">重启已计时：00:00</div>
      ` : `
        <p class="muted" style="margin:6px 0 0">重启前检查请尽快记录；一旦重启，未录入的重启前检查将无法补做。</p>
        <button class="btn-solid btn-restart" id="btn-restart-side">🔴 登记重启（耗时 ${fmtDuration(t.restart_seconds)}，仅一次）</button>
      `}
    </div>`;
  const sideBtn = $("btn-restart-side");
  if (sideBtn) sideBtn.onclick = doRestart;

  const spent = DATA.spent_seconds || 0;
  const wr = a ? a.worst_remaining_seconds : null;
  $("time-card").innerHTML = `
    <h2>耗时账</h2>
    <div class="kv"><span class="k">已发生标准耗时</span><span class="val">${fmtDuration(spent)}</span></div>
    <div class="kv"><span class="k">最坏剩余耗时</span>
      <span class="val">${busy ? '<span class="inline-busy"><span class="spinner spinner-sm"></span>计算中</span>'
        : (wr == null ? "不能保证查明" : fmtDuration(wr))}</span></div>
    ${!busy && wr != null ? `<div class="kv"><span class="k">最坏总耗时（已用+剩余）</span>
      <span class="val">${fmtDuration(spent + wr)}</span></div>` : ""}
    <p class="muted" style="margin:8px 0 0;font-size:12px">已发生耗时＝已录入检查耗时＋${restarted ? "已发生的重启耗时" : "0"}；推荐只优化“剩余”部分。保存立即确认，建议另行计算。</p>`;

  const cand = a ? (a.candidates || []) : [];
  $("candidate-card").innerHTML = `
    <h2>当前候选故障${a ? `（${cand.length}）` : ""}</h2>
    ${busy ? `<p class="muted inline-busy"><span class="spinner spinner-sm"></span> 正在按最新保存状态计算候选…</p>`
      : cand.length ? `<div class="chips">
      ${cand.map((f) => `<span class="chip"><span class="cid-tag">${esc(f.id)}</span>${esc(f.name)}</span>`).join("")}
    </div>` : `<p class="muted" style="margin:4px 0 0">无候选 — 请核对读数。</p>`}
    ${a && a.status === "ready" && a.guaranteed ? `<p style="margin:10px 0 0"><span class="badge badge-ok">✅ 可保证唯一查明</span></p>` : ""}
    ${a && a.status === "ready" && !a.guaranteed ? `<p style="margin:10px 0 0"><span class="badge badge-warn">⚠️ 无法保证唯一查明</span></p>` : ""}`;
}

function render() {
  if (!DATA) return;
  renderMeta();
  renderPill();
  renderBanner();
  renderRecommendation();
  renderGroups();
  renderMatrix();
  renderSide();
}

/* ---------------- 操作（全部快速确认，分析另行轮询） ---------------- */
async function saveReading(cid, value, refocus) {
  // 与已保存值一致（回车后 blur 又触发 change 等）：不重复提交、不重复排队计算。
  const savedVal = DATA && DATA.state && DATA.state.readings ? (DATA.state.readings[cid] || "") : "";
  if (value.trim() === String(savedVal).trim()) {
    setRowSaveState(cid, "saved", value.trim() === "" ? "✓ 已清空" : "✓ 已保存");
    if (refocus) focusInputEnd(cid);
    return;
  }

  const seq = nextOpSeq();
  setRowSaveState(cid, "saving", "保存中…");
  try {
    const payload = await api(`/api/readings/${encodeURIComponent(cid)}?mode=async`, {
      method: "PUT",
      body: JSON.stringify({ value, background: true }),
    });
    if (applyStatePayload(payload, seq)) {
      rerender();
      setRowSaveState(cid, "saved", value.trim() === "" ? "✓ 已保存" : "✓ 已保存");
      kickPolling();
    }
    if (refocus) focusInputEnd(cid);
  } catch (e) {
    setRowSaveState(cid, "error", "✗ 保存失败");
    toast(e.message, true);
    if (e.status === 409) refresh();
  }
}

async function clearReading(cid) {
  const seq = nextOpSeq();
  setRowSaveState(cid, "saving", "清空中…");
  try {
    const payload = await api(`/api/readings/${encodeURIComponent(cid)}?mode=async`, {
      method: "DELETE",
    });
    if (applyStatePayload(payload, seq)) {
      rerender();
      setRowSaveState(cid, "saved", "✓ 已清空");
      const inp = $(`input-${cid}`);
      if (inp && !inp.disabled) inp.focus();
      kickPolling();
    }
  } catch (e) {
    setRowSaveState(cid, "error", "✗ 清空失败");
    toast(e.message, true);
  }
}

async function doRestart() {
  const seq = nextOpSeq();
  try {
    const payload = await api("/api/restart?mode=async", {
      method: "POST",
      body: JSON.stringify({ background: true }),
    });
    if (applyStatePayload(payload, seq)) {
      rerender();
      toast("已登记重启：现场已确认，重启后检查已解锁；建议正在另行计算。");
      kickPolling();
    }
  } catch (e) {
    toast(e.message, true);
    if (e.status === 409) refresh();
  }
}

async function doReset() {
  const seq = nextOpSeq();
  try {
    const payload = await api("/api/reset?mode=async", { method: "POST" });
    if (applyStatePayload(payload, seq)) {
      rerender();
      toast("已重置：现场已清空，可以开始下一台排查；建议正在重新计算。");
      kickPolling();
    }
  } catch (e) {
    toast(e.message, true);
  }
}

/* ---------------- JSON 载入（换表） ---------------- */
$("btn-upload").addEventListener("click", () => $("file-json").click());

$("file-json").addEventListener("change", async (ev) => {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  const errBox = $("load-error");
  errBox.hidden = true;
  const seq = nextOpSeq();
  try {
    const text = await file.text();
    let table;
    try { table = JSON.parse(text); }
    catch (e) { throw new Error(`JSON 解析失败：${e.message}`); }
    const payload = await api("/api/table/load?mode=async", {
      method: "POST",
      body: JSON.stringify(table),
    });
    if (applyStatePayload(payload, seq)) {
      rerender();
      kickPolling();
    }
    toast(`故障表已载入：${payload.table.title}（现场已更新，建议计算中）`);
  } catch (e) {
    let msg = e.message;
    if (e.payload && e.payload.errors) msg = e.payload.errors.join("\n");
    errBox.textContent = "故障表载入失败：\n" + msg;
    errBox.hidden = false;
  } finally {
    ev.target.value = "";
  }
});

$("btn-restore").addEventListener("click", async () => {
  const seq = nextOpSeq();
  try {
    const raw = await (await fetch("/api/table/sample")).json();
    const payload = await api("/api/table/load?mode=async", {
      method: "POST",
      body: JSON.stringify(raw),
    });
    if (applyStatePayload(payload, seq)) {
      rerender();
      kickPolling();
    }
    toast("已恢复为服务端默认故障表，建议正在重新计算。");
  } catch (e) {
    toast("恢复失败：" + e.message, true);
  }
});

$("btn-reset").addEventListener("click", doReset);

/* ---------------- 重启计时器（补充展示，不参与计算） ---------------- */
setInterval(() => {
  const tick = $("restart-tick");
  if (!tick) return;
  const registered = parseFloat(tick.dataset.registered);
  const serverNow = parseFloat(tick.dataset.serverNow);
  if (!registered) return;
  const offset = isFinite(serverNow) ? serverNow - Date.now() / 1000 : 0;
  let sec = Math.max(0, Math.floor(Date.now() / 1000 + offset - registered));
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  tick.textContent = `⏱ 重启已计时 ${mm}:${ss}（标准重启耗时 ${fmtDuration(DATA ? DATA.table.restart_seconds : null)} 已计入）`;
}, 1000);

refresh();
