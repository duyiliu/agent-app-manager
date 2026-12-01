// manager ui 的自动拉起：受管启动前的兜底（幂等）与 `manager ui --detach` 的后台拉起。
// 契约见 SKILL.md 第 5 节、references/manager.md 第 7 节：
// - 幂等：先探测固定端口上是否是本实例（/api/meta 版本化 JSON，旧版实例回退首页特征），
//   已在运行就直接复用地址，不重复拉起；
// - 无锁无守护：并发 start 各自 spawn，后到者容忍端口已被占用（先到者胜出）并复用同一实例；
// - detached：子进程真正脱离父进程（父进程退出后 UI 继续活着），输出追加到 <home>/logs/ui.log；
// - 失败只返回诊断信息，由调用方决定警告还是报错：受管启动只警告、绝不阻断应用启动。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// manager.mjs 入口（本文件位于 scripts/lib/）：detached 子进程与原进程走同一入口。
export const MANAGER_MJS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'manager.mjs');

// 默认端口契约不变：只绑本机回环 127.0.0.1:8199（自动拉起不开到局域网）。
export const UI_DEFAULT_PORT = 8199;
export const UI_DEFAULT_HOST = '127.0.0.1';
// 拉起后确认就绪的上限：正常 100-300ms 即可监听，10s 只兜慢机与冷启动。
export const UI_READY_TIMEOUT_MS = 10000;
// detached 日志上限：超过就轮转一代（ui.log → ui.log.1），避免无界增长。
export const UI_LOG_MAX_BYTES = 2 * 1024 * 1024;
const PROBE_INTERVAL_MS = 100;
const LOG_TAIL_CHARS = 400;
const ENV_OFF_VALUES = new Set(['0', 'false', 'no', 'off']);

export function uiUrl(port = UI_DEFAULT_PORT, host = UI_DEFAULT_HOST) {
  return `http://${host === '0.0.0.0' || host === '::' ? UI_DEFAULT_HOST : host}:${port}`;
}

// AAM_UI_PORT：覆盖自动拉起的端口（默认 8199）。非法值回落默认端口，
// 端口契约本身不变——仍然只绑回环。
export function uiPortFromEnv(env = process.env) {
  const raw = env?.AAM_UI_PORT;
  if (raw == null || raw === '') return UI_DEFAULT_PORT;
  const n = Number.parseInt(String(raw), 10);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : UI_DEFAULT_PORT;
}

// 关闭开关的值判定：只要存在且不是明确的关闭值（0/false/no/off）就算打开。
export function envFlagOn(raw) {
  if (raw == null) return false;
  return !ENV_OFF_VALUES.has(String(raw).trim().toLowerCase());
}

// 受管启动是否做 ensure-ui：--no-ui 与 AAM_NO_UI 任一存在即不拉起（显式开关优先），
// --dry-run 一律不拉起。返回 reason 便于 dry-run 计划与测试断言。
export function uiEnsureDecision({ noUi = false, dryRun = false, env = process.env } = {}) {
  if (noUi) return { ensure: false, reason: 'disabled-by-flag' };
  if (envFlagOn(env?.AAM_NO_UI)) return { ensure: false, reason: 'disabled-by-env' };
  if (dryRun) return { ensure: false, reason: 'dry-run' };
  return { ensure: true, reason: null };
}

// 固定端口的占用探测：区分"已有 ui 实例"与"被其他程序占用"。
// 优先 /api/meta（几十字节的版本化 JSON，#82-B4）；旧版实例无此端点时
// 回退首页特征探测。连接失败一律按"非本实例"处理。
// 令牌模式（--token）下 /api/meta 与 / 都回 401，但响应带 WWW-Authenticate: Bearer
// 且体为本实例的登录引导页/UNAUTHORIZED 信封——401+Bearer 质询即可认定是本实例
// 在运行（其他服务不会刻意模仿该质询头与本实例的回环绑定契约）。
export function probeManagerUi(port, host = UI_DEFAULT_HOST) {
  const get = (p) => new Promise((resolve) => {
    const req = http.get({ host, port, path: p, timeout: 800 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
  return (async () => {
    const meta = await get('/api/meta');
    if (meta && meta.status === 200) {
      try {
        const j = JSON.parse(meta.body);
        return j?.ok === true && typeof j?.data?.version === 'string';
      } catch { return false; }
    }
    if (meta == null) return false;
    const page = await get('/');
    // 401 + Bearer 质询：本实例在令牌模式下运行。/ 与 /api/ 的 401 响应由
    // manager-ui/server.mjs 的 rejectUnauthorized 统一带出 WWW-Authenticate: Bearer。
    const bearer = (r) => Boolean(r && r.status === 401 && /^\s*Bearer\b/i.test(String(r.headers?.['www-authenticate'] ?? '')));
    if (bearer(meta) || bearer(page)) return true;
    return Boolean(page && page.status === 200 && page.body.includes('id="roBanner"'));
  })();
}

export function uiLogPath(home) {
  return path.join(home, 'logs', 'ui.log');
}

// 轮转只保留一代：detached 日志只用于诊断"为什么没起来"，不需要长期历史。
function rotateUiLog(logPath) {
  try {
    if (fs.statSync(logPath).size > UI_LOG_MAX_BYTES) fs.renameSync(logPath, `${logPath}.1`);
  } catch { /* 不存在或不可写：直接追加即可 */ }
}

function tailOf(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const text = raw.slice(-LOG_TAIL_CHARS).replace(/\s+/g, ' ').trim();
    return text || null;
  } catch { return null; }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === 'EPERM'; }
}

// detached 拉起：父进程只负责 spawn + unref，子进程独立存活到被显式停止。
// stdout/stderr 都落到 <home>/logs/ui.log（不进项目仓库），失败时报告里能指出来。
export function spawnUiDetached({ home, port = UI_DEFAULT_PORT, host = UI_DEFAULT_HOST, open = false, env = process.env } = {}) {
  const logPath = uiLogPath(home);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  rotateUiLog(logPath);
  const args = [MANAGER_MJS, '--home', home, 'ui', '--port', String(port)];
  if (host && host !== UI_DEFAULT_HOST) args.push('--host', host);
  if (open) args.push('--open');
  const fd = fs.openSync(logPath, 'a');
  let child;
  try {
    fs.writeSync(fd, `\n===== ${new Date().toISOString()} detached 拉起 manager ui：port=${port} host=${host} =====\n`);
    child = spawn(process.execPath, args, {
      detached: true,
      windowsHide: true,
      // 不继承调用方的 cwd（通常是被启动项目的目录）：后台常驻进程持有目录句柄会
      // 阻止 worktree 删除/目录清理；数据目录由本进程保证存在。
      cwd: home,
      stdio: ['ignore', fd, fd],
      env,
    });
    child.unref();
  } finally {
    fs.closeSync(fd); // 子进程已持有自己的副本
  }
  return { pid: child.pid ?? null, logPath, args };
}

// 就绪轮询：先探测后检查存活。探测在前保证竞态语义——子进程因 EADDRINUSE 退出时，
// 端口上先到者的实例仍能被探测到并按 already-running 复用；只有探测落空且子进程
// 已退出（不可能再自行绑定端口）才提前放弃，不再空等满 waitMs（端口被无关程序占用
// 时原本要在 per-app 锁内空转约 10s）。
async function waitUiUp(port, waitMs, probe, childPid) {
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    if (await probe(port)) return true;
    if (!pidAlive(childPid)) return false;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS));
  }
}

// 幂等 ensure：已运行 → 复用；未运行 → detached 拉起后等待就绪。
// 不抛错（spawn/探测异常也折成 reason 返回），调用方据此决定警告或报错。
export async function ensureUi({
  home, port = uiPortFromEnv(), host = UI_DEFAULT_HOST, open = false,
  waitMs = UI_READY_TIMEOUT_MS, probe = probeManagerUi, spawnFn = spawnUiDetached,
} = {}) {
  const url = uiUrl(port, host);
  const base = { port, host, url, waitMs, spawned: false, started: false, running: false, pid: null, logPath: null };
  try {
    if (await probe(port)) return { ...base, running: true, reason: 'already-running' };
  } catch (e) {
    return { ...base, reason: 'probe-failed', error: e?.message ?? String(e) };
  }
  let spawned;
  try {
    spawned = spawnFn({ home, port, host, open });
  } catch (e) {
    return { ...base, reason: 'spawn-failed', error: e?.message ?? String(e), logPath: uiLogPath(home) };
  }
  const withSpawn = { ...base, spawned: true, pid: spawned?.pid ?? null, logPath: spawned?.logPath ?? null };
  const up = await waitUiUp(port, waitMs, probe, withSpawn.pid);
  if (up) {
    // 竞态：并发的另一个 start 先绑定端口时，本次子进程会因 EADDRINUSE 退出，
    // 此时复用先到者的实例，而不是报错（要求：后到者容忍端口已被占用）。
    const alive = pidAlive(withSpawn.pid);
    return { ...withSpawn, running: true, started: alive, pid: alive ? withSpawn.pid : null, reason: alive ? 'started' : 'already-running' };
  }
  const alive = pidAlive(withSpawn.pid);
  if (alive) {
    return { ...withSpawn, started: true, reason: 'not-ready', error: `已拉起但 ${waitMs}ms 内未确认监听`, logTail: tailOf(withSpawn.logPath) };
  }
  return { ...withSpawn, reason: 'start-failed', error: `detached 子进程已退出（未监听 ${port}）`, logTail: tailOf(withSpawn.logPath) };
}

// 受管启动用的一条警告；就绪/复用返回 null（调用方只把非 null 写进结果）。
export function uiEnsureWarning(result) {
  if (result?.running) return null;
  const log = result?.logPath ? `；日志：${result.logPath}` : '';
  const tail = result?.logTail ? `；末尾：${result.logTail}` : '';
  if (result?.reason === 'not-ready') {
    return `manager ui 已后台拉起（pid=${result.pid ?? '-'}）但 ${result.waitMs ?? UI_READY_TIMEOUT_MS}ms 内未确认就绪，稍后可访问 ${result.url}${log}${tail}`;
  }
  return `manager ui 自动拉起失败（${result?.reason ?? 'unknown'}）：${result?.error ?? '原因不明'}${log}${tail}（不影响应用启动）`;
}
