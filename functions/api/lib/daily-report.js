// 每日收盘日报 —— 定时（非阈值）推送，与 alert-engine 的事件型告警互补
//
// 两类报告（均为北京时间窗口，调度器每分钟调一次 maybeDailyReports）：
//   1) 美股收盘报告：04:05–06:30 窗口，行情时间戳确认收盘（ET≥16:02）后推送
//      QQQ/VOO/VGT/SMH 的现价、日涨跌、距一年高点、200 日线上/下方
//   2) A股 QDII 收盘报告：15:05–15:45 窗口，cnQuotes 出现新交易日即推送
//      5 只 QDII 的现价、溢价率、换手率；NDX 组内最低溢价打标，159509 极端溢价警示
//
// 去重状态存 /data/report-state.json（{usDate, cnDate}），容器重启不重复推；
// 用"数据已更新到新交易日"而非日历判断，周末/节假日/夏令时自动适配。

import fs from "node:fs";
import path from "node:path";
import { getLatest } from "./quote-stream.js";
import { fetchDailyCandlesticks, fetchQuote } from "./longbridge.js";
import { sendToDingtalk } from "./dingtalk.js";
import { onRequestGet as marketHandler } from "../market.js";
import { onRequestGet as fearGreedHandler } from "../fear-greed.js";
import { loadStrategy } from "./strategy-store.js";
import { fetchFutures } from "./cn-futures.js";
import { maybeBondFundReport, forceBondFundReport, forceStableTop } from "./bond-fund-report.js";

const US_SYMBOLS = [
  { symbol: "QQQ", name: "纳指100" },
  { symbol: "VOO", name: "标普500" },
  { symbol: "VGT", name: "信息科技" },
  { symbol: "SMH", name: "半导体" },
];

const BJ_TZ = "Asia/Shanghai";
const US_TZ = "America/New_York";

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
      usDate: parsed.usDate || "",
      cnDate: parsed.cnDate || "",
      cnIntraday1300: parsed.cnIntraday1300 || "",
      cnIntraday1330: parsed.cnIntraday1330 || "",
      cnIntraday0935: parsed.cnIntraday0935 || "",
      cnIntraday1030: parsed.cnIntraday1030 || "",
      cnIntraday1130: parsed.cnIntraday1130 || "",
      cnIntraday1305: parsed.cnIntraday1305 || "",
      cnIntraday1400: parsed.cnIntraday1400 || "",
      cnIntraday1430: parsed.cnIntraday1430 || "",
      futuresNight2100: parsed.futuresNight2100 || "",
      futuresNight2235: parsed.futuresNight2235 || "",
      futuresNight0030: parsed.futuresNight0030 || "",
      futuresNight0400: parsed.futuresNight0400 || "",
    };
  } catch {
    return {
      usDate: "",
      cnDate: "",
      cnIntraday0935: "",
      cnIntraday1030: "",
      cnIntraday1130: "",
      cnIntraday1305: "",
      cnIntraday1400: "",
      cnIntraday1430: "",
      futuresNight2100: "",
      futuresNight2235: "",
      futuresNight0030: "",
      futuresNight0400: "",
    };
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
    console.warn(`[daily-report] 状态落盘失败: ${error.message}`);
  }
}

function tzDate(date, timeZone) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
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

function num(value) {
  // 注意：Number(null)===0、Number("")===0，必须先排除缺失值，否则溢价缺失会被当成 0%
  if (value === null || value === undefined || value === "") return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function sma(closes, n) {
  const window = closes.slice(-n);
  return window.length ? window.reduce((s, x) => s + x, 0) / window.length : null;
}

// —— 美股报告 ——

async function buildUsRows(env = process.env) {
  // 年初至今取行情快照里的长桥 CalcIndex 值（整次报告一次请求）
  const ytdBySymbol = new Map();
  try {
    const resp = await marketHandler({ env, request: { url: "http://localhost/" } });
    const body = await resp.json();
    for (const q of body.quotes || []) {
      const v = num(q.ytdChangeRate);
      if (v !== null) ytdBySymbol.set(q.symbol, v);
    }
  } catch {
    // 快照失败不影响报告主体
  }

  const rows = [];
  for (const meta of US_SYMBOLS) {
    const latest = getLatest(meta.symbol);
    const livePrice = Number(latest?.price);
    const prevClose = Number(latest?.previousClose);
    const changePct = livePrice && prevClose ? (livePrice / prevClose - 1) * 100 : null;

    // 日K：近5交易日涨跌 + 一年高点回撤 + 200 日线（失败不致命，只缺这几个派生项）
    let chg5 = null;
    let dd = null;
    let vsSma200 = null;
    let tradeDate = "";
    try {
      const bars = await fetchDailyCandlesticks(meta.symbol, 210);
      if (bars?.length) {
        const closes = bars.map((b) => Number(b.close)).filter(Number.isFinite);
        const last = Number(livePrice) || closes.at(-1);
        if (closes.length >= 6) chg5 = (last / closes.at(-6) - 1) * 100;
        const peak = Math.max(...closes);
        if (peak > 0) dd = (last / peak - 1) * 100;
        const line = sma(closes, 200);
        if (line) vsSma200 = (last / line - 1) * 100;
        tradeDate = bars.at(-1).date;
      }
    } catch {
      // 日K失败保留价格行
    }

    rows.push({ ...meta, price: livePrice || null, changePct, chg5, ytd: ytdBySymbol.get(meta.symbol) ?? null, dd, vsSma200, tradeDate });
  }
  return rows;
}

// 情绪面：CNN 恐慌贪婪（收盘后更新一次，日报天然是收盘值）+ VIX 原值（长桥 .VIX.US）
async function buildSentiment(env) {
  const out = { fg: null, vix: null };
  const [fgResponse, vixQuote] = await Promise.all([
    fearGreedHandler({ env, request: { url: "http://localhost/" } }).then((r) => r.json()).catch(() => null),
    fetchQuote("VIX", { symbol: "VIX", longbridgeSymbol: ".VIX.US" }).catch(() => null),
  ]);

  const score = Number(fgResponse?.index?.score);
  if (Number.isFinite(score)) {
    const comp = Object.fromEntries((fgResponse.components || []).map((c) => [c.key, c.score]));
    out.fg = {
      score,
      rating: fgResponse.index.ratingCn || fgResponse.index.rating || "",
      momentum: comp.market_momentum_sp125 ?? null,
      vixScore: comp.market_volatility_vix ?? null,
      breadth: comp.stock_price_breadth ?? null,
    };
  }

  const vix = Number(vixQuote?.price);
  if (Number.isFinite(vix) && vix > 0) out.vix = vix;
  return out;
}

function vixRegime(v) {
  if (v >= 40) return "极度恐慌";
  if (v >= 30) return "恐慌";
  if (v >= 20) return "波动偏高";
  if (v >= 15) return "平稳";
  return "低位平静（偏自满）";
}

function renderSentiment(s) {
  const lines = [];
  if (s.fg) {
    const parts = [];
    if (s.fg.vixScore !== null) parts.push(`VIX分项 ${s.fg.vixScore}`);
    if (s.fg.momentum !== null) parts.push(`动量 ${s.fg.momentum}`);
    if (s.fg.breadth !== null) parts.push(`广度 ${s.fg.breadth}`);
    lines.push(`恐慌贪婪：${s.fg.score} ${s.fg.rating}${parts.length ? `（${parts.join(" · ")}）` : ""}`);
  }
  if (s.vix !== null) lines.push(`VIX：${s.vix}（${vixRegime(s.vix)}）`);
  return lines;
}

// —— 纯文本"每行一个指标、标的横排"对比布局 ——
// 目标：同一指标一行，所有标的的值横排，扫一眼即可横向对比。
// 纯文本对齐用"显示宽度"填充（全角=2、半角=1），列宽按最长单元格自动取齐。

function dispWidth(text) {
  return [...String(text ?? "")].reduce((w, ch) => w + (ch.codePointAt(0) > 0xff ? 2 : 1), 0);
}

function padRight(text, width) {
  const s = String(text ?? "");
  return s + " ".repeat(Math.max(0, width - dispWidth(s)));
}

// headers: 标的代码数组（如 ["513300", "159941"]）
// metricRows: [{ label: "现价", cells: ["2.523", "1.526"], single?: boolean }]
// 输出：每个指标两行——第一行标签，第二行全部标的数值。
// 默认列对齐（padRight，该列最长值+1空格），保证竖列对齐一眼横向对比；
// 标记 single: true 的行（如年内）用单空格分隔，压缩行宽避免钉钉折行。
function comparisonBlock(headerLabel, headers, metricRows) {
  const n = headers.length;
  // 仅对非 single 行计算列宽（single 行不参与对齐，避免其宽值撑大列宽）
  const alignRows = metricRows.filter((r) => !r.single);
  const widths = [];
  for (let i = 0; i < n; i += 1) {
    const colCells = [headers[i], ...alignRows.map((r) => r.cells[i])];
    widths.push(Math.max(...colCells.map((c) => dispWidth(c))) + 1);
  }
  const lines = [];
  // 第一组：标签"标的"，下一行全部标的代码（对齐）
  lines.push(headerLabel);
  lines.push(headers.map((h, i) => padRight(h, widths[i])).join(""));
  // 之后每个指标：标签行 + 数值行（默认对齐；single 行单空格）
  for (const row of metricRows) {
    lines.push(row.label);
    if (row.single) {
      lines.push(row.cells.join(" "));
    } else {
      lines.push(row.cells.map((c, i) => padRight(c, widths[i])).join(""));
    }
  }
  return lines.join("\n");
}

function renderUs(rows, tradeDate, sentiment) {
  const lines = [`📊 美股收盘日报（${tradeDate}）`];
  const valid = rows.filter((r) => r.price);
  if (!valid.length) {
    lines.push("暂无行情");
  } else {
    const headers = valid.map((r) => r.symbol);
    const metricRows = [
      { label: "现价", cells: valid.map((r) => (num(r.price) === null ? "-" : Number(r.price).toFixed(2))) },
      { label: "今日", cells: valid.map((r) => fmtSigned(r.changePct)) },
      { label: "5日", cells: valid.map((r) => fmtSigned(r.chg5)) },
      { label: "年内", cells: valid.map((r) => (r.ytd === null || r.ytd === undefined ? "-" : fmtSigned(r.ytd))), single: true }, // 年内单空格不参与列对齐
      {
        label: "距高",
        cells: valid.map((r) => (r.dd === null ? "-" : `${r.dd >= 0 ? "+" : ""}${r.dd.toFixed(1)}%`)),
      },
      {
        label: "年线",
        cells: valid.map((r) => (r.vsSma200 === null ? "-" : fmtSigned(r.vsSma200))), // 上方 +9.4% / 下方 -9.4%，与距高同风格压缩宽度
      },
    ];
    lines.push(comparisonBlock("标的", headers, metricRows));
  }
  const sentimentLines = renderSentiment(sentiment);
  if (sentimentLines.length) {
    lines.push("情绪面");
    lines.push(...sentimentLines);
  }
  lines.push(`推送时间：${bjLabel()}（北京时间）`);
  return lines.join("\n");
}

// 收盘确认：最新行情时间戳进入 ET 16:02 后；无精确时间戳时在 ET 16:10 后兜底（收盘 16:00，Intl 自动跟随夏令时）
function isUsMarketClosed(latest, hm) {
  const ts = latest?.ts ? Date.parse(latest.ts) : NaN;
  if (Number.isFinite(ts)) {
    const et = tzParts(new Date(ts), US_TZ);
    return et.hour > 16 || (et.hour === 16 && et.minute >= 2);
  }
  return hm >= 1610;
}

async function maybeUs(state, env) {
  const now = new Date();
  // 收盘日报窗口用 ET 时区判定（Intl 自动跟随冬夏令时）：收盘 16:00 后 ET 15:05-17:30 可推
  const et = tzParts(now, US_TZ);
  const hm = et.hour * 100 + et.minute;
  if (hm < 1505 || hm > 1730) return { sent: false, reason: "out-of-window" };

  const [rows, sentiment] = await Promise.all([buildUsRows(env), buildSentiment(env)]);
  const dated = rows.filter((r) => r.tradeDate);
  const tradeDate = tzDate(now, US_TZ);
  if (state.usDate === tradeDate) return { sent: false, reason: "already-sent" };
  if (!dated.length) return { sent: false, reason: "no-kline" };

  const qqqLatest = getLatest("QQQ");
  if (!isUsMarketClosed(qqqLatest, hm)) return { sent: false, reason: "market-open" };

  const sent = await sendToDingtalk(renderUs(rows, tradeDate, sentiment), "📊 美股收盘日报", env, "text");
  if (sent.ok) {
    state.usDate = tradeDate;
    saveState(state, env);
  }
  return { sent: sent.ok, tradeDate, errors: sent.errors };
}

// —— A股 QDII 报告 ——

async function fetchCnQuotes(env) {
  const response = await marketHandler({ env, request: { url: "http://localhost/" } });
  const body = await response.json();
  return Array.isArray(body.cnQuotes) ? body.cnQuotes : [];
}

// 建议段用短名：去掉 (QDII)/(QDII-ETF) 等括号后缀，缩短行宽
function shortName(name) {
  return String(name || "").replace(/[（(][^）)]*[)）]/g, "").trim();
}

function pctText(v) {
  return `${v.toFixed(2)}%`;
}

// 美股期指单行（NQ/ES）：CME 近 24h 交易，A 股盘中即可看到当晚美股先行方向
function futuresLine(f, label) {
  if (!f || !Number.isFinite(Number(f.price))) return "";
  const pct = Number(f.changePct);
  const sign = pct > 0 ? "🔴" : pct < 0 ? "🟢" : "⚪"; // 美股红涨绿跌
  return `${label} ${Number(f.price).toLocaleString("en-US", { maximumFractionDigits: 2 })}（${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%）${f.quoteTime ? ` ${sign}` : ""}`;
}

function renderFutures(futures) {
  if (!futures) return [];
  const lines = [];
  const nqText = futuresLine(futures.NQ, "纳指期货NQ");
  const esText = futuresLine(futures.ES, "标普期货ES");
  if (!nqText && !esText) return [];
  lines.push("美股期指（先行指引）");
  if (nqText) lines.push(nqText);
  if (esText) lines.push(esText);
  if (futures.NQ?.quoteTime) lines.push(`期货时间 ${futures.NQ.quoteTime}（北京时间），红涨绿跌`);
  return lines;
}

// 美股期指夜盘独立推送：只用期指段，标题区分盘前/开盘/盘中/尾盘
export function renderFuturesNight(futures, slotLabel) {
  if (!futures) return [];
  const lines = [`🌃 美股期指夜盘（${slotLabel}）`];
  const nqText = futuresLine(futures.NQ, "纳指期货NQ");
  const esText = futuresLine(futures.ES, "标普期货ES");
  if (!nqText && !esText) return lines; // 标题仍给出，数据缺失可见
  if (nqText) lines.push(nqText);
  if (esText) lines.push(esText);
  if (futures.NQ?.quoteTime) lines.push(`期货时间 ${futures.NQ.quoteTime}（北京时间），红涨绿跌`);
  return lines;
}

// 夜盘槽位（ET 时区判定，Intl 自动跟随冬夏令时；美股 9:30 开盘 16:00 收盘）：
// 盘前 / 开盘 / 盘中 / 尾盘 各推一次。报价新鲜度上限 15min（周末/节假日休市自动跳过）。
// key 保留原北京时间槽位名（2100/2235/0030/0400）以兼容 forceReport kind 与去重状态；min/max 为 ET 分钟。
const FUTURES_NIGHT_SLOTS = {
  "2100": { min: 798, max: 802, key: "futuresNight2100", title: "🌃 美股期指夜盘（盘前）", label: "盘前", quoteAgeMaxSec: 15 * 60 },
  "2235": { min: 933, max: 937, key: "futuresNight2235", title: "🌃 美股期指夜盘（开盘）", label: "开盘", quoteAgeMaxSec: 15 * 60 },
  "0030": { min: 1228, max: 1232, key: "futuresNight0030", title: "🌃 美股期指夜盘（盘中）", label: "盘中", quoteAgeMaxSec: 15 * 60 },
  "0400": { min: 1498, max: 1502, key: "futuresNight0400", title: "🌃 美股期指夜盘（尾盘）", label: "尾盘", quoteAgeMaxSec: 15 * 60 },
};

// 报价时间戳（YYYY-MM-DD HH:MM:SS，新浪 hf_ 行情，北京时间）距现在的秒数；解析失败返回 Infinity（视为陈旧）
export function quoteAgeSec(quoteTime, now = new Date()) {
  if (!quoteTime) return Infinity;
  const m = String(quoteTime).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return Infinity;
  const ts = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`).getTime();
  if (!Number.isFinite(ts)) return Infinity;
  return (now.getTime() - ts) / 1000;
}

async function maybeFuturesNight(state, env, slot) {
  if (String(env.FUTURES_NIGHT_ENABLED ?? "true").toLowerCase() === "false") {
    return { sent: false, reason: "FUTURES_NIGHT_ENABLED=false" };
  }
  const conf = FUTURES_NIGHT_SLOTS[slot];
  if (!conf) return { sent: false, reason: `unknown-slot:${slot}` };

  const now = new Date();
  // 窗口用 ET 时区判定（Intl 自动跟随冬夏令时，推送时刻随季节平移但总落在同一美股阶段）
  const et = tzParts(now, US_TZ);
  const hm = et.hour * 100 + et.minute;
  if (hm < conf.min || hm > conf.max) return { sent: false, reason: "out-of-window" };

  // 去重：按美股交易日（ET 自然日，槽位均落在同一 ET 日内；周末休市 quoteAge 会挡住）
  const dayKey = tzDate(now, US_TZ);
  if (state[conf.key] === dayKey) return { sent: false, reason: "already-sent" };

  const futures = await fetchFutures(env);
  const nq = futures?.NQ;
  // 报价新鲜度校验：超过 15min 视为陈旧（周末/节假日期指休市时自动跳过）
  const age = quoteAgeSec(nq?.quoteTime, now);
  if (!Number.isFinite(age) || age > conf.quoteAgeMaxSec) {
    return { sent: false, reason: `stale-quote:${age === Infinity ? "no-time" : Math.round(age) + "s"}` };
  }

  const sent = await sendToDingtalk(renderFuturesNight(futures, conf.label).join("\n"), conf.title, env, "text");
  if (sent.ok) {
    state[conf.key] = dayKey;
    saveState(state, env);
  }
  return { sent: sent.ok, dayKey, slot, label: conf.label, errors: sent.errors };
}

// 单只标的（如纳指科技独苗 159509）→ 竖排：每行一个指标，单列展示
function renderSingleColumn(q, markBy = {}) {
  const mark = markBy[q.symbol] || "";
  const rows = [
    `标的${q.symbol}`,
    `现价 ${num(q.price) === null ? "-" : num(q.price)}`,
    `今日 ${fmtSigned(q.changePercent)}`,
    `溢价 ${num(q.premiumRate) === null ? "-" : num(q.premiumRate).toFixed(2) + "%"}${mark}`,
    `换手 ${num(q.turnoverRate) === null ? "-" : num(q.turnoverRate).toFixed(2) + "%"}`,
    `5日  ${fmtSigned(q.chg5)}`,
    `年内 ${fmtSigned(q.ytdChangeRate)}`,
  ];
  return rows.join("\n");
}

// QDII 单组标的 → "每行一个指标"对比块（按溢价升序排列，同列对齐）
// markBy 用于给特定标的的特定指标加标记（如 513300 溢价列加 ✅组内最低）
function buildCnComparisonBlock(quotes, { markBy = {} } = {}) {
  // 溢价升序；溢价缺失（null，偶发取不到）排最后，避免被当成 0% 排到最前误导
  const sorted = [...quotes].sort((a, b) => {
    const pa = num(a.premiumRate);
    const pb = num(b.premiumRate);
    if (pa === null && pb === null) return 0;
    if (pa === null) return 1;
    if (pb === null) return -1;
    return pa - pb;
  });
  const headers = sorted.map((q) => q.symbol);
  const mark = (sym, cell) => {
    const m = markBy[sym];
    if (!m) return cell;
    return `${cell}${m}`;
  };
  const metricRows = [
    {
      label: "现价",
      cells: sorted.map((q) => (num(q.price) === null ? "-" : String(num(q.price)))),
    },
    { label: "今日", cells: sorted.map((q) => fmtSigned(q.changePercent)) },
    {
      label: "溢价",
      cells: sorted.map((q) =>
        mark(q.symbol, num(q.premiumRate) === null ? "-" : num(q.premiumRate).toFixed(2) + "%")
      ),
    },
    { label: "换手", cells: sorted.map((q) => (num(q.turnoverRate) === null ? "-" : num(q.turnoverRate).toFixed(2) + "%")) },
    { label: "5日", cells: sorted.map((q) => fmtSigned(q.chg5)) },
    { label: "年内", cells: sorted.map((q) => fmtSigned(q.ytdChangeRate)), single: true }, // 年内单空格不参与列对齐
  ];
  return comparisonBlock("标的", headers, metricRows);
}

// 标注组内最低的 513300（NDX 组）溢价列；159509（纳指科技独苗）溢价偏高标注
// 用半角符号避免全角 emoji 破坏列对齐（✅🟠 占 2 宽会撑大列宽）
function cnMarkBy(quotes) {
  const markBy = {};
  const ndx = quotes
    .filter((q) => q.premiumGroup === "NDX")
    .filter((q) => num(q.premiumRate) !== null);
  if (ndx.length) {
    const min = Math.min(...ndx.map((q) => num(q.premiumRate)));
    const minSym = ndx.find((q) => num(q.premiumRate) === min)?.symbol;
    // 组内最低不做标记（14.78%* 的 * 去掉）
  }
  const tech = quotes.find((q) => q.symbol === "159509");
  const techPrem = num(tech?.premiumRate);
  if (techPrem !== null && techPrem >= 40) markBy["159509"] = "!!"; // 极端溢价
  else if (techPrem !== null && techPrem >= 20) markBy["159509"] = "!"; // 溢价偏高
  return markBy;
}

function renderCn(quotes, tradeDate, futures = null) {
  const tech = quotes.filter((q) => q.symbol === "159509");
  // 有行情价（price）就算有效标的：溢价偶发取不到时显示 "-"，不要整行丢掉
  const ndx = quotes
    .filter((q) => q.premiumGroup === "NDX")
    .filter((q) => num(q.price) !== null || num(q.premiumRate) !== null);
  const markBy = cnMarkBy(quotes);

  const lines = [`📊 QDII 收盘日报（${tradeDate}）`];
  lines.push("纳指科技（NDXTMC）");
  if (tech.length) lines.push(tech.map((q) => renderSingleColumn(q, markBy)).join("\n")); // 独苗组竖排展示
  else lines.push("暂无行情");
  lines.push("");
  lines.push("纳指100（NDX）");
  if (ndx.length) lines.push(buildCnComparisonBlock(ndx, { markBy }));
  else lines.push("暂无行情");
  lines.push("");
  lines.push(...renderFutures(futures));
  lines.push(`推送时间：${bjLabel()}（北京时间）`);
  return lines.join("\n");
}

// 溢价框架 → 操作建议：固定五段（买入/持有/换仓/回避/结论），编号对齐便于阅读。
// 阈值取自 strategy.params（premiumCheap/premiumFair/topPremium/premiumExpensive），与 rebalance 保持一致。
function buildPremiumAdvice(quotes, heldSymbols, params) {
  const cheap = Number(params.premiumCheap) || 2;
  const fair = Number(params.premiumFair) || 5;
  const top = Number(params.topPremium) || 8;
  const expensive = Number(params.premiumExpensive) || 20;
  const SWITCH_GAP = 3; // 高出组内最低几个百分点才提示换仓

  const grouped = new Map();
  for (const q of quotes) {
    const premium = num(q.premiumRate);
    if (premium === null) continue;
    const group = q.premiumGroup || "其他";
    if (!grouped.has(group)) grouped.set(group, []);
    grouped.get(group).push({ q, premium });
  }
  for (const rows of grouped.values()) rows.sort((a, b) => a.premium - b.premium);

  const ref = (s) => `${shortName(s.q.nameCn) || s.q.symbol}（${s.q.symbol}）`;

  // 1️⃣ 买入：逐组判断组内最低所处区间
  const buy = [];
  for (const [group, rows] of grouped) {
    const min = rows[0];
    const label = group === "NDX" ? "纳指100" : group === "NDXTMC" ? "纳指科技" : group;
    if (min.premium <= cheap) buy.push(`🟢 ${label}：${ref(min)} ${pctText(min.premium)}，便宜区可分批买入`);
    else if (min.premium <= fair) buy.push(`🟢 ${label}：${ref(min)} ${pctText(min.premium)}，合理区可小额定投`);
  }
  if (!buy.length) {
    // 以纳指100 组最低为代表说明今天为什么不买
    const ndxMin = (grouped.get("NDX") || [])[0];
    const anyMin = ndxMin || [...grouped.values()].map((r) => r[0]).sort((a, b) => a.premium - b.premium)[0];
    buy.push(
      anyMin
        ? `暂无可买标的（组内最低 ${ref(anyMin)} 溢价 ${pctText(anyMin.premium)}，高于合理线 ${fair}%）`
        : "暂无可买标的（溢价数据不可用）"
    );
  }

  // 2️⃣ 持有 / 3️⃣ 换仓·止盈（仅针对实际持仓）
  const hold = [];
  const switchList = [];
  const ndxMinForCross = (grouped.get("NDX") || [])[0];
  for (const [group, rows] of grouped) {
    const min = rows[0];
    for (const item of rows) {
      if (!heldSymbols.has(item.q.symbol)) continue;
      if (item.premium >= expensive) {
        // 持仓本身已极端溢价（如独苗组 159509）：分批止盈；纳指100 组有明显更便宜的同类时给出跨组切换目标
        const cross =
          group !== "NDX" && ndxMinForCross && item.premium - ndxMinForCross.premium >= SWITCH_GAP
            ? `；或换入同类低溢价 ${ref(ndxMinForCross)} ${pctText(ndxMinForCross.premium)}`
            : "";
        switchList.push(`🎯 ${ref(item)} ${pctText(item.premium)} 处极端溢价，可考虑分批止盈${cross}`);
      } else if (item.q.symbol === min.q.symbol) {
        hold.push(`${ref(item)} ${pctText(item.premium)}，组内最低无需换仓`);
      } else if (item.premium > fair && item.premium - min.premium >= SWITCH_GAP) {
        switchList.push(`${ref(item)} ${pctText(item.premium)} → ${ref(min)} ${pctText(min.premium)}，省 ${(item.premium - min.premium).toFixed(2)}pp`);
      }
    }
  }

  // 4️⃣ 回避：非持仓标的按极端/过热合并列出。组内最低仅在贵到极端（≥昂贵线，
  //    如独苗组 159509）时才列；过热但未到极端的组内最低不报回避（买入段已说明）。
  const extremeAvoid = [];
  const hotAvoid = [];
  for (const rows of grouped.values()) {
    const minSymbol = rows[0].q.symbol;
    for (const item of rows) {
      if (heldSymbols.has(item.q.symbol)) continue;
      const isGroupMin = item.q.symbol === minSymbol;
      const cell = `${item.q.symbol}（${pctText(item.premium)}）`;
      if (item.premium >= expensive) extremeAvoid.push(cell);
      else if (item.premium >= top && !isGroupMin) hotAvoid.push(cell);
    }
  }
  const avoid = [];
  if (extremeAvoid.length) avoid.push(`🔴 极端（≥${expensive}%）：${extremeAvoid.join("、")}`);
  if (hotAvoid.length) avoid.push(`⚠️ 过热（≥${top}%）：${hotAvoid.join("、")}`);
  if (!avoid.length) avoid.push("无（暂无过热/极端溢价的非持仓标的）");

  // 5️⃣ 结论：以纳指100 组主基调 + 极端溢价点名
  const overallMin = (grouped.get("NDX") || [])[0];
  const anyExtreme = [...grouped.values()].flat().some((r) => r.premium >= expensive);
  let conclusion;
  if (overallMin && overallMin.premium <= cheap) {
    conclusion = `${overallMin.q.symbol} 组内最低 ${pctText(overallMin.premium)}（便宜区），可分批买入，勿追高溢价标的`;
  } else if (overallMin && overallMin.premium <= fair) {
    conclusion = `${overallMin.q.symbol} 组内最低 ${pctText(overallMin.premium)}（合理区），可小额定投`;
  } else {
    conclusion = "场内纳指 QDII 溢价普遍偏高，今日不建议买入，等溢价回落再入场";
  }
  if (anyExtreme) conclusion += "；极端溢价标的一律不碰";

  // 图标式分段：用带 U+FE0F 的标准 emoji（text 类型 emoji 仍可显示，去 markdown 语法）
  return [
    `🟢 买入：${buy.join("；")}`,
    `✅ 持有：${hold.length ? hold.join("；") : "无"}`,
    `🔄 换仓·止盈：${switchList.length ? switchList.join("；") : "无"}`,
    `⚠️ 回避：${avoid.join("　")}`,
    `📌 结论：${conclusion}`,
  ];
}

// QDII 盘中日报（09:35 / 10:40 / 13:05 / 14:30 槽位）：同收盘日报的对比块 + 操作建议段
export function renderCnIntraday(quotes, tradeDate, slot, env = process.env, futures = null) {
  const conf = CN_INTRADAY_SLOTS[slot];
  const label = (conf && conf.label) || `${slot.slice(0, 2)}:${slot.slice(2)}`; // 优先取槽位配置的展示标签
  const tech = quotes.filter((q) => q.symbol === "159509");
  // 有行情价（price）就算有效标的：溢价偶发取不到时显示 "-"，不要整行丢掉
  const ndx = quotes
    .filter((q) => q.premiumGroup === "NDX")
    .filter((q) => num(q.price) !== null || num(q.premiumRate) !== null);
  const markBy = cnMarkBy(quotes);

  const strategy = loadStrategy(env);
  const held = new Set((strategy.manualPositions || []).map((p) => p.symbol));

  const lines = [`📊 QDII 盘中日报（${tradeDate} · ${label}）`];
  lines.push("纳指科技（NDXTMC）");
  if (tech.length) lines.push(tech.map((q) => renderSingleColumn(q, markBy)).join("\n")); // 独苗组竖排展示
  else lines.push("暂无行情");
  lines.push("");
  lines.push("纳指100（NDX）");
  if (ndx.length) lines.push(buildCnComparisonBlock(ndx, { markBy }));
  else lines.push("暂无行情");
  lines.push("");
  lines.push("操作建议（纳指框架·溢价）");
  lines.push(...buildPremiumAdvice(quotes, held, strategy.params));
  lines.push("");
  lines.push(...renderFutures(futures));
  lines.push(`推送时间：${bjLabel()}（北京时间）`);
  return lines.join("\n");
}

async function maybeCn(state, env) {
  const now = new Date();
  const bj = tzParts(now, BJ_TZ);
  const hm = bj.hour * 100 + bj.minute;
  if (hm < 1505 || hm > 1545) return { sent: false, reason: "out-of-window" };

  const quotes = await fetchCnQuotes(env);
  // tradingDay 是长桥给的最新交易日；休市日它停在上一交易日，天然去重
  const tradeDate = quotes.map((q) => q.tradingDay).filter(Boolean).sort().at(-1) || tzDate(now, BJ_TZ);
  if (!tradeDate || state.cnDate === tradeDate) return { sent: false, reason: "already-sent" };

  const futures = await fetchFutures(env);
  const sent = await sendToDingtalk(renderCn(quotes, tradeDate, futures), "📊 QDII收盘日报", env, "text");
  if (sent.ok) {
    state.cnDate = tradeDate;
    saveState(state, env);
  }
  return { sent: sent.ok, tradeDate, errors: sent.errors };
}

// —— QDII 盘中日报 ——
// 13:00 / 13:30 各推一次，窗口留几十秒冗余防调度抖动；按 tradeDate 去重（休市日天然跳过）。
const CN_INTRADAY_SLOTS = {
  "0935": { min: 933, max: 940, key: "cnIntraday0935", title: "📊 QDII盘中日报（09:35）", label: "09:35" },
  "1030": { min: 1038, max: 1045, key: "cnIntraday1030", title: "📊 QDII盘中日报（10:40）", label: "10:40" },
  "1130": { min: 1118, max: 1125, key: "cnIntraday1130", title: "📊 QDII盘中日报（11:20）", label: "11:20" },
  "1305": { min: 1438, max: 1445, key: "cnIntraday1305", title: "📊 QDII盘中日报（14:40）", label: "14:40" },
  "1400": { min: 1408, max: 1415, key: "cnIntraday1400", title: "📊 QDII盘中日报（14:10）", label: "14:10" },
  "1430": { min: 1428, max: 1435, key: "cnIntraday1430", title: "📊 QDII盘中日报（14:30）", label: "14:30" },
};

async function maybeCnIntraday(state, env, slot) {
  if (String(env.CN_INTRADAY_ENABLED ?? "true").toLowerCase() === "false") {
    return { sent: false, reason: "CN_INTRADAY_ENABLED=false" };
  }
  const conf = CN_INTRADAY_SLOTS[slot];
  if (!conf) return { sent: false, reason: `unknown-slot:${slot}` };

  const now = new Date();
  const bj = tzParts(now, BJ_TZ);
  const hm = bj.hour * 100 + bj.minute;
  if (hm < conf.min || hm > conf.max) return { sent: false, reason: "out-of-window" };

  const quotes = await fetchCnQuotes(env);
  const tradeDate = quotes.map((q) => q.tradingDay).filter(Boolean).sort().at(-1) || tzDate(now, BJ_TZ);
  if (!tradeDate || state[conf.key] === tradeDate) return { sent: false, reason: "already-sent" };

  // 打点：推送前打印每只 QDII 的溢价/换手是否取到，用于排查盘中早期字段为空（源头缺数据 vs 缓存/时区）
  console.log(
    `[reports] QDII 盘中 ${conf.label} 数据源检查: ${quotes
      .map((q) => `${q.symbol} 溢价=${q.premiumRate ?? "-"} 换手=${q.turnoverRate ?? "-"} 今涨=${q.changePercent ?? "-"}`)
      .join(" | ")}`
  );

  const futures = await fetchFutures(env);
  const sent = await sendToDingtalk(renderCnIntraday(quotes, tradeDate, slot, env, futures), conf.title, env, "text");
  if (sent.ok) {
    state[conf.key] = tradeDate;
    saveState(state, env);
  }
  return { sent: sent.ok, tradeDate, slot, label: conf.label, errors: sent.errors };
}

// —— 调度入口 / 手动触发 ——

export async function maybeDailyReports(env = process.env) {
  if (String(env.REPORT_ENABLED ?? "true").toLowerCase() === "false") {
    return { enabled: false };
  }
  const state = loadState(env);
  const [us, cn, bondFund, ...intradayResults] = await Promise.all([
    maybeUs(state, env).catch((error) => ({ sent: false, reason: error.message })),
    maybeCn(state, env).catch((error) => ({ sent: false, reason: error.message })),
    maybeBondFundReport(env).catch((error) => ({ champion5d: { sent: false, reason: error.message }, champion1m: { sent: false, reason: error.message }, champion3m: { sent: false, reason: error.message }, stableTop: { sent: false, reason: error.message } })),
    ...Object.keys(CN_INTRADAY_SLOTS).map((slot) => maybeCnIntraday(state, env, slot).catch((error) => ({ sent: false, reason: error.message }))),
  ]);
  const futuresNightResults = {};
  for (const slot of Object.keys(FUTURES_NIGHT_SLOTS)) {
    futuresNightResults[slot] = await maybeFuturesNight(state, env, slot).catch((error) => ({ sent: false, reason: error.message }));
  }
  // 盘中槽位结果按 key 动态归并，新增槽位无需改返回结构
  const intraday = {};
  Object.keys(CN_INTRADAY_SLOTS).forEach((slot, i) => {
    intraday[`cnIntraday${slot}`] = intradayResults[i];
  });
  return { enabled: true, us, cn, bondFund, ...intraday, futuresNightResults };
}

// 手动/测试：忽略窗口与去重，立即生成并推送；kind: "us" | "cn" | "cn-0935" | "cn-1030" | "cn-1130" | "cn-1305" | "cn-1400" | "cn-1430" | "futures-night-2100" | ...
export async function forceReport(kind, env = process.env) {
  if (kind === "bondfund" || kind === "bondfund-5d" || kind === "bondfund-1m" || kind === "bondfund-3m") {
    const metric = kind === "bondfund-5d" ? "5d" : kind === "bondfund-3m" ? "3m" : "1m";
    return forceBondFundReport(metric, env);
  }
  if (kind === "bondfund-stable") {
    return forceStableTop(env);
  }
  if (kind === "us") {
    const [rows, sentiment] = await Promise.all([buildUsRows(env), buildSentiment(env)]);
    const tradeDate = rows.find((r) => r.tradeDate)?.tradeDate || tzDate(new Date(), US_TZ);
    const content = renderUs(rows, tradeDate, sentiment);
    const sent = await sendToDingtalk(content, "📊 美股收盘日报", env, "text");
    return { kind, tradeDate, sent, preview: content };
  }
  const futuresNightSlot = kind.startsWith("futures-night-") && FUTURES_NIGHT_SLOTS[kind.slice("futures-night-".length)] ? kind.slice("futures-night-".length) : null;
  if (futuresNightSlot) {
    const futures = await fetchFutures(env);
    const content = renderFuturesNight(futures, FUTURES_NIGHT_SLOTS[futuresNightSlot].label).join("\n");
    const sent = await sendToDingtalk(content, FUTURES_NIGHT_SLOTS[futuresNightSlot].title, env, "text");
    return { kind, slot: futuresNightSlot, sent, preview: content };
  }
  const slot = kind.startsWith("cn-") && CN_INTRADAY_SLOTS[kind.slice(3)] ? kind.slice(3) : null;
  const [quotes, futures] = await Promise.all([fetchCnQuotes(env), fetchFutures(env)]);
  const tradeDate = quotes.map((q) => q.tradingDay).filter(Boolean).sort().at(-1) || tzDate(new Date(), BJ_TZ);
  if (slot) {
    const content = renderCnIntraday(quotes, tradeDate, slot, env, futures);
    const sent = await sendToDingtalk(content, CN_INTRADAY_SLOTS[slot].title, env, "text");
    return { kind, tradeDate, sent, preview: content };
  }
  const content = renderCn(quotes, tradeDate, futures);
  const sent = await sendToDingtalk(content, "📊 QDII收盘日报", env, "text");
  return { kind, tradeDate, sent, preview: content };
}
