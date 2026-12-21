// 共享报告去重状态：/data/report-state.json 的读写。
// 美股报、QDII 报、场外纯债报共用同一个文件。所有模块的保存都靠"写时磁盘合并"：
// 以磁盘当前内容为底，用传入的 state 覆盖同名键，其余键原样保留。
// 否则各模块只写自己那组键会把别模块的键冲掉（读-改-写之间有 await 发钉钉，
// 同一次 Promise.all 里并发保存互相覆盖），导致去重失效、当天重复推送。

import fs from "node:fs";
import path from "node:path";

function envValue(key, env) {
  const value = env[key];
  return value === undefined ? "" : String(value).trim();
}

export function stateFile(env) {
  return envValue("REPORT_STATE_FILE", env) || "/data/report-state.json";
}

// 返回磁盘上完整历史状态（含其他模块的键）。
export function loadState(env) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(env), "utf8")) || {};
  } catch {
    return {};
  }
}

// 写时合并：先读盘当前内容，再覆盖传入的键。saveState 内全部同步无 await，
// 单次调用原子完成；即便两次保存之间插入过别的模块的保存，merge 也能保住对方新写的键。
export function saveState(state, env) {
  try {
    const file = stateFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let existing = {};
    try {
      existing = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      existing = {};
    }
    const tmp = `${file}.tmp-${process.pid}`;
    const next = { ...existing, ...state, updatedAt: new Date().toISOString() };
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    console.warn(`[report-state] 状态落盘失败: ${error.message}`);
  }
}