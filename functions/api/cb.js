// 场内可转债全量行情（沪深存续转债：现价 / 当日涨跌 / 成交额 / 近5日 / 近20日 / 今年涨跌）。
// 数据链路（全部免费、无 key）：
//   1. 东财数据中心报表 RPT_BOND_CB_LIST：一次请求拿全量存续转债名单（代码/名称/正股）。
//   2. 腾讯 qt.gtimg.cn 批量快照（~60只/批）：现价 / 昨收 / 当日涨跌% / 成交额 /
//      近5交易日% / 近20交易日% / 今年涨幅%。区间涨幅直接读腾讯快照字段
//      （ZQ-KZZ 标记后 +1 今年 / +2 近5日 / +9 近20日），与腾讯/东财行情页口径一致
//      （年内新上市从发行面值 100 起算）。
// 腾讯接口为国内公开行情源，无 key、免费；单次快照可拼多只，无需逐只发请求。
// 缓存：名单 6h（变化极低频），行情 10 分钟（盘中数据利于低延迟刷新）。

const REPORT_URL = "https://datacenter-web.eastmoney.com/api/data/v1/get";
const SNAP_URL = "https://qt.gtimg.cn/q="; // 批量快照，逗号分隔
const GBK = new TextDecoder("gbk");

// 腾讯/东财是国内行情源，必须直连。
// 本地 `--use-env-proxy` 会把全部 fetch 导向 7897 Clash，而 Clash 对国内行情源
// 往往不通（HTTP 000），所以这里显式用 undici 建一个「不读 env proxy」的直连 Agent，
// 避免被全局代理拦截。生产 VPS 上也同样直连国内源最快。
let directDispatcher = null;
async function getDirectDispatcher() {
  if (!directDispatcher) {
    const { Agent } = await import("undici");
    directDispatcher = new Agent({ connect: { timeout: 10_000 } });
  }
  return directDispatcher;
}

const LISTED_TTL_MS = 6 * 3600 * 1000; // 存续名单变化极低频
const QUOTE_TTL_MS = 10 * 60 * 1000; // 现价/涨幅盘中变
const SNAP_BATCH = 60; // 腾讯快照单次拼接只数
const REPORT_PAGE_SIZE = 500;

let listedCache = null; // { bonds, expiresAt }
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

function tencentSymbol(bond) {
  return `${bond.market}${bond.code}`;
}

async function fetchJson(url, headers) {
  const dispatcher = await getDirectDispatcher();
  const response = await fetch(url, { headers, dispatcher });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${url}`);
  return response;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// —— ① 存续转债名单（东财 RPT_BOND_CB_LIST 报表） ——
async function fetchListedBonds() {
  const bonds = [];
  for (let page = 1; page <= 3; page++) {
    const url = `${REPORT_URL}?reportName=RPT_BOND_CB_LIST&columns=ALL&pageSize=${REPORT_PAGE_SIZE}&pageNumber=${page}&sortColumns=LISTING_DATE&sortTypes=-1&source=WEB&client=WEB`;
    const res = await fetchJson(url, { "User-Agent": "Mozilla/5.0", Accept: "application/json" });
    const body = await res.json();
    if (!body.success) throw new Error(`CB report failed: ${body.message || body.code}`);
    const rows = body.result?.data || [];
    for (const row of rows) {
      if (row.DELIST_DATE) continue; // 已退市剔除
      const code = String(row.SECURITY_CODE || "");
      if (!code || /^404/.test(code)) continue; // 退市整理/固收
      const isSH = String(row.SECUCODE || "").endsWith(".SH");
      bonds.push({
        code,
        name: String(row.SECURITY_NAME_ABBR || ""),
        market: isSH ? "sh" : "sz",
        convertStock: String(row.CONVERT_STOCK_CODE || ""),
      });
    }
    if (rows.length < REPORT_PAGE_SIZE) break;
    await sleep(120);
  }
  return bonds;
}

async function getListedBonds() {
  const now = Date.now();
  if (listedCache && listedCache.expiresAt > now) return listedCache.bonds;
  const bonds = await fetchListedBonds();
  listedCache = { bonds, expiresAt: now + LISTED_TTL_MS };
  return bonds;
}

// —— ② 腾讯批量快照：现价 / 当日涨跌 / 成交额 / 近20日 / 今年涨幅 ——
function parseSnapshot(text) {
  const bySymbol = {};
  for (const m of text.matchAll(/v_(\w+)="([^"]*)"/g)) {
    const sym = m[1];
    const code = sym.slice(2); // 去掉 sh/sz 前缀
    const f = m[2].split("~");
    // ZQ-KZZ 标记转债品种段；其后若干字段为腾讯行情扩展指标。
    // 实测（2026-12-19）：ZQ-KZZ 位于 index 61，其后：
    //   +1 = 年初至今涨幅%（年内新上市从发行面值 100 起算）
    //   +2 = 近 5 个交易日涨幅%（与新浪日K自算逐一核对一致）
    //   +9 = 近 20 个交易日涨幅%
    // 直接取这些字段，与腾讯/东财行情页口径一致，不再自算。
    const kzz = f.indexOf("ZQ-KZZ");
    let chgYtd = null;
    let chg20 = null;
    let chg5 = null;
    if (kzz >= 0) {
      chgYtd = numOrNull(f[kzz + 1]);
      chg5 = numOrNull(f[kzz + 2]);
      chg20 = numOrNull(f[kzz + 9]);
    }
    bySymbol[code] = {
      price: numOrNull(f[3]),
      prevClose: numOrNull(f[4]),
      changePct: numOrNull(f[32]),
      amountWan: numOrNull(f[37]), // 成交额（万元），腾讯口径
      time: f[30] || "",
      chg5,
      chg20,
      chgYtd,
    };
  }
  return bySymbol;
}

async function fetchSnapshots(bonds) {
  const snaps = {};
  for (let i = 0; i < bonds.length; i += SNAP_BATCH) {
    const chunk = bonds.slice(i, i + SNAP_BATCH);
    const syms = chunk.map(tencentSymbol).join(",");
    const res = await fetchJson(`${SNAP_URL}${syms}`, {
      "User-Agent": "Mozilla/5.0",
      Referer: "https://gu.qq.com/",
    });
    const text = GBK.decode(new Uint8Array(await res.arrayBuffer()));
    Object.assign(snaps, parseSnapshot(text));
    await sleep(80);
  }
  return snaps;
}

// —— 组装：快照已含全部行情字段，直接合并名单做增量 ——
async function buildQuoteRows() {
  const bonds = await getListedBonds();
  const snaps = await fetchSnapshots(bonds);

  const rows = [];
  for (const bond of bonds) {
    const snap = snaps[bond.code];
    if (!snap?.price) continue; // 无时时行情（停牌/未上市）跳过
    rows.push({
      code: bond.code,
      name: bond.name,
      market: bond.market,
      price: snap.price,
      prevClose: snap.prevClose,
      changePct: snap.changePct,
      amountWan: snap.amountWan,
      convertStock: bond.convertStock,
      chg5: snap.chg5,
      chg20: snap.chg20,
      chgYtd: snap.chgYtd,
    });
  }
  return rows;
}

async function getQuotes() {
  const now = Date.now();
  if (quoteCache && quoteCache.expiresAt > now) return quoteCache.rows;
  if (quoteInFlight) return quoteInFlight;
  quoteInFlight = (async () => {
    try {
      const rows = await buildQuoteRows();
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
      bonds: sort,
    });
  } catch (error) {
    return json(502, {
      error: "Unable to load convertible bond quotes",
      message: error.message,
    });
  }
}