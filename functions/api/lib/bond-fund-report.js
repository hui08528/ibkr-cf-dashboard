// 场外纯债每日第一名推送 —— 与 QDII 收盘日报同机制（窗口 + 交易日去重 + 状态落盘）
//
// 内容：纯债基金（剔混合二级）→ 剔定期/持有期 → 剔 A 类 → 按「近1月」收益取第一名，
// 附带近3月/今年/近1年/规模/净值等完整指标，落钉钉。
// 槽位：15:30（A股收盘后净值已更新），工作日窗口，按净值日期去重（周末/节假日自然跳过）。

import fs from "node:fs";
import path from "node:path";
import { sendToDingtalk } from "./dingtalk.js";
import { getRankRows } from "../bondfund_rank.js";

const BJ_TZ = "Asia/Shanghai";

// 过滤链：
// 1) 定期/持有期/封闭（名称含这些词）
// 2) A 类份额（名称以 A/A发起/A后端 结尾）
const PERIODIC_RE = /(定开|定期开放|定期|封闭|持有|锁定期|最短持有|滚动)/;
const A_CLASS_RE = /(A|A发起|A后端)$/;

function envValue(key, env) {
  const value = env[key];
  return value === undefined ? "" : String(value).trim();
}

function stateFile(env) {
  return envValue("REPORT_STATE_FILE", env) || "/data/report-state.json";
}

function loadState(env) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(env), "utf8"));
    return {
      bondFundDate: parsed.bondFundDate || "",
    };
  } catch {
    return { bondFundDate: "" };
  }
}

function saveState(state, env) {
  try {
    const file = stateFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    const next = { ...state, updatedAt: new Date().toISOString() };
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    console.warn(`[bond-fund-report] 状态落盘失败: ${error.message}`);
  }
}

function tzParts(date, timeZone) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat("en-CA", {
    timeZone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(date)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return parts;
}

function bjLabel(date = new Date()) {
  const p = tzParts(date, BJ_TZ);
  return `${String(p.year)}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

function fmtSigned(value, digits = 2) {
  if (value === null || value === undefined || value === "") return "-";
  const n = Number(value);
  if (!Number.isFinite(n)) return "-";
  return `${n >= 0 ? "+" : ""}${n.toFixed(digits)}%`;
}

// 过滤链：纯债（已剔混合二级）→ 剔定期/持有 → 剔 A 类 → 有近1月数据
function applyFilterChain(rows) {
  return rows
    .filter((f) => !PERIODIC_RE.test(f.name || ""))
    .filter((f) => !A_CLASS_RE.test(f.name || ""))
    .filter((f) => f.chg1m !== null && f.chg1m !== undefined);
}

// 渲染推送内容
export function renderBondFundReport(top, navDate) {
  const lines = [`💰 场外纯债 · 近1月冠军（${navDate}）`];
  if (!top) {
    lines.push("暂无数据");
    lines.push(`推送时间：${bjLabel()}（北京时间）`);
    return lines.join("\n");
  }
  lines.push(`${top.name}（${top.code}）`);
  lines.push(`类型 ${top.type || "-"}`);
  lines.push(`近1月 ${fmtSigned(top.chg1m)}`);
  lines.push(`近3月 ${fmtSigned(top.chg3m)}`);
  lines.push(`今年 ${fmtSigned(top.chgYtd)}`);
  lines.push(`近1年 ${fmtSigned(top.chg1y)}`);
  lines.push(`近2年 ${fmtSigned(top.chg2y)}`);
  lines.push(`近3年 ${fmtSigned(top.chg3y)}`);
  lines.push(`单位净值 ${top.nav === null || top.nav === undefined ? "-" : top.nav}`);
  lines.push(`规模 ${top.aumY === null || top.aumY === undefined ? "-" : `${top.aumY}亿`}`);
  lines.push(`成立日 ${top.inceptionDate || "-"}`);
  lines.push(`净值日期 ${navDate || "-"}`);
  lines.push(`推送时间：${bjLabel()}（北京时间）`);
  return lines.join("\n");
}

// 取数 + 过滤 + 第一名
async function buildBondFundTop(env = process.env) {
  const { rows } = await getRankRows();
  const pool = applyFilterChain(rows);
  if (!pool.length) return null;
  pool.sort((a, b) => (b.chg1m ?? -Infinity) - (a.chg1m ?? -Infinity));
  return pool[0];
}

// 槽位：15:30 窗口（15:28–15:38，留冗余防调度抖动），按净值日期去重
const BOND_FUND_SLOT = { min: 1528, max: 1538, key: "bondFundDate" };

export async function maybeBondFundReport(env = process.env) {
  if (String(env.BOND_FUND_REPORT_ENABLED ?? "true").toLowerCase() === "false") {
    return { sent: false, reason: "BOND_FUND_REPORT_ENABLED=false" };
  }
  const now = new Date();
  const bj = tzParts(now, BJ_TZ);
  const hm = bj.hour * 100 + bj.minute;
  if (hm < BOND_FUND_SLOT.min || hm > BOND_FUND_SLOT.max) return { sent: false, reason: "out-of-window" };

  const state = loadState(env);
  const top = await buildBondFundTop(env);
  if (!top) return { sent: false, reason: "no-data" };
  const navDate = top.navDate || "";
  if (!navDate || state.bondFundDate === navDate) return { sent: false, reason: "already-sent" };

  const sent = await sendToDingtalk(renderBondFundReport(top, navDate), "💰 场外纯债冠军", env, "text");
  if (sent.ok) {
    state.bondFundDate = navDate;
    saveState(state, env);
  }
  return { sent: sent.ok, navDate, errors: sent.errors };
}

// 手动/测试：忽略窗口与去重立即推送
export async function forceBondFundReport(env = process.env) {
  const top = await buildBondFundTop(env);
  const navDate = top?.navDate || "";
  const content = renderBondFundReport(top, navDate);
  const sent = await sendToDingtalk(content, "💰 场外纯债冠军", env, "text");
  return { kind: "bondfund", navDate, sent, preview: content };
}
