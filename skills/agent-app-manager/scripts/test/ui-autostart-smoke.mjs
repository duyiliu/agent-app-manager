#!/usr/bin/env node
// 冒烟：受管启动前的 manager ui 自动拉起（真实 detached 进程 + 真实应用进程）。
// 覆盖：start-new 未运行时后台拉起且地址可访问、ui.log 落在数据目录；
// 已在运行时复用同一实例不重复拉起；stop 应用后 ui 保留；
// --no-ui / AAM_NO_UI=1 关闭自动拉起；--dry-run 不拉起；`ui --detach` 父进程退出后 ui 仍存活、
// 已运行返回退出码 3、--port 0 与 --host 组合被拒。
// 用法：node scripts/test/ui-autostart-smoke.mjs（无外部依赖，Node 20+；缺进程探针时跳过）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import assert from 'node:assert/strict';
import { hasProcessProbe, killTree, isWindows } from './platform.mjs';
import { runManager, runManagerAsync, waitLocksIdle } from './lib.mjs';

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-ui-autostart-')));
const proj = path.join(base, 'proj');
fs.mkdirSync(proj, { recursive: true });
const root = fs.realpathSync(proj);

if (!hasProcessProbe()) {
  console.log(`skip ui autostart smoke（未检测到进程探针 ${isWindows ? 'pwsh 7' : '/proc'}）`);
  fs.rmSync(base, { recursive: true, force: true });
  process.exit(0);
}

let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  s.on('error', reject);
});
const tcpOpen = (port, timeout = 800) => new Promise((resolve) => {
  const sock = net.connect({ host: '127.0.0.1', port });
  const done = (v) => { try { sock.destroy(); } catch { /* 已断开 */ } resolve(v); };
  sock.setTimeout(timeout);
  sock.once('connect', () => done(true));
  sock.once('timeout', () => done(false));
  sock.once('error', () => done(false));
});
const getJson = (port, p = '/api/meta') => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 3000 }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (d) => { body += d; });
    res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(body) }); } catch { resolve({ status: res.statusCode, json: null }); } });
  });
  req.on('timeout', () => { req.destroy(); resolve(null); });
  req.on('error', () => resolve(null));
});
// 清理：先按临时目录归属做进程树清理（killTree 在 Windows 上要求归属证据），
// 失败再直接 TerminateProcess —— 两者都只作用于本用例记录过的 pid。
const killPid = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { killTree(pid, base); } catch { /* 归属核验失败走直接终止 */ }
  try { process.kill(pid, 'SIGKILL'); return true; } catch { return false; }
};
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
};
const descFile = (home, d) => {
  const file = path.join(home, `desc-${d.alias}.json`);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ root, cwd: root, entry: 'default', mode: 'node', exe: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], ...d }), 'utf8');
  return file;
};

const uiPids = new Set();
const appPids = new Set();
const homes = [];
const newHome = (name) => {
  const h = path.join(base, name);
  fs.mkdirSync(path.join(h, 'logs'), { recursive: true });
  homes.push(h);
  return h;
};
const rememberUi = (data) => { if (Number.isInteger(data?.ui?.pid) && data.ui.pid > 0) uiPids.add(data.ui.pid); };
const cli = (home, args, opts = {}) => {
  waitLocksIdle(home);
  // 未显式指定的开关一律清掉：本机可能有真实的 AAM_NO_UI/AAM_UI_PORT，
  // 混进用例会改写端口或直接关闭自动拉起。
  const env = { ...(opts.env ?? {}) };
  const unsetEnv = ['AAM_NO_UI', 'AAM_UI_PORT'].filter((k) => !(k in env));
  return runManager(home, args, { timeout: 120000, ...opts, env, unsetEnv });
};

try {
  await check('--no-ui：不拉起 ui，也不产生 ui.log', async () => {
    const home = newHome('home-no-ui');
    const port = await freePort();
    const r = cli(home, ['start-new', '--desc', descFile(home, { alias: 'no-ui-app' }), '--no-ui'], { env: { AAM_UI_PORT: String(port) } });
    assert.equal(r.code, 0, r.text);
    if (r.json?.data?.pid) appPids.add(r.json.data.pid);
    assert.equal(r.json.data.ui.ensure, false);
    assert.equal(r.json.data.ui.reason, 'disabled-by-flag');
    assert.equal(r.json.data.ui.url, `http://127.0.0.1:${port}`);
    assert.equal(fs.existsSync(path.join(home, 'logs', 'ui.log')), false, '--no-ui 仍产生了 ui.log');
    assert.equal(await tcpOpen(port), false, `--no-ui 仍拉起了 ui（端口 ${port} 在监听）`);
    assert.equal(cli(home, ['stop', 'no-ui-app']).code, 0);
  });

  await check('AAM_NO_UI=1：环境变量关闭自动拉起', async () => {
    const home = newHome('home-env-ui');
    const port = await freePort();
    const r = cli(home, ['start-new', '--desc', descFile(home, { alias: 'env-off-app' })], { env: { AAM_UI_PORT: String(port), AAM_NO_UI: '1' } });
    assert.equal(r.code, 0, r.text);
    if (r.json?.data?.pid) appPids.add(r.json.data.pid);
    assert.equal(r.json.data.ui.ensure, false);
    assert.equal(r.json.data.ui.reason, 'disabled-by-env');
    assert.equal(fs.existsSync(path.join(home, 'logs', 'ui.log')), false);
    assert.equal(await tcpOpen(port), false);
    assert.equal(cli(home, ['stop', 'env-off-app']).code, 0);
  });

  const home = newHome('home-auto');
  const uiPort = await freePort();
  const uiEnv = { env: { AAM_UI_PORT: String(uiPort) } };

  await check('start-new 未运行 → 后台拉起 ui，地址可访问，日志在数据目录', async () => {
    const r = cli(home, ['start-new', '--desc', descFile(home, { alias: 'auto-app' })], uiEnv);
    assert.equal(r.code, 0, r.text);
    if (r.json?.data?.pid) appPids.add(r.json.data.pid);
    const ui = r.json.data.ui;
    assert.equal(ui.ensure, true);
    assert.equal(ui.started, true, `未拉起 ui：${JSON.stringify(ui)}`);
    assert.equal(ui.reason, 'started');
    assert.equal(ui.url, `http://127.0.0.1:${uiPort}`);
    assert.equal(ui.port, uiPort);
    assert.equal(ui.logPath, path.join(home, 'logs', 'ui.log'));
    assert(alive(ui.pid), `ui pid 不存活：${ui.pid}`);
    uiPids.add(ui.pid);
    // 父进程（manager CLI）已退出，ui 仍在监听 = 真正 detached
    const meta = await getJson(uiPort);
    assert.equal(meta?.status, 200, `ui 地址不可访问：${JSON.stringify(meta)}`);
    assert.equal(meta.json.ok, true);
    assert.equal(typeof meta.json.data.version, 'string');
    const log = fs.readFileSync(ui.logPath, 'utf8');
    assert.match(log, /detached 拉起 manager ui/);
    assert.match(log, /运行管理台/);
  });

  await check('第二次 start-new：复用已运行实例，不重复拉起', async () => {
    const stopped = cli(home, ['stop', 'auto-app'], uiEnv);
    assert.equal(stopped.code, 0, stopped.text);
    const before = uiPids.values().next().value;
    const r = cli(home, ['start-new', '--desc', descFile(home, { alias: 'auto-app' })], uiEnv);
    assert.equal(r.code, 0, r.text);
    if (r.json?.data?.pid) appPids.add(r.json.data.pid);
    const ui = r.json.data.ui;
    assert.equal(ui.ensure, true);
    assert.equal(ui.started, false, `重复拉起：${JSON.stringify(ui)}`);
    assert.equal(ui.reused, true);
    assert.equal(ui.reason, 'already-running');
    assert.equal(ui.pid, undefined, '复用时应报告本次未拉起（无 pid）');
    assert(alive(before), '复用路径把已有 ui 进程弄没了');
    assert.equal(await tcpOpen(uiPort), true);
    // 仍只有一个实例：/api/meta 正常且日志没有被第二条启动横幅污染
    const log = fs.readFileSync(path.join(home, 'logs', 'ui.log'), 'utf8');
    assert.equal((log.match(/运行管理台/g) ?? []).length, 1, '日志里出现了多个 ui 启动横幅');
  });

  await check('stop 应用后 ui 保留（ui 与应用生命周期独立）', async () => {
    assert.equal(cli(home, ['stop', 'auto-app'], uiEnv).code, 0);
    assert.equal(await tcpOpen(uiPort), true, 'stop 把 ui 一起停了');
    const meta = await getJson(uiPort);
    assert.equal(meta?.status, 200);
    // 只读命令不改变 ui 状态
    assert.equal(cli(home, ['list']).code, 0);
    assert.equal(cli(home, ['status', 'auto-app']).code, 0);
    assert.equal(await tcpOpen(uiPort), true);
  });

  await check('并发 start-new：后到者容忍端口已被占用，复用同一实例且不报错', async () => {
    const h = newHome('home-race');
    const port = await freePort();
    const opts = { timeout: 120000, env: { AAM_UI_PORT: String(port) }, unsetEnv: ['AAM_NO_UI'] };
    // 同一 root、不同 entry → 两个 appId：并发走各自的 per-app 锁，同时争抢同一个 ui 端口
    const [a, b] = await Promise.all([
      runManagerAsync(h, ['start-new', '--desc', descFile(h, { alias: 'race-a', entry: 'a' })], opts),
      runManagerAsync(h, ['start-new', '--desc', descFile(h, { alias: 'race-b', entry: 'b' })], opts),
    ]);
    for (const r of [a, b]) {
      assert.equal(r.code, 0, r.text);
      if (r.json?.data?.pid) appPids.add(r.json.data.pid);
      if (r.json?.data?.ui?.pid) uiPids.add(r.json.data.ui.pid);
      assert.equal(r.json.data.uiWarning, undefined, `并发拉起失败被当成启动失败：${r.json.data.uiWarning}`);
    }
    const meta = await getJson(port);
    assert.equal(meta?.status, 200, `并发后 ui 不可访问：${JSON.stringify(meta)}`);
    assert.equal(await tcpOpen(port), true);
    // 只有先到者能绑定端口：日志里只应有一条启动横幅（后到者的子进程以 PORT_IN_USE 退出）
    await sleep(800);
    const log = fs.readFileSync(path.join(h, 'logs', 'ui.log'), 'utf8');
    assert.equal((log.match(/运行管理台/g) ?? []).length, 1, '并发时拉起了多个 ui 实例');
    assert.equal(cli(h, ['stop', 'race-a']).code, 0);
    assert.equal(cli(h, ['stop', 'race-b']).code, 0);
  });

  await check('start --dry-run 不拉起 ui', async () => {
    const home2 = newHome('home-dry');
    const port = await freePort();
    const r = cli(home2, ['start', 'whatever', '--dry-run'], { env: { AAM_UI_PORT: String(port) } });
    assert.equal(r.code, 2, r.text); // 未登记 → NOT_FOUND，且未拉起
    assert.equal(fs.existsSync(path.join(home2, 'logs', 'ui.log')), false);
    assert.equal(await tcpOpen(port), false);
  });

  await check('ui --detach：已在运行 → 退出码 3 并给出地址', async () => {
    const r = cli(home, ['ui', '--detach', '--port', String(uiPort)], uiEnv);
    assert.equal(r.code, 3, r.text);
    assert.equal(r.json.error.code, 'PORT_IN_USE');
    assert.match(r.json.error.message, new RegExp(`127\\.0\\.0\\.1:${uiPort}`));
  });

  await check('ui --detach：未运行 → 后台拉起后立即返回，父进程退出后仍存活', async () => {
    // 先停掉自动拉起的实例，验证 --detach 自身能拉起（并写入同一 ui.log）
    for (const pid of uiPids) killPid(pid);
    for (let i = 0; i < 50 && await tcpOpen(uiPort); i++) await sleep(100);
    assert.equal(await tcpOpen(uiPort), false, '旧 ui 未退出，无法验证 --detach 拉起');
    uiPids.clear();
    const port = await freePort();
    const r = cli(home, ['ui', '--detach', '--port', String(port)]);
    assert.equal(r.code, 0, r.text);
    assert.equal(r.json.data.detached, true);
    assert.equal(r.json.data.started, true, JSON.stringify(r.json.data));
    assert.equal(r.json.data.url, `http://127.0.0.1:${port}`);
    assert(alive(r.json.data.pid), 'detached 子进程不存活');
    uiPids.add(r.json.data.pid);
    assert.equal(r.json.data.logPath, path.join(home, 'logs', 'ui.log'));
    // 返回后（父进程已退出）地址可访问：确实脱离父进程
    const meta = await getJson(port);
    assert.equal(meta?.status, 200, `detached ui 不可访问：${JSON.stringify(meta)}`);
    assert.equal(await tcpOpen(port), true);
  });

  await check('ui --detach：参数边界（--port 0 与 --host 组合被拒）', async () => {
    const zero = cli(home, ['ui', '--detach', '--port', '0']);
    assert.equal(zero.code, 1, zero.text);
    assert.equal(zero.json.error.code, 'USAGE');
    assert.match(zero.json.error.message, /固定端口/);
    const host = cli(home, ['ui', '--detach', '--host', '0.0.0.0']);
    assert.equal(host.code, 1, host.text);
    assert.equal(host.json.error.code, 'USAGE');
    assert.match(host.json.error.message, /前台模式/);
  });
} finally {
  for (const pid of appPids) killPid(pid);
  for (const pid of uiPids) killPid(pid);
  await sleep(300);
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 清理失败不判负 */ }
}
if (failed) { console.error(`\n${failed} 项失败`); process.exit(1); }
console.log('\nui autostart smoke ok');
