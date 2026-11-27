/* 真实浏览器端到端核对（Playwright + Chromium）。
 *
 * 覆盖任务要求：
 * 1) 慢计算下连续录入/清空/重启，保存都在分析完成前立即确认；
 * 2) 等待期显示“计算中”，旧推荐（C4 等中间/迟到结论）不回流；
 * 3) 分析落地重绘时，另一格正在输入但未提交的文字与焦点不丢；
 * 4) 换表（前后检查 id 都是 C1/C2）期间旧表结论不出现，最终按新表推荐；
 * 5) 计算失败保留现场，可重试当前状态并成功；
 * 6) 重置立即确认。
 *
 * 用法：NODE_PATH=/tmp/pw/node_modules node scripts/e2e_check.cjs
 * 环境变量：SLOW_BASE（默认 http://127.0.0.1:8001）、FAIL_BASE（默认 8002）
 */
const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");

const SLOW = process.env.SLOW_BASE || "http://127.0.0.1:8001";
const FAIL = process.env.FAIL_BASE || "http://127.0.0.1:8002";
const SHOT_DIR = process.env.SHOT_DIR || "/tmp/e2e-shots";
const TABLE_FIXTURE = path.join(__dirname, "e2e_same_ids_table.json");

fs.mkdirSync(SHOT_DIR, { recursive: true });

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else {
    fail++; failures.push(name);
    console.log(`  FAIL  ${name}${extra ? "  -> " + extra : ""}`);
  }
}

async function shot(page, name) {
  try { await page.screenshot({ path: path.join(SHOT_DIR, name), fullPage: false }); }
  catch (e) { console.log("  (screenshot failed: " + e.message + ")"); }
}

async function dataState(page) {
  return page.evaluate(() => {
    if (typeof DATA === "undefined" || !DATA) return null;
    const a = DATA.analysis;
    let recId = null;
    if (a && a.recommendation && a.recommendation.check) recId = a.recommendation.check.id;
    else if (a && a.recommendation) recId = a.recommendation.kind;
    return {
      status: DATA.analysis_status,
      revision: DATA.revision,
      epoch: DATA.epoch,
      token: (DATA.state_token || "").slice(0, 6),
      analysisToken: (DATA.analysis_token || "").slice(0, 6),
      hasAnalysis: !!a,
      recId,
      candidateIds: a ? a.candidate_ids : null,
      title: DATA.table ? DATA.table.title : null,
    };
  });
}

async function waitReady(page, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await dataState(page);
    if (last && last.status === "ready" && last.hasAnalysis
        && last.token === last.analysisToken) return last;
    if (last && last.status === "error") {
      throw new Error("analysis entered error state: " + JSON.stringify(last));
    }
    await page.waitForTimeout(120);
  }
  throw new Error("waitReady timeout, last=" + JSON.stringify(last));
}

async function waitError(page, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await dataState(page);
    if (last && last.status === "error") return last;
    await page.waitForTimeout(120);
  }
  throw new Error("waitError timeout, last=" + JSON.stringify(last));
}

/** 记录 #recommend-slot 每次重绘后的签名，用于抓“迟到旧推荐回流”。 */
async function installRecObserver(page) {
  await page.evaluate(() => {
    window.__recSignatures = [];
    const slot = document.getElementById("recommend-slot");
    const sig = () => {
      if (slot.querySelector(".rec-computing")) return "computing";
      if (slot.querySelector(".rec-error")) return "error";
      const loc = slot.querySelector("button[id^='btn-locate-']");
      if (loc) return loc.id;
      if (slot.querySelector("#btn-restart-hero")) return "restart";
      if (slot.querySelector(".hero")) return "other-hero";
      return "empty";
    };
    window.__recObserver = new MutationObserver(() => {
      const s = sig();
      const log = window.__recSignatures;
      if (log[log.length - 1] !== s) log.push(s);
    });
    window.__recObserver.observe(slot, { childList: true, subtree: true });
  });
}
async function recSignatures(page) {
  return page.evaluate(() => window.__recSignatures || []);
}

async function timeSave(page, cid, value) {
  const t0 = Date.now();
  await page.fill(`#input-${cid}`, value);
  await page.press(`#input-${cid}`, "Enter");
  await page.waitForSelector(`#save-state-${cid}.saved`, { timeout: 4000 });
  return Date.now() - t0;
}

async function runSlowScenario(browser) {
  console.log("\n== 场景 A：慢计算下连续录入 / 清空 / 重启 / 焦点保护 / 重置 ==");
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 980 } });
  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));

  await page.goto(SLOW + "/", { waitUntil: "networkidle" });
  let st = await waitReady(page);
  check("初始加载完成且 token 一致、推荐 C2", st.recId === "C2", JSON.stringify(st));
  await shot(page, "a1_initial_ready.png");

  await installRecObserver(page);

  // ---- 保存 C2：确认必须远快于 1.8s 的计算延迟 ----
  const dtC2 = await timeSave(page, "C2", "蓝常亮");
  check("录入 C2 在 1.2s 内显示已保存（不等建议）", dtC2 < 1200, dtC2 + "ms");
  await page.waitForSelector("#recommend-slot .rec-computing", { timeout: 2000 });
  check("保存后等待期显示计算中", await page.isVisible("#recommend-slot .rec-computing"));
  check("计算中旧的 C2 定位按钮已撤下", !(await page.$("#btn-locate-C2")));
  await shot(page, "a2_computing_after_save.png");

  // ---- 焦点保护：计算落地重绘时，C4 中未提交的半行输入不能丢 ----
  await page.click("#input-C4");
  await page.keyboard.type("OSD-x", { delay: 430 }); // 约 1.7s 输入窗口，计算约在 1.8s 落地
  // 等 C2 的计算落地（C2=蓝常亮 的合法推荐是 C4）
  await page.waitForFunction(() => {
    const d = (typeof DATA !== "undefined") ? DATA : null;
    return d && d.analysis_status === "ready" && d.analysis_token === d.state_token;
  }, null, { timeout: 10000 });
  const focusInfo = await page.evaluate(() => ({
    active: document.activeElement && document.activeElement.dataset && document.activeElement.dataset.cid,
    value: document.activeElement && document.activeElement.value,
  }));
  check("分析落地重绘后焦点仍在 C4", focusInfo.active === "C4", JSON.stringify(focusInfo));
  check("C4 未提交的输入被保留", focusInfo.value === "OSD-x", JSON.stringify(focusInfo));
  await shot(page, "a3_focus_preserved_while_typing.png");

  // ---- 连续录入 + 清空 + 重填 + 重启，全部压在慢计算窗口里 ----
  // 从此刻重新记录推荐签名：{C2,C4} 的过期计算会给出 C5，最终状态只应给 C8。
  await page.evaluate(() => { window.__recSignatures = []; });
  const latencies = [];
  latencies.push(["C4", await timeSave(page, "C4", "OSD正常弹出")]);
  latencies.push(["C5", await timeSave(page, "C5", "无代码")]);

  // 清空 C5 必须立即确认
  let t0 = Date.now();
  await page.click('button[data-clear="C5"]');
  await page.waitForSelector("#save-state-C5.saved", { timeout: 3000 });
  const dtClear = Date.now() - t0;
  const clearText = await page.textContent("#save-state-C5");
  check("清空 C5 在 1s 内确认且文案为已清空", dtClear < 1000 && /已清空/.test(clearText),
    dtClear + "ms / " + clearText);

  // 重新录入 C5（最后状态仍包含 C5）
  latencies.push(["C5重填", await timeSave(page, "C5", "无代码")]);

  // 登记重启：阶段卡必须立刻切换
  t0 = Date.now();
  await page.click("#btn-restart-side");
  await page.waitForSelector(".phase-post", { timeout: 3000 });
  const dtRestart = Date.now() - t0;
  check("登记重启在 1s 内确认并切换阶段", dtRestart < 1000, dtRestart + "ms");
  check("重启后 C6 输入框已解锁", await page.isEnabled("#input-C6"));
  check("重启后未录过的 C1 仍锁定", await page.isDisabled("#input-C1"));

  for (const [name, ms] of latencies) {
    check(`连续录入 ${name} 确认耗时 <1.2s（实测 ${ms}ms）`, ms < 1200, ms + "ms");
  }
  await shot(page, "a4_rapid_entries_computing.png");

  // ---- 等最后状态的建议：C2/C4/C5 + 重启 => 推荐 C8 ----
  st = await waitReady(page, 30000);
  check("连续变更后最终推荐 C8（只算最后状态）", st.recId === "C8", JSON.stringify(st));
  check("最终候选为 F4/F5", JSON.stringify(st.candidateIds) === JSON.stringify(["F4", "F5"]),
    JSON.stringify(st.candidateIds));
  check("最终 token 一致", st.token === st.analysisToken);

  const sigs = await recSignatures(page);
  // 突发开始后：过期的中间推荐 C5（{C2,C4} 状态的结果）绝不允许渲染回流，
  // 页面只能在“计算中”之后直接到最终的 C8。
  check("迟到的中间推荐 C5 未回流到页面", !sigs.includes("btn-locate-C5"),
    "signatures=" + JSON.stringify(sigs));
  check("记录中确实出现过计算中状态", sigs.includes("computing"), JSON.stringify(sigs));
  await shot(page, "a5_final_c8_no_stale.png");

  // ---- 录入 C8 -> 查明 F5 ----
  const dtC8 = await timeSave(page, "C8", "识别成功");
  check("录入 C8 同样快速确认", dtC8 < 1200, dtC8 + "ms");
  st = await waitReady(page, 20000);
  const bannerText = await page.textContent("#banner-slot");
  check("C8 后绿色结果卡报 F5", /F5/.test(bannerText) && /已查明/.test(bannerText),
    bannerText.slice(0, 80));
  await shot(page, "a6_resolved_f5.png");

  // ---- 重置立即生效 ----
  t0 = Date.now();
  await page.click("#btn-reset");
  await page.waitForFunction(() => {
    const d = (typeof DATA !== "undefined") ? DATA : null;
    return d && d.state && Object.keys(d.state.readings).length === 0 && !d.state.restarted;
  }, null, { timeout: 3000 });
  const dtReset = Date.now() - t0;
  check("重置在 1s 内确认（读数空、未重启）", dtReset < 1000, dtReset + "ms");
  check("重置后 C2 输入框为空", (await page.inputValue("#input-C2")) === "");
  st = await waitReady(page, 20000);
  check("重置后重新给出初始推荐 C2", st.recId === "C2", JSON.stringify(st));
  await shot(page, "a7_after_reset.png");

  check("场景 A 无浏览器控制台错误", consoleErrors.length === 0, consoleErrors.join(" | ").slice(0, 300));
  await ctx.close();
}

async function runSwapScenario(browser) {
  console.log("\n== 场景 B：慢计算中换表，且换表前后检查编号同为 C1/C2 ==");
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 980 } });
  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));

  await page.goto(SLOW + "/", { waitUntil: "networkidle" });
  let st = await waitReady(page);
  check("旧表初始推荐 C2", st.recId === "C2", JSON.stringify(st));
  await installRecObserver(page);

  // 触发旧表的一次计算，然后立刻换表
  await timeSave(page, "C2", "蓝常亮");
  await page.waitForSelector("#recommend-slot .rec-computing", { timeout: 2000 });

  const t0 = Date.now();
  await page.setInputFiles("#file-json", TABLE_FIXTURE);
  await page.waitForFunction(() => {
    const d = (typeof DATA !== "undefined") ? DATA : null;
    return d && /换表同编号验证表/.test(d.table.title);
  }, null, { timeout: 5000 });
  const dtLoad = Date.now() - t0;
  check("换表在 2s 内完成现场更新确认", dtLoad < 2000, dtLoad + "ms");

  const meta = await page.textContent("#table-meta");
  check("页面元信息已换成新表", /换表同编号验证表/.test(meta), meta.slice(0, 80));
  check("新表故障列 G1/G2 已渲染", await page.locator("th.fhead", { hasText: "G1" }).count() >= 1
    && await page.locator("th.fhead", { hasText: "G2" }).count() >= 1);
  check("旧表故障 F1 已不在表头", (await page.locator("th.fhead", { hasText: /(^|[^0-9])F1/ }).count()) === 0);
  check("换表后显示计算中", await page.isVisible("#recommend-slot .rec-computing"));
  // 同编号 C2 的旧表草稿“蓝常亮”不允许被焦点保护带进新表输入框
  check("换表后同编号 C2 不残留旧表草稿", (await page.inputValue("#input-C2")) === "",
    await page.inputValue("#input-C2"));
  await shot(page, "b1_swapped_computing.png");

  st = await waitReady(page, 30000);
  check("新表计算完成且 token 一致", st.token === st.analysisToken, JSON.stringify(st));
  check("新表候选为 G1/G2", JSON.stringify(st.candidateIds) === JSON.stringify(["G1", "G2"]),
    JSON.stringify(st.candidateIds));
  check("新表推荐 C1（3s 检查优于 4s 的 C2）", st.recId === "C1", JSON.stringify(st));
  await page.waitForSelector("#btn-locate-C1", { timeout: 5000 });

  const sigs = await recSignatures(page);
  check("换表后旧表的 C4 推荐没有迟到回流", !sigs.includes("btn-locate-C4"),
    JSON.stringify(sigs));
  await shot(page, "b2_new_table_recommendation.png");

  // 在新表上录入 alpha -> G1，验证沿用原推荐规则且结果确实由新表驱动
  await timeSave(page, "C1", "alpha");
  st = await waitReady(page, 20000);
  check("新表录入 alpha 后唯一查明 G1",
    st.candidateIds && st.candidateIds.length === 1 && st.candidateIds[0] === "G1",
    JSON.stringify(st.candidateIds));
  const banner = await page.textContent("#banner-slot");
  check("结果卡显示新表故障 G1/新表故障甲", /G1/.test(banner) && /新表故障甲/.test(banner));
  await shot(page, "b3_new_table_resolved.png");

  check("场景 B 无浏览器控制台错误", consoleErrors.length === 0, consoleErrors.join(" | ").slice(0, 300));
  await ctx.close();
}

async function runFailureScenario(browser) {
  console.log("\n== 场景 C：计算失败保留现场 + 重试当前状态成功 ==");
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 980 } });
  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));

  await page.goto(FAIL + "/", { waitUntil: "networkidle" });
  let st = await waitError(page);
  check("首次计算失败后显示错误状态", st.status === "error");
  await page.waitForSelector("#recommend-slot .rec-error", { timeout: 5000 });
  check("错误卡提供重试按钮", await page.isVisible("#btn-retry-analysis"));
  await shot(page, "c1_initial_failure.png");

  // 失败状态下录入：保存仍立即确认，第二次计算也失败，现场必须保留
  const dt = await timeSave(page, "C2", "蓝常亮");
  check("计算失败期间录入仍快速确认", dt < 1500, dt + "ms");
  st = await waitError(page);
  check("保存后对新 token 的计算同样落到 error", st.status === "error");
  const val = await page.inputValue("#input-C2");
  check("已保存读数在失败/重绘后仍保留在输入框", val === "蓝常亮", val);
  check("现场状态中读数仍在", await page.evaluate(() =>
    DATA && DATA.state && DATA.state.readings && DATA.state.readings.C2 === "蓝常亮"));
  await shot(page, "c2_save_after_failure_preserved.png");

  // 第 3 次计算（重试）成功（服务端 ANALYSIS_FAIL_TIMES=2）
  await page.click("#btn-retry-analysis");
  // 先等重试请求把状态从旧的 error 翻成 pending/computing，避免 waitReady 误读旧错误
  await page.waitForFunction(() => {
    const d = (typeof DATA !== "undefined") ? DATA : null;
    return d && ["pending", "computing", "ready"].includes(d.analysis_status);
  }, null, { timeout: 5000 });
  st = await waitReady(page, 20000);
  check("重试后当前状态计算成功且 token 不变",
    st.token === st.analysisToken && st.recId === "C4", JSON.stringify(st));
  const val2 = await page.inputValue("#input-C2");
  check("重试成功后读数依旧保留", val2 === "蓝常亮", val2);
  check("页面出现 C4 推荐动作按钮", !!(await page.$("#btn-locate-C4")));
  await shot(page, "c3_retry_succeeded.png");

  // 过滤掉预期的 500/worker 日志不属于浏览器错误；浏览器侧不应有 JS 异常
  const jsErrors = consoleErrors.filter((t) => !/favicon/i.test(t));
  check("场景 C 无未处理浏览器 JS 错误", jsErrors.length === 0, jsErrors.join(" | ").slice(0, 300));
  await ctx.close();
}

(async () => {
  const launchOptions = {
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu",
           "--disable-setuid-sandbox", "--no-zygote"],
  };
  if (process.env.CHROME_PATH) launchOptions.executablePath = process.env.CHROME_PATH;
  if (process.env.CHROME_LIB_PATH) {
    launchOptions.env = Object.assign({}, process.env, {
      LD_LIBRARY_PATH: process.env.CHROME_LIB_PATH + ":" + (process.env.LD_LIBRARY_PATH || ""),
    });
  }
  const browser = await chromium.launch(launchOptions);
  try {
    await runSlowScenario(browser);
    await runSwapScenario(browser);
    await runFailureScenario(browser);
  } catch (e) {
    console.error("E2E 脚本异常：", e);
    fail++;
    failures.push("script-exception: " + e.message);
  } finally {
    await browser.close();
  }
  console.log(`\n== E2E 结果：${pass} passed, ${fail} failed ==`);
  if (fail) {
    console.log("失败项：\n - " + failures.join("\n - "));
    process.exit(1);
  }
})();
