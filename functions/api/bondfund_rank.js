// 场外债券型基金全量排行（纯债券型，剔除混合二级）。
// 数据链路（全部免费、无 key）：
//   1. 东财 rankhandler.aspx：一次请求拿债券型全量排行，字段自带净值/区间涨幅/成立日，无需自算。
//      ft=zq 返回 zq_count:5115（含 1694 只「债券型-混合二级」）。
//   2. 东财 fundcode_search.js：按 code 关联官方细分类型，剔除「债券型-混合二级」→ 3421 只。
// 单次 pn=6000 可全量拉回（实测 ~5s / 832KB），无需分页。
// 缓存：类型映射 6h（fundcode 低频变化），行情 10 分钟（净值/区间涨幅每日更新，10 分钟足够新）。

const RANK_URL = "https://fund.eastmoney.com/data/rankhandler.aspx";
const FUNDLIST_URL = "http://fund.eastmoney.com/js/fundcode_search.js";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";

// 东财是国内行情源，必须直连（避免被 `--use-env-proxy` 的 Clash 等全局代理拦国内源）。
let directDispatcher = null;
async function getDirectDispatcher() {
  if (!directDispatcher) {
    const { Agent } = await import("undici");
    directDispatcher = new Agent({ connect: { timeout: 10_000 } });
  }
  return directDispatcher;
}

const TYPE_TTL_MS = 6 * 3600 * 1000; // 类型映射低频变化
const RANK_TTL_MS = 10 * 60 * 1000; // 净值每日更新，10 分钟缓存足够
const RANK_PAGE_SIZE = 6000; // 单次拉全量 5115 只

// 剔除类型：混合二级债基（权益仓位较高，不属「纯债券型」口径）
const EXCLUDE_TYPES = new Set(["债券型-混合二级"]);

let typeCache = null; // { typesByCode, expiresAt }
let rankCache = null; // { rows, expiresAt }
let rankInFlight = null;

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

function numOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

async function fetchText(url, headers) {
  const dispatcher = await getDirectDispatcher();
  const response = await fetch(url, { headers, redirect: "follow", dispatcher });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${url}`);
  return response.text();
}

// —— ① 官方细分类型映射（fundcode_search.js） ——
async function fetchTypesByCode() {
  const text = await fetchText(FUNDLIST_URL, { "User-Agent": UA });
  const m = text.match(/\[.*\]/s);
  if (!m) throw new Error("fundcode_search.js 无有效 JSON");
  const rows = JSON.parse(m[0]); // [{code, py, name, type, pinyin}]
  const map = {};
  for (const row of rows) {
    const code = String(row[0] || "");
    if (code) map[code] = String(row[3] || "");
  }
  return map;
}

async function getTypesByCode() {
  const now = Date.now();
  if (typeCache && typeCache.expiresAt > now) return typeCache.typesByCode;
  const map = await fetchTypesByCode();
  typeCache = { typesByCode: map, expiresAt: now + TYPE_TTL_MS };
  return map;
}

// —— ② rankhandler 全量拉取 ——
// datas 数组：每条形如
//   [code,name,py,净值日期,单位净值,累计净值,日涨%,近1周,近1月,近3月,近6月,近1年,近2年,近3年,今年来,成立来,成立日,1,...]
async function fetchRankRows() {
  const params = new URLSearchParams({
    op: "ph",
    dt: "kf",
    ft: "zq", // 债券型（含混合二级，见下步剔除）
    rs: "",
    gs: "0",
    sc: "jnzf", // 今年来涨幅排序
    st: "desc",
    qdii: "",
    tabSubtype: ",,,,,", // 默认所有债券型
    pi: "1",
    pn: String(RANK_PAGE_SIZE),
    dx: "1",
  });
  const url = `${RANK_URL}?${params.toString()}&v=${new Date().getFullYear()}-${String(
    new Date().getMonth() + 1
  ).padStart(2, "0")}${String(new Date().getDate()).padStart(2, "0")}`;
  const text = await fetchText(url, { "User-Agent": UA, Referer: "https://fund.eastmoney.com/data/fundranking.html" });
  const m = text.match(/datas:(\[.*\]),allRecords:(\d+)/s);
  if (!m) throw new Error("rankhandler 返回格式异常");
  return { rows: JSON.parse(m[1]), allRecords: Number(m[2]) }; // string[]
}

// —— ③ 组装 + 剔除混合二级 ——
function buildRow(raw, typeByCode) {
  const f = raw.split(",");
  const code = f[0] || "";
  const type = typeByCode[code] || "";
  if (EXCLUDE_TYPES.has(type)) return null;
  return {
    code,
    name: f[1] || "",
    type,
    navDate: f[3] || null, // 净值日期
    nav: numOrNull(f[4]), // 单位净值
    accNav: numOrNull(f[5]), // 累计净值
    chgDay: numOrNull(f[6]), // 日涨%
    chg1w: numOrNull(f[7]),
    chg1m: numOrNull(f[8]),
    chg3m: numOrNull(f[9]),
    chg6m: numOrNull(f[10]),
    chg1y: numOrNull(f[11]),
    chg2y: numOrNull(f[12]),
    chg3y: numOrNull(f[13]),
    chgYtd: numOrNull(f[14]), // 今年来%
    chgSinceInception: numOrNull(f[15]),
    inceptionDate: f[16] || null, // 成立日
    purchaseFee: parsePct(f[19]), // 申购费率，如 0.80% → 0.8
    aumY: numOrNull(f[24]), // 基金规模（亿元），约 45% 基金有值
  };
}

// 解析 "0.80%" → 0.8；空/异常 → null
function parsePct(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(String(value).replace("%", ""));
  return Number.isFinite(n) ? n : null;
}

async function buildRows() {
  const [{ rows: raws, allRecords }, typeByCode] = await Promise.all([
    fetchRankRows(),
    getTypesByCode(),
  ]);
  const rows = [];
  for (const raw of raws) {
    const row = buildRow(raw, typeByCode);
    if (row) rows.push(row);
  }
  // 全量已按 jnzf 降序，此处再按今年来降序兜底（保证默认排序稳定）
  rows.sort((a, b) => (b.chgYtd ?? -Infinity) - (a.chgYtd ?? -Infinity));
  return { rows, allRecords };
}

async function getRankRows() {
  const now = Date.now();
  if (rankCache && rankCache.expiresAt > now) return rankCache;
  if (rankInFlight) return rankInFlight;
  rankInFlight = (async () => {
    try {
      const data = await buildRows();
      rankCache = { ...data, expiresAt: Date.now() + RANK_TTL_MS };
      return data;
    } finally {
      rankInFlight = null;
    }
  })();
  return rankInFlight;
}

export { getRankRows }; // 供 lib 模块复用缓存取数（避免重复拉全量）

export async function onRequestGet({ env }) {
  try {
    const { rows, allRecords } = await getRankRows();
    if (!rows.length) throw new Error("no rank data");
    return json(200, {
      updatedAt: new Date().toISOString(),
      total: rows.length,
      rawCount: allRecords, // rankhandler 原始 zq 全量（含混合二级）
      funds: rows,
    });
  } catch (error) {
    return json(502, {
      error: "Unable to load bond fund ranking",
      message: error.message,
    });
  }
}
