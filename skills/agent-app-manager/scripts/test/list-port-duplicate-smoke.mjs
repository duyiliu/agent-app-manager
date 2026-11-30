#!/usr/bin/env node
// list expectedPort 重复声明提示冒烟：隔离 --home + 手写注册表，不启动任何进程。
// 覆盖：多条登记声明同一 expectedPort 时 list（文本与 --json）标出冲突端口与涉及应用、
// 无冲突时不加字段（JSON 只加不改）、提示不写注册表也不阻断其他操作。
// 用法：node scripts/test/list-port-duplicate-smoke.mjs
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { runManager } from './lib.mjs';

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-port-dup-')));
const home = path.join(base, 'home');
const proj = path.join(base, 'proj');
fs.mkdirSync(proj, { recursive: true });
const root = fs.realpathSync(proj);

const now = '2026-01-01T00:00:00Z';
const app = (appId, alias, expectedPort, extra = {}) => ({
  appId, alias, displayName: alias, root, entry: 'default', cwd: root, mode: 'proc',
  exe: null, args: [], command: 'node server.js', expectedImage: 'node', envRefs: [],
  expectedPort, sourceFingerprint: null, configRevision: 1, createdAt: now, updatedAt: now,
  ...extra,
});
// 三条共用 8188（实测场景），一条独立端口，一条无端口；全部无运行记录（status=UNKNOWN，不触发进程探测）。
const apps = {
  a1: app('a1', 'cah-childhealth', 8188),
  a2: app('a2', 'cah-childhealth-eb17', 8188),
  a3: app('a3', 'cah-childhealth-eb37', 8188),
  a4: app('a4', 'single-port', 9999),
  a5: app('a5', 'no-port', null),
};
fs.mkdirSync(home, { recursive: true });
const registryFile = path.join(home, 'registry.json');
fs.writeFileSync(registryFile, JSON.stringify({ schemaVersion: 1, apps }, null, 2));
const registryBefore = fs.readFileSync(registryFile, 'utf8');

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
};

try {
  check('list --json：标出冲突端口与涉及的应用，既有字段不变', () => {
    const r = runManager(home, ['list']);
    assert.equal(r.code, 0, r.text);
    assert.equal(r.json.ok, true);
    const data = r.json.data;
    assert(Array.isArray(data.apps) && data.apps.length === 5, `apps 行数异常：${data.apps?.length}`);
    // 既有字段含义不变：每行仍带 alias/status/expectedPort
    for (const alias of ['cah-childhealth', 'cah-childhealth-eb17', 'cah-childhealth-eb37', 'single-port', 'no-port']) {
      const row = data.apps.find((a) => a.alias === alias);
      assert(row, `list 缺少 ${alias} 行`);
      assert.equal(row.status, 'UNKNOWN');
    }
    assert.deepEqual(data.expectedPortDuplicates, [{
      port: 8188,
      apps: [
        { appId: 'a1', alias: 'cah-childhealth' },
        { appId: 'a2', alias: 'cah-childhealth-eb17' },
        { appId: 'a3', alias: 'cah-childhealth-eb37' },
      ],
    }], `重复端口提示不符：${JSON.stringify(data.expectedPortDuplicates)}`);
  });

  check('list 文本：输出警告行，含冲突端口与三个应用别名', () => {
    const r = runManager(home, ['list'], { json: false });
    assert.equal(r.code, 0, r.text);
    const warn = r.stdout.split('\n').filter((line) => line.includes('警告'));
    assert.equal(warn.length, 1, `警告行数异常：${JSON.stringify(warn)}`);
    assert.match(warn[0], /expectedPort=8188/);
    for (const alias of ['cah-childhealth', 'cah-childhealth-eb17', 'cah-childhealth-eb37']) {
      assert(warn[0].includes(alias), `警告行缺少 ${alias}：${warn[0]}`);
    }
    assert(!warn[0].includes('single-port'), `独立端口不应进警告：${warn[0]}`);
  });

  check('提示只读：不写注册表、不建锁文件', () => {
    assert.equal(fs.readFileSync(registryFile, 'utf8'), registryBefore, '注册表被改写');
    const locks = fs.existsSync(path.join(home, 'locks')) ? fs.readdirSync(path.join(home, 'locks')) : [];
    assert.deepEqual(locks, [], `产生了锁文件：${locks.join(',')}`);
  });

  check('提示不阻断其他操作：status 与 start --dry-run 照常可用', () => {
    const st = runManager(home, ['status', 'cah-childhealth']);
    assert.equal(st.code, 0, st.text);
    assert.equal(st.json.data.alias, 'cah-childhealth');
    // --force 只为绕开本机端口真实占用（环境事实，与本提示无关）；dry-run 仍只做只读解析。
    const dry = runManager(home, ['start', 'cah-childhealth', '--dry-run', '--force']);
    assert.equal(dry.code, 0, dry.text);
    assert.equal(dry.json.data.dryRun, true);
    assert.equal(dry.json.data.expectedPort, 8188);
    assert.equal(fs.readFileSync(registryFile, 'utf8'), registryBefore, 'dry-run 也不得改写注册表');
  });

  check('无冲突时不加字段（JSON 只加不改；单条登记无提示）', () => {
    const soloHome = path.join(base, 'home-solo');
    fs.mkdirSync(soloHome, { recursive: true });
    fs.writeFileSync(path.join(soloHome, 'registry.json'), JSON.stringify({
      schemaVersion: 1, apps: { a1: app('a1', 'only', 8188), a2: app('a2', 'other', 9999) },
    }));
    const r = runManager(soloHome, ['list']);
    assert.equal(r.code, 0, r.text);
    assert.equal(r.json.data.expectedPortDuplicates, undefined, '无冲突时不应出现该字段');
    const text = runManager(soloHome, ['list'], { json: false });
    assert(!text.stdout.includes('警告'), `无冲突时不应有警告行：${text.stdout}`);
  });
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

if (failed) { console.error(`\n${failed} 项失败`); process.exit(1); }
console.log('\nlist port duplicate smoke ok');
