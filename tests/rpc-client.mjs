/**
 * rpc-client.mjs — 直接跟 MCP 服务器说 JSON-RPC（不经 dsh）。
 *
 * 为什么要它：MCP 侧改了代码，**dsh 里的工具不会热重载**（要重启 dsh web），
 * 但代码本身的正确性必须当场验——所以这里按 dsh 一模一样的方式喂 JSON-RPC
 * （stdio 行分隔），跑完就杀进程。这不是"另起一套"，是同一个进程的另一个入口。
 */
import { spawn } from 'node:child_process';

export function startMcp(entry, { env = {}, cwd = null } = {}) {
  const child = spawn(process.execPath, [entry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: cwd || undefined,
    env: { ...process.env, ...env },
  });
  let buf = '';
  let id = 0;
  const waiting = new Map();
  const stderr = [];

  child.stdout.on('data', (d) => {
    buf += String(d);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && waiting.has(msg.id)) {
        const { resolve } = waiting.get(msg.id);
        waiting.delete(msg.id);
        resolve(msg);
      }
    }
  });
  child.stderr.on('data', (d) => stderr.push(String(d)));

  function call(method, params, timeoutMs = 180000) {
    const myId = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(myId);
        reject(new Error(`${method} 超时 ${timeoutMs}ms`));
      }, timeoutMs);
      waiting.set(myId, {
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: myId, method, params }) + '\n');
    });
  }

  async function init() {
    const r = await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return r;
  }

  async function tool(name, args = {}, timeoutMs = 180000) {
    const r = await call('tools/call', { name, arguments: args }, timeoutMs);
    const result = r.result || {};
    const text = (result.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    const images = (result.content || []).filter((b) => b.type === 'image');
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { isError: !!result.isError, text, json, images };
  }

  function stop() {
    try {
      child.stdin.end();
    } catch {}
    setTimeout(() => {
      try {
        child.kill();
      } catch {}
    }, 1200);
  }

  return { child, call, init, tool, stop, stderr };
}

export function ok(cond, label, extra = '') {
  const line = `${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ' :: ' + extra : ''}`;
  console.log(line);
  if (!cond) process.exitCode = 1;
  return !!cond;
}
