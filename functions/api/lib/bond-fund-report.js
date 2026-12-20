// 场外纯债每日推送（三个冠军 + 稳健榜 TOP5）—— 与 QDII 收盘日报同机制（窗口 + 交易日去重 + 状态落盘）
//
// 冠军：纯债（剔混合二级）→ 剔定期/持有期 → 剔 A 类 → 按指定指标取第一名，附带完整指标。
//   - 近5日冠军：14:50（取 chg1w，约等于近5个交易日）
//   - 近3月冠军：15:10（取 chg3m）
//   - 近1月冠军：15:30（取 chg1m）
// 稳健榜 TOP5：同一过滤链 + 多区间一致性（近1月>0.5% 且 近3月>1% 且 近6月>1% 且 今年>2%），
//   按今年收益取 TOP5，16:00 推送。
// 去重：按净值日期（navDate）去重，周末/节假日自然跳过。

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

// 冠军指标定义：metric 键 → { 展示标签, 排序字段, 槽位窗口, 去重 key, 推送标题 }
const CHAMPIONS = {
  "5d": { label: "近5日", field: "chg1w", min: 1448, max: 1458, key: "bondFundChamp5d", title: "💰 场外纯债·近5日冠军" },
  "1m": { label: "近1月", field: "chg1m", min: 1528, max: 1538, key: "bondFundChamp1m", title: "💰 场外纯债·近1月冠军" },
  "3m": { label: "近3月", field: "chg3m", min: 1508, max: 1518, key: "bondFundChamp3m", title: "💰 场外纯债·近3月冠军" },
};

// 稳健榜 TOP5：多区间一致性过滤 + 按今年收益取 TOP5
const STABLE_TOP_N = 5;
const STABLE_FILTER = { chg1mMin: 0.5, chg3mMin: 1, chg6mMin: 1, chgYtdMin: 2 };
const STABLE_KEY = "bondFundStable";
const STABLE_TITLE = "📊 场外纯债·稳健榜TOP5";
const STABLE_SLOT = { min: 1558, max: 1608, key: STABLE_KEY }; // 16:00 推送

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
      bondFundChamp5d: parsed.bondFundChamp5d || "",
      bondFundChamp1m: parsed.bondFundChamp1m || "",
      bondFundChamp3m: parsed.bondFundChamp3m || "",
      bondFundStable: parsed.bondFundStable || "",
    };
  } catch {
    return { bondFundChamp5d: "", bondFundChamp1m: "", bondFundChamp3m: "", bondFundStable: "" };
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

// 过滤链：纯债（已剔混合二级）→ 剔定期/持有 → 剔 A 类 → 有指定指标数据
function applyFilterChain(rows, field) {
  return rows
    .filter((f) => !PERIODIC_RE.test(f.name || ""))
    .filter((f) => !A_CLASS_RE.test(f.name || ""))
    .filter((f) => f[field] !== null && f[field] !== undefined);
}

// 渲染推送内容
export function renderBondFundReport(top, navDate, metricLabel, metricField) {
  const lines = [`💰 场外纯债 · ${metricLabel}冠军（${navDate}）`];
  if (!top) {
    lines.push("暂无数据");
    lines.push(`推送时间：${bjLabel()}（北京时间）`);
    return lines.join("\n");
  }
  lines.push(`${top.name}（${top.code}）`);
  lines.push(`类型 ${top.type || "-"}`);
  lines.push(`${metricLabel} ${fmtSigned(top[metricField])}`);
  // 冠军指标为近5日时补列近1月；冠军指标为近1月时不再重复列；近3月时补列近1月
  if (metricField !== "chg1m") lines.push(`近1月 ${fmtSigned(top.chg1m)}`);
  if (metricField !== "chg3m") lines.push(`近3月 ${fmtSigned(top.chg3m)}`);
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

// 取数 + 过滤 + 按指定指标第一名
async function buildBondFundTop(field, env = process.env) {
  const { rows } = await getRankRows();
  const pool = applyFilterChain(rows, field);
  if (!pool.length) return null;
  pool.sort((a, b) => (b[field] ?? -Infinity) - (a[field] ?? -Infinity));
  return pool[0];
}

// 通用槽位判定 + 去重 + 推送
async function maybeChampion(metric, env = process.env) {
  const conf = CHAMPIONS[metric];
  if (String(env.BOND_FUND_REPORT_ENABLED ?? "true").toLowerCase() === "false") {
    return { metric, sent: false, reason: "BOND_FUND_REPORT_ENABLED=false" };
  }
  const now = new Date();
  const bj = tzParts(now, BJ_TZ);
  const hm = bj.hour * 100 + bj.minute;
  if (hm < conf.min || hm > conf.max) return { metric, sent: false, reason: "out-of-window" };

  const state = loadState(env);
  const top = await buildBondFundTop(conf.field, env);
  if (!top) return { metric, sent: false, reason: "no-data" };
  const navDate = top.navDate || "";
  if (!navDate || state[conf.key] === navDate) return { metric, sent: false, reason: "already-sent" };

  const sent = await sendToDingtalk(renderBondFundReport(top, navDate, conf.label, conf.field), conf.title, env, "text");
  if (sent.ok) {
    state[conf.key] = navDate;
    saveState(state, env);
  }
  return { metric, sent: sent.ok, navDate, label: conf.label, errors: sent.errors };
}

// —— 稳健榜 TOP5 ——

// 多区间一致性过滤：近1月>0.5% 且 近3月>1% 且 近6月>1% 且 今年>2%，按今年收益取 TOP N
export function buildStableTop(rows, limit = STABLE_TOP_N) {
  const pool = rows
    .filter((f) => !PERIODIC_RE.test(f.name || ""))
    .filter((f) => !A_CLASS_RE.test(f.name || ""))
    .filter(
      (f) =>
        f.chg1m !== null && f.chg1m > STABLE_FILTER.chg1mMin &&
        f.chg3m !== null && f.chg3m > STABLE_FILTER.chg3mMin &&
        f.chg6m !== null && f.chg6m > STABLE_FILTER.chg6mMin &&
        f.chgYtd !== null && f.chgYtd > STABLE_FILTER.chgYtdMin
    );
  pool.sort((a, b) => (b.chgYtd ?? -Infinity) - (a.chgYtd ?? -Infinity));
  return pool.slice(0, limit);
}

// 渲染稳健榜推送内容
export function renderStableTop(topList, navDate) {
  const lines = [`📊 场外纯债 · 稳健榜TOP${topList.length}（${navDate}）`];
  lines.push("筛选：近1月>0.5% 近3月>1% 近6月>1% 今年>2%，按今年收益");
  if (!topList.length) {
    lines.push("暂无数据");
    lines.push(`推送时间：${bjLabel()}（北京时间）`);
    return lines.join("\n");
  }
  topList.forEach((f, i) => {
    lines.push(`#${i + 1} ${f.code} ${f.name}`);
    lines.push(` 1月 ${fmtSigned(f.chg1m)}`);
    lines.push(` 3月 ${fmtSigned(f.chg3m)}`);
    lines.push(` 6月 ${fmtSigned(f.chg6m)}`);
    lines.push(` 今年 ${fmtSigned(f.chgYtd)}`);
    lines.push(` 1年 ${fmtSigned(f.chg1y)}`);
    const scale = f.aumY === null || f.aumY === undefined ? "-" : `${f.aumY}亿`;
    lines.push(` 净值 ${f.nav ?? "-"}`);
    lines.push(` 规模 ${scale}｜${f.type || ""}`);
  });
  lines.push(`推送时间：${bjLabel()}（北京时间）`);
  return lines.join("\n");
}

// 取数 + 过滤 + TOP N
async function buildStableTopData(env = process.env) {
  const { rows } = await getRankRows();
  return buildStableTop(rows);
}

// 槽位判定 + 去重 + 推送
async function maybeStableTop(env = process.env) {
  if (String(env.BOND_FUND_REPORT_ENABLED ?? "true").toLowerCase() === "false") {
    return { kind: "stable", sent: false, reason: "BOND_FUND_REPORT_ENABLED=false" };
  }
  const now = new Date();
  const bj = tzParts(now, BJ_TZ);
  const hm = bj.hour * 100 + bj.minute;
  if (hm < STABLE_SLOT.min || hm > STABLE_SLOT.max) return { kind: "stable", sent: false, reason: "out-of-window" };

  const state = loadState(env);
  const topList = await buildStableTopData(env);
  if (!topList.length) return { kind: "stable", sent: false, reason: "no-data" };
  const navDate = topList[0].navDate || "";
  if (!navDate || state[STABLE_KEY] === navDate) return { kind: "stable", sent: false, reason: "already-sent" };

  const sent = await sendToDingtalk(renderStableTop(topList, navDate), STABLE_TITLE, env, "text");
  if (sent.ok) {
    state[STABLE_KEY] = navDate;
    saveState(state, env);
  }
  return { kind: "stable", sent: sent.ok, navDate, errors: sent.errors };
}

// 手动/测试：忽略窗口与去重立即推送
export async function forceStableTop(env = process.env) {
  const topList = await buildStableTopData(env);
  const navDate = topList[0]?.navDate || "";
  const content = renderStableTop(topList, navDate);
  const sent = await sendToDingtalk(content, STABLE_TITLE, env, "text");
  return { kind: "bondfund-stable", navDate, count: topList.length, sent, preview: content };
}

// 全部报告（供调度并行调用）：三冠军 + 稳健榜
export async function maybeBondFundReport(env = process.env) {
  const [c5d, c1m, c3m, stable] = await Promise.all([
    maybeChampion("5d", env).catch((error) => ({ metric: "5d", sent: false, reason: error.message })),
    maybeChampion("1m", env).catch((error) => ({ metric: "1m", sent: false, reason: error.message })),
    maybeChampion("3m", env).catch((error) => ({ metric: "3m", sent: false, reason: error.message })),
    maybeStableTop(env).catch((error) => ({ kind: "stable", sent: false, reason: error.message })),
  ]);
  return { champion5d: c5d, champion1m: c1m, champion3m: c3m, stableTop: stable };
}

// 手动/测试：忽略窗口与去重立即推送；metric: "5d" | "1m" | "3m"
export async function forceBondFundReport(metric = "1m", env = process.env) {
  const conf = CHAMPIONS[metric] || CHAMPIONS["1m"];
  const top = await buildBondFundTop(conf.field, env);
  const navDate = top?.navDate || "";
  const content = renderBondFundReport(top, navDate, conf.label, conf.field);
  const sent = await sendToDingtalk(content, conf.title, env, "text");
  return { kind: `bondfund-${metric}`, metric: conf.key, navDate, sent, preview: content };
}
