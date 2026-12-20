// 场外纯债冠军每日推送（近5日冠军 + 近1月冠军）—— 与 QDII 收盘日报同机制（窗口 + 交易日去重 + 状态落盘）
//
// 内容：纯债基金（剔混合二级）→ 剔定期/持有期 → 剔 A 类 → 按指定指标取第一名，
// 附带近3月/今年/近1年/规模/净值等完整指标，落钉钉。
// 两个槽位：
//   - 近5日冠军：14:50（取 chg1w，约等于近5个交易日）
//   - 近1月冠军：15:30（取 chg1m）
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
    };
  } catch {
    return { bondFundChamp5d: "", bondFundChamp1m: "", bondFundChamp3m: "" };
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

// 三个冠军报告（供调度并行调用）：近5日 + 近1月 + 近3月
export async function maybeBondFundReport(env = process.env) {
  const [c5d, c1m, c3m] = await Promise.all([
    maybeChampion("5d", env).catch((error) => ({ metric: "5d", sent: false, reason: error.message })),
    maybeChampion("1m", env).catch((error) => ({ metric: "1m", sent: false, reason: error.message })),
    maybeChampion("3m", env).catch((error) => ({ metric: "3m", sent: false, reason: error.message })),
  ]);
  return { champion5d: c5d, champion1m: c1m, champion3m: c3m };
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
