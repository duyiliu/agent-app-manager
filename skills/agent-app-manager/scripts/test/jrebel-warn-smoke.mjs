#!/usr/bin/env node
// JRebel 一致性警告冒烟：隔离 --home + 真实 node 进程作假 JVM exe，不触碰真实注册表。
// 覆盖：mode=jrebel 且没有 -Drebel.log.file、与其它 jrebel 登记共用 rebel.base 时，
// start-new/start 输出 jrebelWarnings（JSON 字段 + 文本警告行），且警告不阻断启动；
// rebel.xml 越界判定由 unit-jrebel.mjs 覆盖（同一调用点）。
// 用法：node scripts/test/jrebel-warn-smoke.mjs（缺进程探针时跳过）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { hasProcessProbe, killTree, isWindows } from './platform.mjs';
import { runManager } from './lib.mjs';

// 受管启动会自动拉起 manager ui（默认 8199）；冒烟默认关闭，自动拉起由 ui-autostart-smoke 专项覆盖。
if (process.env.AAM_NO_UI == null) process.env.AAM_NO_UI = '1';

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-jrebel-warn-')));
const home = path.join(base, 'home');
const proj = path.join(base, 'proj');
fs.mkdirSync(proj, { recursive: true });
const root = fs.realpathSync(proj);

if (!hasProcessProbe()) {
  console.log(`skip jrebel warn smoke（未检测到进程探针 ${isWindows ? 'pwsh 7' : '/proc'}）`);
  fs.rmSync(base, { recursive: true, force: true });
  process.exit(0);
}

const now = '2026-01-01T00:00:00Z';
const app = (appId, alias, extra = {}) => ({
  appId, alias, displayName: alias, root, entry: 'default', cwd: root, mode: 'jrebel',
  exe: null, args: [], command: null, expectedImage: null, discoverTimeoutMs: null,
  restartPolicy: 'never', maxRestarts: null, backoffMs: null,
  envRefs: [], env: {}, expectedPort: null, sourceFingerprint: null,
  configRevision: 1, createdAt: now, updatedAt: now, ...extra,
});
// 既有 jrebel 登记（未运行）：与本次启动共用默认 rebel.base，触发日志混写提示。
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, 'registry.json'), JSON.stringify({
  schemaVersion: 1, apps: { jrold: app('jrold', 'jr-existing') },
}));

const descFile = path.join(base, 'desc-jr-new.json');
fs.writeFileSync(descFile, JSON.stringify({
  alias: 'jr-new', root, cwd: root, entry: 'default', mode: 'jrebel',
  exe: process.execPath, args: ['-e', 'setInterval(()=>{},500)'],
}, null, 2));

let failed = 0;
let pid = null;
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
};

try {
  const started = runManager(home, ['start-new', '--desc', descFile]);
  check('start-new --json：输出 jrebelWarnings（共用 rebel.base、缺 -Drebel.log.file）', () => {
    assert.equal(started.code, 0, started.text);
    assert.equal(started.json.ok, true, started.text);
    const data = started.json.data;
    assert.equal(data.status, 'RUNNING');
    assert.equal(data.mode, 'jrebel');
    pid = data.pid;
    const warn = (data.jrebelWarnings ?? []).find((w) => w.code === 'JREBEL_LOG_SHARED');
    assert(warn, `缺少 JREBEL_LOG_SHARED：${JSON.stringify(data.jrebelWarnings)}`);
    assert(warn.message.includes('jr-existing'), warn.message);
    assert.match(warn.message, /-Drebel\.log\.file/);
  });

  check('警告不阻断启动：进程确实 RUNNING，status 可查', () => {
    const st = runManager(home, ['status', 'jr-new']);
    assert.equal(st.code, 0, st.text);
    assert.equal(st.json.data.status, 'RUNNING');
    assert.equal(st.json.data.pid, pid);
  });

  check('stop 后 start 文本输出带警告行（人类可读）', () => {
    const stopped = runManager(home, ['stop', 'jr-new']);
    assert.equal(stopped.code, 0, stopped.text);
    const r = runManager(home, ['start', 'jr-new'], { json: false });
    assert.equal(r.code, 0, r.text);
    const lines = r.stdout.split('\n').filter((line) => line.includes('警告'));
    assert(lines.length >= 1, `缺少警告行：${r.stdout}`);
    assert(lines.some((line) => line.includes('jr-existing') && line.includes('-Drebel.log.file')), r.stdout);
    pid = r.stdout.match(/pid=(\d+)/)?.[1] ? Number(r.stdout.match(/pid=(\d+)/)[1]) : pid;
  });
} finally {
  try { runManager(home, ['stop', 'jr-new', '--tree'], { timeout: 30000 }); } catch { /* 已退出 */ }
  if (Number.isInteger(pid)) { try { killTree(pid, base); } catch { /* 已退出 */ } }
  fs.rmSync(base, { recursive: true, force: true });
}

if (failed) { console.error(`\n${failed} 项失败`); process.exit(1); }
console.log('\njrebel warn smoke ok');
