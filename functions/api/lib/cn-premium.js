// 场内 QDII · A 股溢价率。
// 生产环境优先从国内云函数读取腾讯/新浪数据，避免东京 VPS 直连国内行情源。
// 未配置 CN_PREMIUM_API_URL 时，才使用本地/开发环境的腾讯 + 新浪直连兜底。

const GBK = new TextDecoder("gbk");
const navCache = new Map();
// 溢价/换手率盘中都会变，缓存 5 分钟（与行情缓存对齐），净值日期等低频字段一起短缓存可接受
const NAV_CACHE_TTL_MS = 300 * 1000;
const runtimeEnv = globalThis.process?.env || {};

const REMOTE_PREMIUM_URL = String(runtimeEnv.CN_PREMIUM_API_URL || "").trim();
const REMOTE_PREMIUM_TOKEN = String(runtimeEnv.CN_PREMIUM_API_TOKEN || "").trim();

function numOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function emptyInfo() {
  return { premiumRate: null, iopv: null, nav: null, scale: null, turnoverRate: null, navDate: "" };
}

async function fetchRemoteInfo(code) {
  if (!REMOTE_PREMIUM_URL || !REMOTE_PREMIUM_TOKEN) {
    throw new Error("CN premium remote source is not configured");
  }

  const url = new URL(REMOTE_PREMIUM_URL);
  url.searchParams.set("codes", code);

  // 云函数偶发失败（HTTP 非 2xx / 缺该 code）时重试一次，减少「某标的溢价取不到→
  // 日报漏标的 / 告警跳过」的概率。成功时 5 分钟缓存兜底，重试成本可忽略。
  const tryOnce = async () => {
    const response = await fetch(url, {
      headers: {
        Accept: "application/json",
        "x-api-token": REMOTE_PREMIUM_TOKEN,
      },
    });
    if (!response.ok) throw new Error(`remote premium HTTP ${response.status}`);
    const body = await response.json();
    const row = body?.[code];
    if (!row || typeof row !== "object") throw new Error(`remote premium missing ${code}`);
    return row;
  };

  let row;
  try {
    row = await tryOnce();
  } catch (error) {
    await sleep(600);
    row = await tryOnce(); // 仍失败则向上抛，由 fetchQdiiPremium 的 catch 降级为 emptyInfo
  }

  return {
    premiumRate: numOrNull(row.premiumRate),
    iopv: numOrNull(row.iopv),
    nav: numOrNull(row.nav),
    scale: numOrNull(row.scale),
    turnoverRate: numOrNull(row.turnoverRate),
    navDate: row.navDate || "",
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let proxyDispatcherPromise;
function getProxyDispatcher() {
  if (!proxyDispatcherPromise) {
    proxyDispatcherPromise = (async () => {
      const proxyUrl = runtimeEnv.CN_HTTP_PROXY;
      if (!proxyUrl) return null;
      try {
        const { ProxyAgent } = await import("undici");
        return new ProxyAgent(proxyUrl);
      } catch {
        return null;
      }
    })();
  }
  return proxyDispatcherPromise;
}

async function fetchTencentInfo(code) {
  const market = /^[569]/.test(code) ? "sh" : "sz";
  const init = { headers: { "User-Agent": "Mozilla/5.0" } };
  const dispatcher = await getProxyDispatcher();
  if (dispatcher) init.dispatcher = dispatcher;

  const response = await fetch(`https://qt.gtimg.cn/q=${market}${code}`, init);
  if (!response.ok) throw new Error(`tencent HTTP ${response.status}`);

  const text = GBK.decode(new Uint8Array(await response.arrayBuffer()));
  const match = text.match(/"([^\"]*)"/);
  if (!match) throw new Error("tencent empty response");

  const fields = match[1].split("~");
  return {
    iopv: numOrNull(fields[78]),
    nav: numOrNull(fields[81]),
    premiumRate: numOrNull(fields[77]),
    scale: numOrNull(fields[44]),
    turnoverRate: numOrNull(fields[38]), // 换手率 %（成交量 ÷ 流通份额）
    navDate: "",
  };
}

async function fetchSinaInfo(code) {
  const init = {
    headers: {
      Referer: "https://finance.sina.com.cn/",
      "User-Agent": "Mozilla/5.0",
    },
  };
  const dispatcher = await getProxyDispatcher();
  if (dispatcher) init.dispatcher = dispatcher;

  const response = await fetch(`https://hq.sinajs.cn/list=f_${code}`, init);
  if (!response.ok) throw new Error(`sina HTTP ${response.status}`);

  const text = GBK.decode(new Uint8Array(await response.arrayBuffer()));
  const match = text.match(/"([^\"]*)"/);
  if (!match) throw new Error("sina empty response");

  const fields = match[1].split(",");
  return {
    iopv: null,
    nav: numOrNull(fields[1]),
    premiumRate: null,
    scale: null,
    navDate: fields[4] || "",
  };
}

async function fetchDirectInfo(code) {
  const [tencent, sina] = await Promise.all([
    fetchTencentInfo(code).catch(() => null),
    fetchSinaInfo(code).catch(() => null),
  ]);

  if (tencent) return { ...tencent, navDate: sina?.navDate || tencent.navDate };
  if (sina) return sina;
  return null;
}

export async function fetchQdiiPremium(code, price) {
  if (!price || price <= 0) return emptyInfo();

  let info = navCache.get(code);
  if (!info || info.expiresAt <= Date.now()) {
    // 云函数失败/欠费/超时 → 回退腾讯+新浪直连兜底，避免溢价/换手整块儿空。
    info = REMOTE_PREMIUM_URL
      ? (await fetchRemoteInfo(code).catch(() => null)) || (await fetchDirectInfo(code).catch(() => null))
      : await fetchDirectInfo(code);

    if (info) {
      navCache.set(code, { ...info, expiresAt: Date.now() + NAV_CACHE_TTL_MS });
    }
  }

  if (!info) return emptyInfo();

  let premiumRate = info.premiumRate;
  if (premiumRate === null) {
    const base = info.iopv || info.nav;
    premiumRate = base ? Math.round(((price - base) / base) * 10000) / 100 : null;
  }

  return {
    premiumRate,
    iopv: info.iopv,
    nav: info.nav,
    scale: info.scale ?? null,
    turnoverRate: info.turnoverRate ?? null,
    navDate: info.navDate || "",
  };
}
