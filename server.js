import express from "express";
import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onRequestGet as portfolioHandler } from "./functions/api/portfolio.js";
import { onRequestGet as earningsHandler } from "./functions/api/earnings.js";
import { onRequestGet as marketHandler } from "./functions/api/market.js";
import { onRequestGet as fundamentalsHandler } from "./functions/api/fundamentals.js";
import { onRequestGet as benchmarkHandler } from "./functions/api/benchmark.js";
import { onRequestGet as fearGreedHandler } from "./functions/api/fear-greed.js";
import { onRequestGet as rebalanceHandler } from "./functions/api/rebalance.js";
import { onRequestGet as cbHandler } from "./functions/api/cb.js";
import { onRequestGet as bondFundHandler } from "./functions/api/bondfund.js";
import { onRequestGet as bondFundRankHandler } from "./functions/api/bondfund_rank.js";
import { onRequestGet as nasdaqRadarHandler } from "./functions/api/nasdaq_radar.js";
import { loadStrategy, saveStrategy } from "./functions/api/lib/strategy-store.js";
import { ensureStarted, addSubscriber, snapshotEvent } from "./functions/api/lib/quote-stream.js";
import { runAlertCycle } from "./functions/api/lib/alert-engine.js";
import { maybeDailyReports, forceReport } from "./functions/api/lib/daily-report.js";
import { startNasdaqRadarScheduler } from "./functions/api/lib/nasdaq-radar.js";
import {
  listAlerts,
  createAlert,
  updateAlert,
  deleteAlert,
  testAlertEndpoint,
} from "./functions/api/alerts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";

app.disable("x-powered-by");
// nginx 反代后 req.protocol/host 正确（earnings.js 拼绝对 URL 用）
app.set("trust proxy", true);

// —— Cloudflare Pages Function -> Express 适配层 ——
// functions/api/*.js 均导出 `onRequestGet({ env, request })` 并返回 `new Response(...)`，
// 这里把 Express 的 req 翻译成 CF 上下文，再把 Response 写回 res，API 逻辑只有一份。
function toExpress(handler) {
  return async (req, res) => {
    try {
      // earnings.js 内部 new URL(request.url) 读 searchParams，必须是绝对 URL
      const request = { url: `${req.protocol}://${req.get("host")}${req.originalUrl}` };
      const cfRes = await handler({ env: process.env, request });
      res.status(cfRes.status);
      for (const [key, value] of cfRes.headers.entries()) res.setHeader(key, value);
      const body = await cfRes.text();
      if (body) res.send(body); // Content-Type 已由 setHeader 设置，res.send 不会覆盖
      else res.end();
    } catch (error) {
      res.status(500).json({ error: "Internal Server Error", message: error.message });
    }
  };
}

// —— 路由（顺序：health -> API -> static -> 404） ——
app.get("/healthz", (_req, res) => res.json({ ok: true, uptime: process.uptime() }));
app.get("/api/portfolio", toExpress(portfolioHandler));
app.get("/api/earnings", toExpress(earningsHandler));
app.get("/api/market", toExpress(marketHandler));
app.get("/api/fundamentals", toExpress(fundamentalsHandler));
app.get("/api/benchmark", toExpress(benchmarkHandler));
app.get("/api/fear-greed", toExpress(fearGreedHandler));
app.get("/api/rebalance", toExpress(rebalanceHandler));
app.get("/api/cb", toExpress(cbHandler));
app.get("/api/bondfund", toExpress(bondFundHandler));
app.get("/api/bondfund_rank", toExpress(bondFundRankHandler));
app.get("/api/nasdaq_radar", toExpress(nasdaqRadarHandler));

// 实时行情 SSE：长桥 WS → 浏览器 EventSource
app.get("/api/stream", async (req, res) => {
  res.set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // 防 nginx 缓冲事件
  });
  res.flushHeaders?.();

  const send = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);

  try {
    await ensureStarted(process.env);
  } catch (error) {
    send({ type: "error", message: error.message });
  }

  send(snapshotEvent());
  const unsubscribe = addSubscriber(send);

  const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 25000);
  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
});
app.get("/api/strategy", (_req, res) => res.json(loadStrategy(process.env)));
app.put("/api/strategy", express.json({ limit: "32kb" }), (req, res) => {
  try {
    res.json(saveStrategy(req.body, process.env));
  } catch (error) {
    res.status(400).json({ error: "Invalid strategy", message: error.message });
  }
});

// —— 告警规则（CRUD + 测试推送；body 走 express.json，与 /api/strategy 同款） ——
app.get("/api/alerts", (req, res) => listAlerts(req, res, process.env));
app.post("/api/alerts", express.json({ limit: "32kb" }), (req, res) => createAlert(req, res, process.env));
app.put("/api/alerts/:id", express.json({ limit: "32kb" }), (req, res) => updateAlert(req, res, process.env));
app.delete("/api/alerts/:id", (req, res) => deleteAlert(req, res, process.env));
app.post("/api/alerts/:id/test", (req, res) => testAlertEndpoint(req, res, process.env));

// 日报手动触发（验证用）：POST /api/reports/run?kind=us|cn|cn-0935|cn-1030|cn-1130|cn-1305|cn-1400|cn-1430|futures-night-2100|...，忽略窗口与去重立即推送
app.post("/api/reports/run", async (req, res) => {
  const raw = String(req.query.kind || "cn");
  const kinds = [
    "us", "cn", "bondfund", "bondfund-5d", "bondfund-1m", "bondfund-3m", "bondfund-stable",
    "cn-0935", "cn-1030", "cn-1130", "cn-1305", "cn-1400", "cn-1430",
    "futures-night-2100", "futures-night-2235", "futures-night-0030", "futures-night-0400",
  ];
  const kind = kinds.includes(raw) ? raw : "cn";
  try {
    const outcome = await forceReport(kind, process.env);
    res.status(outcome.sent?.ok ? 200 : 502).json(outcome);
  } catch (error) {
    res.status(500).json({ error: "Report failed", message: error.message });
  }
});

// —— 静态资源：默认 public, max-age=0 + ETag，不设长缓存（前端文件无版本 hash） ——
app.use(
  express.static(path.join(__dirname, "public"), {
    index: "index.html",
    dotfiles: "ignore",
  })
);

// API 兜底返回 JSON 404（而不是静态 HTML）
app.use("/api", (_req, res) => res.status(404).json({ error: "Not Found" }));
app.use((_req, res) => res.status(404).type("text/plain").send("Not Found"));

app.listen(PORT, HOST, () => {
  console.log(`[server] listening on http://${HOST}:${PORT} env=${process.env.NODE_ENV || "development"}`);
});

// —— 告警后台调度：进程内轮询，失败不崩，随服务常驻 ——
function startAlertScheduler(env) {
  if (String(env.ALERT_ENABLED || "true").toLowerCase() === "false") {
    console.log("[alerts] ALERT_ENABLED=false，告警调度未启动");
    return;
  }
  const rawInterval = Number(env.ALERT_INTERVAL_SECONDS);
  const intervalSeconds = Math.min(3600, Math.max(15, Number.isFinite(rawInterval) ? rawInterval : 45));

  // 主动拉起长桥 WS 实时价（即使无 SSE 客户端），让告警评估始终有最新价格。
  // 未配置长桥时 ensureStarted 抛错，静默降级到 REST 一次性查询兜底。
  ensureStarted(env).catch(() => {});

  const tick = async () => {
    try {
      const stats = await runAlertCycle(env);
      // 有触发行为就留痕（含被冷却抑制 / 推送失败），方便排查告警是否在跑
      if (stats.triggered) {
        console.log(
          `[alerts] 本轮评估 ${stats.evaluated} 条，触发 ${stats.triggered}，推送 ${stats.notified}`
        );
      }
    } catch (error) {
      console.error(`[alerts] 告警周期异常: ${error.message}`);
    }
  };

  tick(); // 启动先跑一轮，尽早暴露配置问题
  setInterval(tick, intervalSeconds * 1000);
  console.log(`[alerts] 告警调度已启动，间隔 ${intervalSeconds}s`);
}

// —— 收盘日报调度：每分钟检查窗口，按"数据是否已进入新交易日"去重，状态落盘 ——
function startReportScheduler(env) {
  if (String(env.REPORT_ENABLED ?? "true").toLowerCase() === "false") {
    console.log("[reports] REPORT_ENABLED=false，收盘日报调度未启动");
    return;
  }
  const tick = async () => {
    try {
      const result = await maybeDailyReports(env);
      if (result.us?.sent) console.log(`[reports] 美股收盘日报已推送 ${result.us.tradeDate}`);
      if (result.cn?.sent) console.log(`[reports] QDII 收盘日报已推送 ${result.cn.tradeDate}`);
      if (result.bondFund?.champion1m?.sent) console.log(`[reports] 场外纯债近1月冠军已推送 ${result.bondFund.champion1m.navDate}`);
      if (result.bondFund?.champion5d?.sent) console.log(`[reports] 场外纯债近5日冠军已推送 ${result.bondFund.champion5d.navDate}`);
      if (result.bondFund?.champion3m?.sent) console.log(`[reports] 场外纯债近3月冠军已推送 ${result.bondFund.champion3m.navDate}`);
      if (result.bondFund?.stableTop?.sent) console.log(`[reports] 场外纯债稳健榜TOP5已推送 ${result.bondFund.stableTop.navDate}`);
      for (const slot of ["0935", "1030", "1130", "1305", "1400", "1430"]) {
        const item = result[`cnIntraday${slot}`];
        if (item?.sent) console.log(`[reports] QDII 盘中日报 ${item.label || `${slot.slice(0, 2)}:${slot.slice(2)}`} 已推送 ${item.tradeDate}`);
      }
      for (const slot of ["2100", "2235", "0030", "0400"]) {
        const item = result.futuresNightResults?.[slot];
        if (item?.sent) console.log(`[reports] 美股期指夜盘 ${item.label || slot} 已推送 ${item.dayKey}`);
      }
    } catch (error) {
      console.error(`[reports] 日报周期异常: ${error.message}`);
    }
  };
  setTimeout(tick, 20_000); // 启动后 20s 先跑一次（重启落在窗口内也能补发）
  setInterval(tick, 60_000);
  console.log("[reports] 收盘日报调度已启动（60s 检查一次）");
}

startAlertScheduler(process.env);
startReportScheduler(process.env);
startNasdaqRadarScheduler(process.env);
