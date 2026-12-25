// 纳指 ETF 买点 / 风险雷达（小版本：159941.SZ + QQQ.US）
//
// 数据：长桥日K（含盘中当日动态K），一次取 320 根，本地计算指标，无额外额度。
// 四类仓位状态：
//   pullback  回调观察：近5日<0，近1月>0，近3月>0
//   trial     企稳试仓：MACD 绿柱缩短/金叉，且收盘收复 MA20
//   confirm   趋势确认：站上 MA60/MA200，或收盘突破近20日平台
//   risk      高位减仓：近15日过热后 KDJ/RSI 多组死叉，MACD 红柱走弱
// 另有独立均线风控（仅 159941）：首次跌破 MA20 / MA60。
//
// 注意：这些是机动仓位管理提醒，不是清仓/买卖指令。状态持久化后只在
// 「无信号 -> 有信号」或风险升级时推送；同一状态持续期间不重复打扰。

import fs from "node:fs";
import path from "node:path";
import { fetchDailyCandlesticks } from "./longbridge.js";
import { fetchQdiiPremium } from "./cn-premium.js";
import { sendToDingtalk } from "./dingtalk.js";

export const RADAR_SYMBOLS = [
  { code: "159941.SZ", symbol: "159941", name: "纳指ETF广发", market: "CN", timezone: "Asia/Shanghai" },
  { code: "QQQ.US", symbol: "QQQ", name: "纳指100ETF", market: "US", timezone: "America/New_York" },
];

const BAR_COUNT = 320;
const MONTH_TRADING_DAYS = 22;
const QUARTER_TRADING_DAYS = 66;

const STATE_LABELS = {
  pullback: "回调观察",
  trial: "企稳试仓",
  confirm: "趋势确认",
  risk: "高位减仓",
  risk_upgrade: "风险加大",
  break_ma20: "跌破MA20",
  break_ma60: "跌破MA60",
};

const STATE_ADVICE = {
  pullback: "中期趋势仍在，短线回调；先观察，不急于接飞刀。",
  trial: "短线修复，可考虑用机动仓分批试仓，主仓保留。",
  confirm: "中期趋势转强，可按原计划分批提高仓位；若溢价偏高或短线过热，不追高，等回踩或溢价收敛。",
  risk: "高位动量共振转弱，可考虑降低机动仓，主仓以 MA20/MA60 为纪律。",
  risk_upgrade: "MACD 死叉或跌破 MA20，短线风险升级；优先控制机动仓。",
  break_ma20: "首次跌破 MA20，短线第一风控线失守；若收盘不能收回，注意降低机动仓，主仓继续看 MA60。",
  break_ma60: "首次跌破 MA60，中期趋势转弱；重点控制机动仓，并检查 MA200 与溢价是否同时收敛。",
};

function num(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round(value, digits = 2) {
  const n = num(value);
  return n === null ? null : Number(n.toFixed(digits));
}

function pct(current, base) {
  if (!Number.isFinite(current) || !Number.isFinite(base) || base === 0) return null;
  return round((current / base - 1) * 100, 2);
}

function ema(values, period) {
  const alpha = 2 / (period + 1);
  const out = [];
  let previous = values[0];
  for (let i = 0; i < values.length; i += 1) {
    previous = i === 0 ? values[0] : values[i] * alpha + previous * (1 - alpha);
    out.push(previous);
  }
  return out;
}

// 国内行情软件的 SMA(X,N,1)：Y = (X + (N-1)*Y_prev) / N，初始 50。
function smaCN(values, period) {
  const out = [];
  let previous = 50;
  for (let i = 0; i < values.length; i += 1) {
    previous = (values[i] + (period - 1) * previous) / period;
    out.push(previous);
  }
  return out;
}

function rsi(closes, period) {
  let avgGain = 0;
  let avgLoss = 0;
  const out = [];
  for (let i = 0; i < closes.length; i += 1) {
    if (i === 0) {
      out.push(null);
      continue;
    }
    const change = closes[i] - closes[i - 1];
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);
    if (i <= period) {
      avgGain += gain;
      avgLoss += loss;
      if (i === period) {
        avgGain /= period;
        avgLoss /= period;
      }
      out.push(i < period ? null : avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
      out.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
    }
  }
  return out;
}

function movingAverage(closes, period, index) {
  if (index < period - 1) return null;
  let sum = 0;
  for (let i = index - period + 1; i <= index; i += 1) sum += closes[i];
  return sum / period;
}

function crossedDown(fast, slow, index, withinDays = 5) {
  for (let i = Math.max(1, index - withinDays + 1); i <= index; i += 1) {
    if (fast[i - 1] >= slow[i - 1] && fast[i] < slow[i]) return true;
  }
  return false;
}

function crossedUp(fast, slow, index, withinDays = 3) {
  for (let i = Math.max(1, index - withinDays + 1); i <= index; i += 1) {
    if (fast[i - 1] <= slow[i - 1] && fast[i] > slow[i]) return true;
  }
  return false;
}

export function calculateIndicators(bars) {
  const closes = bars.map((bar) => bar.close);
  const highs = bars.map((bar) => bar.high);
  const lows = bars.map((bar) => bar.low);
  const index = closes.length - 1;

  const ema12 = ema(closes, 12);
  const ema26 = ema(closes, 26);
  const dif = closes.map((_, i) => ema12[i] - ema26[i]);
  const dea = ema(dif, 9);
  const macdHist = dif.map((value, i) => 2 * (value - dea[i]));

  const rsi6 = rsi(closes, 6);
  const rsi12 = rsi(closes, 12);
  const rsi24 = rsi(closes, 24);

  const rsv = closes.map((close, i) => {
    const start = Math.max(0, i - 8);
    const high = Math.max(...highs.slice(start, i + 1));
    const low = Math.min(...lows.slice(start, i + 1));
    return high > low ? ((close - low) / (high - low)) * 100 : 50;
  });
  const k = smaCN(rsv, 3);
  const d = smaCN(k, 3);
  const j = k.map((value, i) => 3 * value - 2 * d[i]);

  // SKDJ(9,3)：RSV 先做 EMA，再对 RSV 做 EMA 得 K，D 为 K 的 3 日均值。
  const skdjRsv = ema(rsv, 3);
  const sk = ema(skdjRsv, 3);
  const sd = sk.map((_, i) => {
    const start = Math.max(0, i - 2);
    const slice = sk.slice(start, i + 1);
    return slice.reduce((sum, value) => sum + value, 0) / slice.length;
  });

  const close = closes[index];
  const prevClose = closes[index - 1];
  const returns = {
    chg1d: pct(close, prevClose),
    chg5d: pct(close, closes[index - 5]),
    chg1m: pct(close, closes[index - MONTH_TRADING_DAYS]),
    chg3m: pct(close, closes[index - QUARTER_TRADING_DAYS]),
  };

  const ma = {
    ma5: round(movingAverage(closes, 5, index), 3),
    ma10: round(movingAverage(closes, 10, index), 3),
    ma20: round(movingAverage(closes, 20, index), 3),
    ma60: round(movingAverage(closes, 60, index), 3),
    ma200: round(movingAverage(closes, 200, index), 3),
  };

  const reclaimedMa60 = close > ma.ma60 && closes[index - 1] <= movingAverage(closes, 60, index - 1);
  const reclaimedMa200 = ma.ma200 !== null && close > ma.ma200 && closes[index - 1] <= movingAverage(closes, 200, index - 1);
  const high20 = Math.max(...highs.slice(Math.max(0, index - 19), index + 1));
  const high60 = Math.max(...highs.slice(Math.max(0, index - 59), index + 1));
  const previousHigh20 = Math.max(...highs.slice(Math.max(0, index - 20), index));
  const recentRsi6High = Math.max(...rsi6.slice(Math.max(0, index - 14), index + 1).filter(Number.isFinite));
  const recentKHigh = Math.max(...k.slice(Math.max(0, index - 14), index + 1));

  const macdGolden = crossedUp(dif, dea, index, 3);
  const macdDead = crossedDown(dif, dea, index, 5);
  const greenShrinking = macdHist[index] < 0 && macdHist[index] > macdHist[index - 1];
  const redShrinking = macdHist[index] > 0 && macdHist[index] < macdHist[index - 1];
  const aboveMa20 = close > ma.ma20;
  const reclaimedMa20 = aboveMa20 && closes[index - 1] <= movingAverage(closes, 20, index - 1);
  const brokeMa20 = close < ma.ma20 && closes[index - 1] >= movingAverage(closes, 20, index - 1);
  const brokeMa60 = ma.ma60 !== null && close < ma.ma60 && closes[index - 1] >= movingAverage(closes, 60, index - 1);

  const kdjDead = crossedDown(k, d, index, 5);
  const skdjDead = crossedDown(sk, sd, index, 5);
  const rsiDead =
    (crossedDown(rsi6, rsi12, index, 5) || crossedDown(rsi6, rsi24, index, 5)) &&
    rsi6[index] < rsi12[index] &&
    rsi6[index] < rsi24[index];
  const momentumGroups = [kdjDead, skdjDead, rsiDead].filter(Boolean).length;
  const overheated = recentRsi6High >= 80 || recentKHigh >= 85;
  const nearHigh = close >= high60 * 0.95;
  const highRisk = overheated && nearHigh && momentumGroups >= 2 && (redShrinking || macdDead);
  const riskUpgrade = highRisk && (macdDead || close < ma.ma20);

  // 平台突破：盘中价须比此前20日平台高点高出至少 0.5%，过滤盘中只高出 0.06%
  // 这类勉强穿越造成的抖动；且要求 MACD 多头（DIF>DEA）减少假突破。
  const platformBreakout = close > previousHigh20 * 1.005 && close > ma.ma20 && dif[index] > dea[index];
  const trendConfirm = reclaimedMa60 || reclaimedMa200 || platformBreakout;
  const confirmReason = reclaimedMa200
    ? "站上 MA200"
    : reclaimedMa60
      ? "站上 MA60"
      : platformBreakout
        ? "突破近20日平台且 MACD 多头"
        : "";

  const pullback = returns.chg5d < 0 && returns.chg1m > 0 && returns.chg3m > 0;
  // 4/23 型：首次收复 MA20 时 MACD 已在多头区域（金叉可能发生在数日前），
  // 不能只看「最近3日刚金叉」；也允许仍在绿柱区但已收复 MA20 的提前试仓。
  const trial =
    (reclaimedMa20 && (dif[index] > dea[index] || macdHist[index] > macdHist[index - 1])) ||
    (macdGolden && aboveMa20);

  return {
    close: round(close, 3),
    prevClose: round(prevClose, 3),
    ...returns,
    ...ma,
    high20: round(high20, 3),
    high60: round(high60, 3),
    drawdown20: pct(close, high20),
    drawdown60: pct(close, high60),
    rsi6: round(rsi6[index], 1),
    rsi12: round(rsi12[index], 1),
    rsi24: round(rsi24[index], 1),
    k: round(k[index], 1),
    d: round(d[index], 1),
    j: round(j[index], 1),
    sk: round(sk[index], 1),
    sd: round(sd[index], 1),
    dif: round(dif[index], 3),
    dea: round(dea[index], 3),
    macdHist: round(macdHist[index], 3),
    macdGolden,
    macdDead,
    greenShrinking,
    redShrinking,
    aboveMa20,
    reclaimedMa20,
    brokeMa20,
    brokeMa60,
    kdjDead,
    rsiDead,
    overheated,
    nearHigh,
    platformBreakout,
    confirmReason,
    pullback,
    trial,
    confirm: trendConfirm,
    risk: highRisk,
    riskUpgrade,
  };
}

async function loadSnapshot(meta) {
  let bars = await fetchDailyCandlesticks(meta.code, BAR_COUNT);
  // 长桥偶发连接超时；雷达每分钟运行，单次重试即可，不因一次抖动丢掉整个标的。
  if (!bars) {
    await new Promise((resolve) => setTimeout(resolve, 800));
    bars = await fetchDailyCandlesticks(meta.code, BAR_COUNT);
  }
  if (!bars || bars.length < QUARTER_TRADING_DAYS + 2) {
    throw new Error(`${meta.code} 日K不足（需要至少 ${QUARTER_TRADING_DAYS + 2} 根）`);
  }

  const normalized = bars
    .map((bar) => ({
      ...bar,
      open: num(bar.open) ?? num(bar.close),
      high: num(bar.high) ?? Math.max(num(bar.open) ?? num(bar.close), num(bar.close)),
      low: num(bar.low) ?? Math.min(num(bar.open) ?? num(bar.close), num(bar.close)),
      close: num(bar.close),
    }))
    .filter((bar) => bar.close > 0);
  const indicators = calculateIndicators(normalized);

  let premium = null;
  if (meta.market === "CN") {
    premium = await fetchQdiiPremium(meta.symbol, indicators.close).catch(() => null);
  }

  // 是否已收盘：不在常规交易时段，或用当日完整日K（最后一根 close 已定稿）。
  // 盘中最后一根动态K线 close = 当时最新价，收盘后该K线 close 更新为收盘价。
  const now = new Date();
  const confirmed = !isMarketSession(meta, now);
  const lastBarIsToday = normalized.at(-1).date ===
    `${timeParts(meta.timezone, now).year}-${timeParts(meta.timezone, now).month}-${timeParts(meta.timezone, now).day}`;

  return {
    ...meta,
    barDate: normalized.at(-1).date,
    price: indicators.close,
    changePct: indicators.chg1d,
    premiumRate: premium?.premiumRate ?? null,
    turnoverRate: premium?.turnoverRate ?? null,
    scale: premium?.scale ?? null,
    confirmed,
    lastBarIsToday,
    indicators,
  };
}

function stateFile(env) {
  if (env.NASDAQ_RADAR_STATE_FILE) return env.NASDAQ_RADAR_STATE_FILE;
  // 生产容器是 Linux，默认写挂载卷 /data；本地 Windows 开发落到项目 data/。
  return process.platform === "win32"
    ? path.join(process.cwd(), "data", "nasdaq-radar-state.json")
    : "/data/nasdaq-radar-state.json";
}

function loadState(env) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(env), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveState(state, env) {
  try {
    const file = stateFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    console.warn(`[nasdaq-radar] 状态落盘失败: ${error.message}`);
  }
}

function timeParts(timeZone, date = new Date()) {
  const parts = {};
  for (const part of new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
  }).formatToParts(date)) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  return parts;
}

export function isMarketSession(meta, now = new Date()) {
  const p = timeParts(meta.timezone, now);
  if (p.weekday === "Sat" || p.weekday === "Sun") return false;
  const minutes = Number(p.hour) * 60 + Number(p.minute);
  if (meta.market === "CN") {
    return (minutes >= 9 * 60 + 30 && minutes <= 11 * 60 + 35) ||
      (minutes >= 13 * 60 && minutes <= 15 * 60 + 5);
  }
  // 美股常规时段 09:30–16:05（时区由 Intl 处理夏令时）。
  return minutes >= 9 * 60 + 30 && minutes <= 16 * 60 + 5;
}

// 交易所节假日无法仅靠周末判断：若最新K线已明显早于本次市场日期，
// 说明没有新交易，避免在休市日反复评估/推送同一形态。
function isFreshBar(snapshot, now = new Date()) {
  const marketDate = timeParts(snapshot.timezone, now);
  return snapshot.barDate === `${marketDate.year}-${marketDate.month}-${marketDate.day}`;
}

function signed(value, suffix = "%") {
  if (value === null || value === undefined) return "—";
  return `${value > 0 ? "+" : ""}${value}${suffix}`;
}

function emojiFor(kind) {
  return kind === "risk" || kind === "risk_upgrade" || kind.startsWith("break_")
    ? "⚠️"
    : kind === "confirm"
      ? "🚀"
      : kind === "trial"
        ? "🟢"
        : "👀";
}

export function formatRadarMessage(events, snapshots, now = new Date()) {
  const lines = [`纳指雷达 · ${events.map((event) => STATE_LABELS[event.kind]).join(" / ")}`, ""];
  for (const event of events) {
    const s = event.snapshot;
    const i = s.indicators;
    lines.push(`${emojiFor(event.kind)} ${s.name} ${s.symbol}｜${STATE_LABELS[event.kind]}`);
    lines.push(`现价 ${s.price}`);
    lines.push(`1日 ${signed(i.chg1d)}`);
    lines.push(`5日 ${signed(i.chg5d)}`);
    lines.push(`1月 ${signed(i.chg1m)}`);
    lines.push(`3月 ${signed(i.chg3m)}`);
    lines.push(`MA20 ${i.ma20 ?? "—"}`);
    lines.push(`MA60 ${i.ma60 ?? "—"}`);
    lines.push(`MA200 ${i.ma200 ?? "—"}`);
    lines.push(`RSI6 ${i.rsi6 ?? "—"}`);
    lines.push(`KDJ ${i.k ?? "—"}/${i.d ?? "—"}`);
    lines.push(`SKDJ ${i.sk ?? "—"}/${i.sd ?? "—"}`);
    lines.push(`MACD柱 ${i.macdHist ?? "—"}`);
    if (s.market === "CN") {
      lines.push(`溢价率 ${signed(s.premiumRate)}`);
      if (s.turnoverRate !== null) lines.push(`换手率 ${s.turnoverRate}%`);
    }
    let advice = STATE_ADVICE[event.kind];
    if (event.kind === "confirm" && i.confirmReason) {
      // 已收盘：当日完整日K定稿，标注「收盘确认」；仍在交易时段：盘中动态K，标注「盘中」。
      const confirmSuffix = s.confirmed ? "（收盘确认）" : "（盘中）";
      advice = `${i.confirmReason}${confirmSuffix}。${advice}`;
    }
    if (event.kind.startsWith("break_") && i.macdDead) advice += " MACD 同步死叉，注意动量与均线共振。";
    if (event.kind.startsWith("break_") && i.risk) advice += " 高位动量指标也已转弱。";
    if (s.market === "CN" && s.premiumRate !== null && s.premiumRate >= 10) {
      advice += ` 当前溢价 ${s.premiumRate}% 偏高，不宜只看技术信号追价。`;
    } else if (i.rsi6 !== null && i.rsi6 >= 75 && (event.kind === "confirm" || event.kind === "trial")) {
      advice += ` RSI6 ${i.rsi6} 已偏热，避免一次性追满。`;
    }
    lines.push(advice);
    lines.push("");
  }

  const others = snapshots.filter((s) => !events.some((event) => event.snapshot.code === s.code));
  if (others.length) {
    lines.push(`另一市场快照${others.length === 1 ? ` ${others[0].symbol}` : ""}`);
    for (const s of others) {
      if (others.length > 1) lines.push(s.symbol);
      const i = s.indicators;
      lines.push(`${s.price}（${signed(s.changePct)}）`);
      lines.push(`5日 ${signed(i.chg5d)}`);
      lines.push(`1月 ${signed(i.chg1m)}`);
      lines.push(`3月 ${signed(i.chg3m)}`);
      lines.push(`RSI6 ${i.rsi6 ?? "—"}`);
      lines.push(`MACD柱 ${i.macdHist ?? "—"}`);
    }
    lines.push("");
  }
  snapshots.forEach((s, index) => {
    const suffix = index === snapshots.length - 1
      ? " · 盘中动态值会变化，收盘确认更可靠。信号仅用于机动仓管理，非投资建议。"
      : "";
    lines.push(`数据K线 ${s.symbol}:${s.barDate}${suffix}`);
  });
  return lines.join("\n");
}

// dryRun=true 只返回消息、不写状态、不推送；force=true 强制重算并推送当前成立的信号。
export async function runNasdaqRadar(env = process.env, options = {}) {
  const { dryRun = false, force = false, symbols = null, evaluateSymbols = null, now = new Date(), send = true } = options;
  const metas = RADAR_SYMBOLS.filter((meta) => !symbols || symbols.includes(meta.code) || symbols.includes(meta.symbol));
  const snapshots = [];
  const errors = [];

  for (const meta of metas) {
    try {
      snapshots.push(await loadSnapshot(meta));
    } catch (error) {
      errors.push({ symbol: meta.symbol, message: error.message });
      console.warn(`[nasdaq-radar] ${meta.code} 失败: ${error.message}`);
    }
  }

  const state = dryRun ? loadState(env) : loadState(env);
  const nextState = { ...state };
  const events = [];
  const tradeDateByMarket = {};

  for (const snapshot of snapshots) {
    const i = snapshot.indicators;
    // evaluateSymbols 用于「只评估当前开市市场，另一市场仅附快照」。
    if (evaluateSymbols && !evaluateSymbols.includes(snapshot.code) && !evaluateSymbols.includes(snapshot.symbol)) continue;
    // 手动预览仍展示最新可得数据；只有自动调度要求K线属于当前交易日。
    if (!options.allowStale && !dryRun && !isFreshBar(snapshot, now)) continue;
    const date = snapshot.barDate;
    tradeDateByMarket[snapshot.market] = date;
    const previous = state[snapshot.code] || {};
    const active = { ...(previous.active || {}) };

    // risk_upgrade 是 risk 的升级事件；risk 已推送过且当日升级时仍可再推一次。
    const candidates = [
      { kind: "pullback", on: i.pullback },
      { kind: "trial", on: i.trial },
      { kind: "confirm", on: i.confirm },
      // risk_upgrade 属于同一波 risk 的升级；两者同时成立时只发升级，
      // 但 risk 的 active 也置 true，避免次日又退回推一条普通减仓。
      { kind: "risk", on: i.risk },
      { kind: "risk_upgrade", on: i.riskUpgrade },
      // 均线跌破是独立风控事件，只对 159941 启用；QQQ 仅展示均线数值。
      { kind: "break_ma20", on: snapshot.code === "159941.SZ" && i.brokeMa20 },
      { kind: "break_ma60", on: snapshot.code === "159941.SZ" && i.brokeMa60 },
    ];

    const pending = [];
    for (const candidate of candidates) {
      const wasActive = Boolean(active[candidate.kind]);
      const alreadySentDate = previous.lastSent?.[candidate.kind] || "";
      const isNewEdge = candidate.on && !wasActive;
      const isSameDayUpgrade =
        candidate.kind === "risk_upgrade" &&
        candidate.on &&
        alreadySentDate !== date &&
        (previous.lastSent?.risk === date || previous.lastSent?.risk_upgrade === date);
      if (candidate.on && (force || ((isNewEdge || isSameDayUpgrade) && alreadySentDate !== date))) {
        pending.push(candidate.kind);
      }
      active[candidate.kind] = candidate.on;
    }

    // 同一标的同一轮可能同时满足「回调观察」和「高位减仓」等矛盾状态，
    // 只推优先级最高的一条；其余状态仍记录，后续升级时可继续提示。
    const priority = ["break_ma60", "break_ma20", "risk_upgrade", "risk", "confirm", "trial", "pullback"];
    const kind = priority.find((name) => pending.includes(name));
    if (kind) events.push({ kind, snapshot });
    if (kind && !dryRun) {
      // 只给实际推出的状态写 lastSent。被更高优先级压制的候选不标记已推，
      // 例如风险解除后仍可出现「回调观察」的新边沿。
      nextState[snapshot.code] = {
        ...(nextState[snapshot.code] || {}),
        active,
        lastSent: {
          ...(nextState[snapshot.code]?.lastSent || previous.lastSent || {}),
          [kind]: date,
        },
      };
    }

    if (!dryRun) {
      nextState[snapshot.code] = {
        ...(nextState[snapshot.code] || previous),
        active,
        barDate: date,
        updatedAt: now.toISOString(),
        lastSent: nextState[snapshot.code]?.lastSent || previous.lastSent || {},
      };
    }
  }

  let delivery = null;
  let message = "";
  if (events.length) {
    message = formatRadarMessage(events, snapshots, now);
    if (!dryRun && send) {
      delivery = await sendToDingtalk(message, `纳指雷达 ${STATE_LABELS[events[0].kind]}`, env, "text");
      if (!delivery.ok) {
        // 推送失败不写入 lastSent，并清除对应 active 边沿，下一轮可重新触发。
        for (const event of events) {
          const saved = nextState[event.snapshot.code];
          if (saved?.lastSent) delete saved.lastSent[event.kind];
          if (saved?.active) saved.active[event.kind] = false;
        }
      }
    }
  }

  if (!dryRun) saveState(nextState, env);

  return {
    checkedAt: now.toISOString(),
    tradeDateByMarket,
    signalCount: events.length,
    events: events.map((event) => ({ symbol: event.snapshot.symbol, kind: event.kind, label: STATE_LABELS[event.kind] })),
    snapshots,
    errors,
    message,
    delivery,
  };
}

// 调度器：每分钟调用，仅在各自市场盘中（含收盘后几分钟）真正请求。
let lastTickMinute = "";
let tickRunning = false;
export function startNasdaqRadarScheduler(env = process.env) {
  if (String(env.NASDAQ_RADAR_ENABLED ?? "true").toLowerCase() === "false") {
    console.log("[nasdaq-radar] NASDAQ_RADAR_ENABLED=false，调度未启动");
    return;
  }
  const intervalSeconds = Math.max(30, Number(env.NASDAQ_RADAR_INTERVAL_SECONDS) || 60);

  const tick = async () => {
    if (tickRunning) return;
    tickRunning = true;
    try {
      const now = new Date();
      const due = RADAR_SYMBOLS.filter((meta) => isMarketSession(meta, now));
      if (!due.length) return;
      const minuteKey = `${now.toISOString().slice(0, 16)}-${due.map((m) => m.code).join(",")}`;
      if (minuteKey === lastTickMinute) return;
      lastTickMinute = minuteKey;
      // 始终拉两个市场用于消息对照；只对当前开市的市场做状态评估/去重。
      const result = await runNasdaqRadar(env, {
        evaluateSymbols: due.map((m) => m.code),
        now,
      });
      if (result.signalCount) {
        console.log(`[nasdaq-radar] 推送 ${result.signalCount} 条信号: ${result.events.map((e) => `${e.symbol}:${e.kind}`).join(", ")}`);
      }
    } catch (error) {
      console.warn(`[nasdaq-radar] 调度异常: ${error.message}`);
    } finally {
      tickRunning = false;
    }
  };

  setTimeout(tick, 30_000);
  setInterval(tick, intervalSeconds * 1000);
  console.log(`[nasdaq-radar] 盘中雷达调度已启动，间隔 ${intervalSeconds}s`);
}
