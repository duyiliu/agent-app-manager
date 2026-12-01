#!/usr/bin/env node
// 单元测试：manager ui 自动拉起的开关判定、端口契约、幂等 ensure 与失败诊断。
// 用注入的 probe/spawn 与临时 home，不需要真实监听端口或真实进程（真实拉起见 ui-autostart-smoke）。
// 用法：node scripts/test/unit-ensure-ui.mjs
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  UI_DEFAULT_PORT, UI_READY_TIMEOUT_MS, ensureUi, envFlagOn, probeManagerUi,
  uiEnsureDecision, uiEnsureWarning, uiLogPath, uiPortFromEnv, uiUrl,
} from '../lib/ensure-ui.mjs';
import { runManager } from './lib.mjs';

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-unit-ensure-ui-')));
const home = path.join(base, 'home');
const proj = path.join(base, 'proj');
fs.mkdirSync(path.join(home, 'runtime'), { recursive: true });
fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
fs.mkdirSync(path.join(home, 'locks'), { recursive: true });
fs.mkdirSync(proj, { recursive: true });
const root = fs.realpathSync(proj);

let failed = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
};
const deadPid = () => {
  const r = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8', windowsHide: true });
  return r.pid;
};
const okProbe = async () => true;
const noProbe = async () => false;
const countProbe = (results) => {
  let i = 0;
  const calls = { n: 0 };
  const probe = async () => { calls.n++; return results[Math.min(i++, results.length - 1)]; };
  return { probe, calls };
};

try {
  await check('uiEnsureDecision：默认拉起，--no-ui / AAM_NO_UI / --dry-run 各自关闭', () => {
    assert.deepEqual(uiEnsureDecision({ env: {} }), { ensure: true, reason: null });
    assert.deepEqual(uiEnsureDecision({ noUi: true, env: {} }), { ensure: false, reason: 'disabled-by-flag' });
    assert.deepEqual(uiEnsureDecision({ env: { AAM_NO_UI: '1' } }), { ensure: false, reason: 'disabled-by-env' });
    assert.deepEqual(uiEnsureDecision({ dryRun: true, env: {} }), { ensure: false, reason: 'dry-run' });
    // 显式开关优先于 dry-run：dry-run 计划里也要能看出用户自己关掉了
    assert.equal(uiEnsureDecision({ noUi: true, dryRun: true, env: {} }).reason, 'disabled-by-flag');
    assert.equal(uiEnsureDecision({ dryRun: true, env: { AAM_NO_UI: '1' } }).reason, 'disabled-by-env');
  });
  await check('envFlagOn：存在即打开，0/false/no/off 视为关闭', () => {
    assert.equal(envFlagOn(undefined), false);
    assert.equal(envFlagOn(null), false);
    assert.equal(envFlagOn('1'), true);
    assert.equal(envFlagOn('yes'), true);
    assert.equal(envFlagOn(''), true); // 已设置（空值）仍算存在
    for (const off of ['0', 'false', 'FALSE', 'no', 'off', ' off ']) assert.equal(envFlagOn(off), false, off);
  });
  await check('端口契约：默认 127.0.0.1:8199，AAM_UI_PORT 覆盖且非法值回落', () => {
    assert.equal(UI_DEFAULT_PORT, 8199);
    assert.equal(uiUrl(), 'http://127.0.0.1:8199');
    assert.equal(uiPortFromEnv({}), 8199);
    assert.equal(uiPortFromEnv({ AAM_UI_PORT: '9000' }), 9000);
    assert.equal(uiPortFromEnv({ AAM_UI_PORT: '0' }), 8199);
    assert.equal(uiPortFromEnv({ AAM_UI_PORT: '70000' }), 8199);
    assert.equal(uiPortFromEnv({ AAM_UI_PORT: 'abc' }), 8199);
    assert.equal(uiPortFromEnv({ AAM_UI_PORT: '' }), 8199);
    // 只绑本机回环：0.0.0.0/:: 在展示地址上也折回 127.0.0.1
    assert.equal(uiUrl(8199, '0.0.0.0'), 'http://127.0.0.1:8199');
    assert.equal(uiUrl(8199, '::'), 'http://127.0.0.1:8199');
  });
  await check('probeManagerUi：无监听时返回 false（不抛错）', async () => {
    assert.equal(await probeManagerUi(1), false); // 1 号端口不会是本机 ui
  });
  // 401 探测矩阵：起一个本地应答器模拟各分支，验证 token 模式的实例认定
  const withServer = async (handler, fn) => {
    const srv = http.createServer(handler);
    await new Promise((res) => srv.listen(0, '127.0.0.1', res));
    try { await fn(srv.address().port); }
    finally { await new Promise((res) => srv.close(res)); }
  };
  await check('probeManagerUi：401 + WWW-Authenticate: Bearer → 认定本实例（token 模式）', async () => {
    // /api/meta 与 / 都回 401 且带 Bearer 质询：server.mjs 的 rejectUnauthorized 实际行为
    await withServer((req, res) => {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: '未授权' } }));
    }, async (port) => {
      assert.equal(await probeManagerUi(port), true, '401+Bearer 应被认定为本实例在运行');
    });
  });
  await check('probeManagerUi：401 但无 Bearer 质询 → 非本实例（其他鉴权服务/代理）', async () => {
    await withServer((req, res) => { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' }); res.end('nope'); }, async (port) => {
      assert.equal(await probeManagerUi(port), false);
    });
    await withServer((req, res) => { res.writeHead(401); res.end('nope'); }, async (port) => {
      assert.equal(await probeManagerUi(port), false);
    });
  });
  await check('probeManagerUi：200 但非本实例内容 → false', async () => {
    await withServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html><body>other app</body></html>'); }, async (port) => {
      assert.equal(await probeManagerUi(port), false);
    });
  });
  await check('ensureUi：已在运行 → 复用且不重复拉起', async () => {
    let spawned = 0;
    const r = await ensureUi({ home, port: 8199, probe: okProbe, spawnFn: () => { spawned++; return { pid: 1, logPath: uiLogPath(home) }; } });
    assert.equal(r.running, true);
    assert.equal(r.started, false);
    assert.equal(r.reason, 'already-running');
    assert.equal(spawned, 0, '已运行仍尝试 spawn');
    assert.equal(uiEnsureWarning(r), null);
  });
  await check('ensureUi：未运行 → detached 拉起并确认就绪', async () => {
    const { probe, calls } = countProbe([false, false, true]);
    let spawns = 0;
    const r = await ensureUi({
      home, port: 8199, waitMs: 3000, probe,
      spawnFn: () => { spawns++; return { pid: process.pid, logPath: uiLogPath(home) }; },
    });
    assert.equal(spawns, 1);
    assert.equal(calls.n >= 2, true, '拉起后必须轮询探测直到就绪');
    assert.equal(r.running, true);
    assert.equal(r.started, true);
    assert.equal(r.reason, 'started');
    assert.equal(r.pid, process.pid);
    assert.equal(r.logPath, uiLogPath(home));
    assert.equal(uiEnsureWarning(r), null);
  });
  await check('并发：端口被先到者占用 → 后到者复用而不是报错', async () => {
    const { probe } = countProbe([false, true]);
    const r = await ensureUi({
      home, port: 8199, waitMs: 3000, probe,
      // 本次拉起的子进程已因 EADDRINUSE 退出：端口上是先到者的实例
      spawnFn: () => ({ pid: deadPid(), logPath: uiLogPath(home) }),
    });
    assert.equal(r.running, true);
    assert.equal(r.started, false);
    assert.equal(r.reason, 'already-running');
    assert.equal(r.pid, null);
    assert.equal(uiEnsureWarning(r), null);
  });
  await check('失败只返回诊断（不抛错）：spawn 失败 / 子进程早退 / 未确认就绪', async () => {
    const spawnFailed = await ensureUi({ home, port: 8199, probe: noProbe, spawnFn: () => { throw new Error('EACCES'); } });
    assert.equal(spawnFailed.running, false);
    assert.equal(spawnFailed.reason, 'spawn-failed');
    assert.match(uiEnsureWarning(spawnFailed), /自动拉起失败.*EACCES.*不影响应用启动/s);

    const earlyExit = await ensureUi({
      home, port: 8199, waitMs: 200, probe: noProbe,
      spawnFn: () => ({ pid: deadPid(), logPath: uiLogPath(home) }),
    });
    assert.equal(earlyExit.running, false);
    assert.equal(earlyExit.reason, 'start-failed');
    assert.equal(earlyExit.logPath, uiLogPath(home));
    assert.match(uiEnsureWarning(earlyExit), /自动拉起失败/);
    assert.match(uiEnsureWarning(earlyExit), new RegExp(uiLogPath(home).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')));

    const notReady = await ensureUi({
      home, port: 8199, waitMs: 150, probe: noProbe,
      spawnFn: () => ({ pid: process.pid, logPath: uiLogPath(home) }),
    });
    assert.equal(notReady.running, false);
    assert.equal(notReady.started, true);
    assert.equal(notReady.reason, 'not-ready');
    assert.match(uiEnsureWarning(notReady), /未确认就绪/);
    assert.equal(UI_READY_TIMEOUT_MS >= 1000, true, '默认就绪等待应有足够余量');
  });
  await check('子进程早退不空等满 waitMs：立即返回 start-failed', async () => {
    // 端口被无关程序占用时 detached 子进程因 EADDRINUSE 瞬间退出，
    // 轮询应发现子进程已死而提前放弃，而不是在 per-app 锁内空转满 waitMs。
    const waitMs = 5000;
    const t0 = Date.now();
    const r = await ensureUi({
      home, port: 8199, waitMs, probe: noProbe,
      spawnFn: () => ({ pid: deadPid(), logPath: uiLogPath(home) }),
    });
    const elapsed = Date.now() - t0;
    assert.equal(r.running, false);
    assert.equal(r.reason, 'start-failed');
    assert(elapsed < waitMs / 2, `子进程早退仍空等 ${elapsed}ms（应远小于 ${waitMs}ms）`);
  });
  // 竞态语义保持说明：探测在前、死亡检查在后——子进程死亡但首轮探测命中先到者时
  // probe 先返回 true，该 already-running 复用路径由上方「并发」用例覆盖；
  // 存活子进程探测持续落空仍等满 waitMs 由上方 not-ready 用例覆盖。

  // ---------- CLI 契约：--no-ui / AAM_NO_UI / --dry-run 在 dry-run 计划里可观测 ----------
  const appId = 'aensure';
  fs.writeFileSync(path.join(home, 'registry.json'), JSON.stringify({
    schemaVersion: 1,
    apps: {
      [appId]: {
        appId, alias: 'ensure-demo', displayName: 'ensure', root, entry: 'default', cwd: root,
        mode: 'node', exe: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'],
        envRefs: [], expectedPort: null, sourceFingerprint: null, configRevision: 1,
        createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      },
    },
  }), 'utf8');
  fs.writeFileSync(path.join(home, 'runtime', `${appId}.json`), JSON.stringify({
    schemaVersion: 1, appId,
    current: {
      runId: 'rstop1', phase: 'STOPPED', managed: true, mode: 'node',
      intentAt: '2026-01-01T00:00:00Z', startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:10:00Z',
      pid: 99999, creationFileTime: '0', image: 'node.exe', envResolved: [], logPaths: null,
      lastError: null, stopRequested: true, exitNote: 'smoke',
    },
    prevRuns: [],
  }), 'utf8');
  const cli = (args, opts = {}) => runManager(home, args, { timeout: 60000, ...opts });

  await check('CLI start --dry-run：不拉起 ui，计划里给出原因', () => {
    const r = cli(['start', 'ensure-demo', '--dry-run'], { unsetEnv: ['AAM_NO_UI', 'AAM_UI_PORT'] });
    assert.equal(r.code, 0, r.text);
    assert.equal(r.json.data.dryRun, true);
    assert.deepEqual(r.json.data.ui, { ensure: false, reason: 'dry-run', url: 'http://127.0.0.1:8199' });
    assert.equal(fs.existsSync(uiLogPath(home)), false, 'dry-run 不应拉起 ui（不得产生 ui.log）');
  });
  await check('CLI start --dry-run --no-ui：开关生效且仍不拉起', () => {
    const r = cli(['start', 'ensure-demo', '--dry-run', '--no-ui'], { unsetEnv: ['AAM_NO_UI', 'AAM_UI_PORT'] });
    assert.equal(r.code, 0, r.text);
    assert.equal(r.json.data.ui.ensure, false);
    assert.equal(r.json.data.ui.reason, 'disabled-by-flag');
    assert.equal(fs.existsSync(uiLogPath(home)), false);
  });
  await check('CLI start --dry-run + AAM_NO_UI=1：环境变量生效', () => {
    const r = cli(['start', 'ensure-demo', '--dry-run'], { env: { AAM_NO_UI: '1' }, unsetEnv: ['AAM_UI_PORT'] });
    assert.equal(r.code, 0, r.text);
    assert.equal(r.json.data.ui.ensure, false);
    assert.equal(r.json.data.ui.reason, 'disabled-by-env');
    assert.equal(fs.existsSync(uiLogPath(home)), false);
  });
  await check('CLI restart --dry-run：同样给出 ui 判定，且不拉起', () => {
    const r = cli(['restart', 'ensure-demo', '--dry-run', '--no-ui'], { unsetEnv: ['AAM_NO_UI', 'AAM_UI_PORT'] });
    assert.equal(r.code, 0, r.text);
    assert.equal(r.json.data.ui.reason, 'disabled-by-flag');
    const plain = cli(['restart', 'ensure-demo', '--dry-run'], { unsetEnv: ['AAM_NO_UI', 'AAM_UI_PORT'] });
    assert.equal(plain.code, 0, plain.text);
    assert.equal(plain.json.data.ui.reason, 'dry-run');
    assert.equal(fs.existsSync(uiLogPath(home)), false);
  });
  await check('CLI AAM_UI_PORT：dry-run 计划里的地址跟随覆盖端口', () => {
    const r = cli(['start', 'ensure-demo', '--dry-run'], { env: { AAM_UI_PORT: '9123' }, unsetEnv: ['AAM_NO_UI'] });
    assert.equal(r.code, 0, r.text);
    assert.equal(r.json.data.ui.url, 'http://127.0.0.1:9123');
  });
  await check('CLI start-new/restart 接受 --no-ui（不是未知选项）', () => {
    for (const args of [['start-new', '--no-ui'], ['restart', 'ensure-demo', '--no-ui', '--bogus-flag']]) {
      const r = cli(args, { unsetEnv: ['AAM_NO_UI', 'AAM_UI_PORT'] });
      assert.notEqual(r.code, 0, `${args.join(' ')} 应因缺少必要参数失败`);
      assert.doesNotMatch(r.text, /未知选项：--no-ui/, args.join(' '));
    }
  });
} finally {
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 清理失败不判负 */ }
}
if (failed) { console.error(`\n${failed} 项失败`); process.exit(1); }
console.log('\nunit ensure-ui ok');
