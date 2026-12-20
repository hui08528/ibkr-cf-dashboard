// 场内债券型基金全量行情（LOF / 定开债 / 债券ETF：现价 / 当日涨跌 / 成交额 /
// 近5日 / 近20日 / 今年涨跌）。
// 数据链路（全部免费、无 key）：
//   1. 东财 fundcode_search.js：一次请求拿全市场基金代码/名称/类型（微信 `~` 分隔）。
//      筛「场内代码前缀（沪 5xx / 深 1xx）+ 类型含『债券』」→ 债券型场内基金候选。
//   2. 腾讯 qt.gtimg.cn 批量快照（~60只/批）：现价 / 昨收 / 当日涨跌% / 成交额。
//      （基金快照的区间涨幅字段位置因品种而异、不可靠，故区间涨幅改用下一条自算。）
//   3. 新浪日K CN_MarketData.getKLineData 并发：自算「近5/近20交易日」「今年」涨跌幅
//      （口径：最新收盘 ÷ N个交易日前/年内首个交易日收盘 − 1）。
// 腾讯/新浪均为国内公开行情源，无 key、免费；成功候选约 212 只，全量拉取约 3~5s。
// 缓存：名单 6h（新发债基低频），行情 10 分钟（盘中数据利于低延迟刷新）。

const FUNDLIST_URL = "http://fund.eastmoney.com/js/fundcode_search.js";
const SNAP_URL = "https://qt.gtimg.cn/q="; // 批量快照，逗号分隔
const KLINE_URL = "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData";
const GBK = new TextDecoder("gbk");

// 腾讯/新浪/东财是国内行情源，必须直连（避免被 `--use-env-proxy` 的 Clash 等全局代理拦国内源）。
let directDispatcher = null;
async function getDirectDispatcher() {
  if (!directDispatcher) {
    const { Agent } = await import("undici");
    directDispatcher = new Agent({ connect: { timeout: 10_000 } });
  }
  return directDispatcher;
}

const LISTED_TTL_MS = 6 * 3600 * 1000; // 名单低频变化
const QUOTE_TTL_MS = 10 * 60 * 1000; // 行情盘中变
const SNAP_BATCH = 60; // 腾讯快照单次拼接只数
const KLINE_CONCURRENCY = 10; // 新浪日K并发（实测稳定）
const KLINE_LMT = 300; // 覆盖今年全部交易日

let listedCache = null; // { funds, expiresAt }
let quoteCache = null; // { rows, expiresAt }
let quoteInFlight = null;

function numOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function json(statusCode, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, max-age=0",
      ...extraHeaders,
    },
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url, headers) {
  const dispatcher = await getDirectDispatcher();
  const response = await fetch(url, { headers, dispatcher });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${url}`);
  return response;
}

// —— ① 债券型场内基金名单（东财全市场基金表筛选） ——
// 场内基金代码特征：深 159/16x/180 开头（sz），沪 50x/51x/530/531/508 开头（sh）。
function isOnExchange(code) {
  return /^(5[0135][0-9]|15[0-9]|1[6-9][0-9]|180)/.test(code);
}

async function fetchBondFunds() {
  const res = await fetchJson(FUNDLIST_URL, { "User-Agent": "Mozilla/5.0" });
  const text = await res.text();
  const m = text.match(/\[.*\]/s);
  if (!m) throw new Error("fundcode_search.js 无有效 JSON");
  const rows = JSON.parse(m[0]); // [{code, py, name, type, pinyin}]

  const funds = [];
  for (const row of rows) {
    const code = String(row[0] || "");
    const type = String(row[3] || "");
    if (!isOnExchange(code)) continue;
    if (!/债券/.test(type)) continue; // 只留债券型
    const isSH = /^5/.test(code);
    funds.push({
      code,
      name: String(row[2] || ""),
      type,
      market: isSH ? "sh" : "sz",
    });
  }
  return funds;
}

async function getBondFunds() {
  const now = Date.now();
  if (listedCache && listedCache.expiresAt > now) return listedCache.funds;
  const funds = await fetchBondFunds();
  listedCache = { funds, expiresAt: now + LISTED_TTL_MS };
  return funds;
}

// —— ② 腾讯批量快照：现价 / 当日涨跌 / 成交额 ——
function parseSnapshot(text) {
  const m = {};
  for (const match of text.matchAll(/v_(\w+)="([^"]*)"/g)) {
    const code = match[1].slice(2);
    const f = match[2].split("~");
    m[code] = {
      price: numOrNull(f[3]),
      prevClose: numOrNull(f[4]),
      changePct: numOrNull(f[32]),
      amountWan: numOrNull(f[37]), // 成交额（万元）
    };
  }
  return m;
}

async function fetchSnapshots(funds) {
  const snaps = {};
  for (let i = 0; i < funds.length; i += SNAP_BATCH) {
    const chunk = funds.slice(i, i + SNAP_BATCH);
    const syms = chunk.map((f) => `${f.market}${f.code}`).join(",");
    const res = await fetchJson(`${SNAP_URL}${syms}`, {
      "User-Agent": "Mozilla/5.0",
      Referer: "https://gu.qq.com/",
    });
    const text = GBK.decode(new Uint8Array(await res.arrayBuffer()));
    Object.assign(snaps, parseSnapshot(text));
    await sleep(50);
  }
  return snaps;
}

// —— ③ 新浪日K：自算近5 / 近20交易日 / 今年涨跌 ——
async function fetchKline(fund) {
  const symbol = `${fund.market}${fund.code}`;
  const url = `${KLINE_URL}?symbol=${symbol}&scale=240&ma=no&datalen=${KLINE_LMT}`;
  const res = await fetchJson(url, {
    Referer: "https://finance.sina.com.cn/",
    "User-Agent": "Mozilla/5.0",
  });
  const body = await res.json();
  if (!Array.isArray(body)) return null;
  return body
    .map((b) => ({ date: b.day, close: Number(b.close) }))
    .filter((b) => b.close > 0);
}

function intervalPct(price, baseClose) {
  if (!baseClose || baseClose <= 0 || !price) return null;
  return Math.round((price / baseClose - 1) * 10000) / 100;
}

async function enrichRange(fund, price) {
  if (!price) return { chg5: null, chg20: null, chgYtd: null };
  const bars = await fetchKline(fund);
  if (!bars?.length) return { chg5: null, chg20: null, chgYtd: null };
  const base5 = bars.at(-6);
  const base20 = bars.at(-21);
  const baseYtd = bars.find((b) => b.date >= `${new Date().getFullYear()}-01-01`);
  return {
    chg5: intervalPct(price, base5?.close),
    chg20: intervalPct(price, base20?.close),
    chgYtd: intervalPct(price, baseYtd?.close),
  };
}

// —— 组装 ——
async function buildRows() {
  const funds = await getBondFunds();
  const snaps = await fetchSnapshots(funds);

  // 方案A：全部候选都展示（含无连续行情的定开债/停牌，实时价为 null → 前端显示 —）。
  // 只对有实时现价的拉日K算区间涨幅；无行情的日K也返回 null 展示占位。
  const pool = funds.slice();
  const rows = [];
  let cursor = 0;
  const run = async () => {
    while (cursor < pool.length) {
      const i = cursor++;
      const fund = pool[i];
      const snap = snaps[fund.code] || {};
      const price = snap.price && snap.price > 0 ? snap.price : null;
      const range = price
        ? await enrichRange(fund, price).catch(() => ({ chg5: null, chg20: null, chgYtd: null }))
        : { chg5: null, chg20: null, chgYtd: null };
      rows.push({
        code: fund.code,
        name: fund.name,
        type: fund.type,
        market: fund.market,
        price,
        prevClose: snap.prevClose ?? null,
        changePct: snap.changePct ?? null,
        amountWan: snap.amountWan ?? null,
        ...range,
      });
    }
  };
  const workers = Array.from({ length: KLINE_CONCURRENCY }, () => run());
  await Promise.all(workers);
  return rows;
}

async function getQuotes() {
  const now = Date.now();
  if (quoteCache && quoteCache.expiresAt > now) return quoteCache.rows;
  if (quoteInFlight) return quoteInFlight;
  quoteInFlight = (async () => {
    try {
      const rows = await buildRows();
      quoteCache = { rows, expiresAt: Date.now() + QUOTE_TTL_MS };
      return rows;
    } finally {
      quoteInFlight = null;
    }
  })();
  return quoteInFlight;
}

export async function onRequestGet({ env }) {
  try {
    const rows = await getQuotes();
    if (!rows.length) throw new Error("no quote data");
    const sort = rows.slice().sort((a, b) => (b.amountWan ?? 0) - (a.amountWan ?? 0));
    return json(200, {
      updatedAt: new Date().toISOString(),
      total: sort.length,
      candidateCount: (await getBondFunds()).length,
      funds: sort,
    });
  } catch (error) {
    return json(502, {
      error: "Unable to load bond fund quotes",
      message: error.message,
    });
  }
}