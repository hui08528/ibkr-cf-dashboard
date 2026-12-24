// 纳指雷达只读预览：/api/nasdaq_radar
// 默认按当前 K 线强制计算所有「当前成立」的信号，不写去重状态、不推送钉钉。
// 实际盘中推送由 server.js 的调度器调用 runNasdaqRadar。

import { runNasdaqRadar, RADAR_SYMBOLS } from "./lib/nasdaq-radar.js";

function json(statusCode, body) {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, max-age=0",
    },
  });
}

export async function onRequestGet({ env, request }) {
  try {
    const url = new URL(request.url);
    const symbol = url.searchParams.get("symbol");
    const symbols = symbol
      ? symbol.split(",").map((value) => value.trim()).filter(Boolean)
      : null;
    const valid = symbols?.every((value) =>
      RADAR_SYMBOLS.some((meta) => meta.code === value || meta.symbol === value)
    );
    if (symbols && !valid) {
      return json(400, { error: "仅支持 159941 / QQQ（或 159941.SZ / QQQ.US）" });
    }

    const result = await runNasdaqRadar(env, {
      dryRun: true,
      force: true,
      send: false,
      symbols,
    });
    return json(result.errors.length && !result.snapshots.length ? 502 : 200, {
      ...result,
      preview: true,
      pushed: false,
    });
  } catch (error) {
    return json(502, {
      error: "Unable to run Nasdaq radar",
      message: error.message,
    });
  }
}
