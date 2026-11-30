#!/usr/bin/env node
// 单元测试：JRebel 一致性警告（lib/jrebel.mjs）。
// 覆盖两条实测问题：共用 -Drebel.base 且没有 -Drebel.log.file 时日志无法归因；
// classpath 上 rebel.xml 的 <dir> 解析后落在应用 root 之外时的跨 worktree 串类风险。
// 同时断言只输出警告：不修改 args、不修改 rebel.xml、找不到 rebel.xml 不报警不报错。
// 用法：node scripts/test/unit-jrebel.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { jrebelWarnings } from '../lib/jrebel.mjs';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-unit-jrebel-'));
const root = path.join(base, 'worktree');
const classesDir = path.join(root, 'target', 'classes');
fs.mkdirSync(classesDir, { recursive: true });
const mainRepoClasses = path.join(base, 'main-repo', 'target', 'classes');
fs.mkdirSync(mainRepoClasses, { recursive: true });

const app = (appId, alias, extra = {}) => ({
  appId, alias, mode: 'jrebel', root, cwd: root, args: [], ...extra,
});
const regOf = (...apps) => ({ schemaVersion: 1, apps: Object.fromEntries(apps.map((a) => [a.appId, a])) });
const codes = (list) => list.map((w) => w.code);
const writeRebelXml = (dir, body) => {
  const file = path.join(dir, 'rebel.xml');
  fs.writeFileSync(file, `<application>\n  <classpath>\n${body}\n  </classpath>\n</application>\n`);
  return file;
};

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
};

try {
  check('共用显式 -Drebel.base 且无 -Drebel.log.file → 警告日志会混在一起', () => {
    const a = app('a1', 'one', { args: ['-Drebel.base=/opt/rebel'] });
    const b = app('a2', 'two', { args: ['-Drebel.base=/opt/rebel'] });
    const warnings = jrebelWarnings(b, regOf(a, b));
    assert.deepEqual(codes(warnings), ['JREBEL_LOG_SHARED']);
    assert(warnings[0].message.includes('one（a1）'), warnings[0].message);
    assert.match(warnings[0].message, /无法归因/);
    assert.match(warnings[0].message, /-Drebel\.log\.file/);
    assert.equal(warnings[0].rebelBase, '/opt/rebel');
  });

  check('指定 -Drebel.log.file → 不警告（日志已按实例分离）', () => {
    const a = app('a1', 'one', { args: ['-Drebel.base=/opt/rebel'] });
    const b = app('a2', 'two', { args: ['-Drebel.base=/opt/rebel', '-Drebel.log.file=/tmp/two.log'] });
    assert.deepEqual(codes(jrebelWarnings(b, regOf(a, b))), []);
  });

  check('rebel.base 不同 → 不警告；尾部分隔符差异视为同一目录', () => {
    const a = app('a1', 'one', { args: ['-Drebel.base=/opt/one'] });
    const b = app('a2', 'two', { args: ['-Drebel.base=/opt/two'] });
    assert.deepEqual(codes(jrebelWarnings(b, regOf(a, b))), []);
    const c = app('a3', 'three', { args: ['-Drebel.base=/opt/one/'] });
    assert.deepEqual(codes(jrebelWarnings(c, regOf(a, c))), ['JREBEL_LOG_SHARED']);
  });

  check('两者都未指定 -Drebel.base → 默认同一 rebel.base，仍然警告', () => {
    const a = app('a1', 'one');
    const b = app('a2', 'two');
    const warnings = jrebelWarnings(b, regOf(a, b));
    assert.deepEqual(codes(warnings), ['JREBEL_LOG_SHARED']);
    assert.match(warnings[0].message, /未指定（默认 ~\/\.jrebel）/);
  });

  check('只对 jrebel 登记比对：其它 mode 不参与；没有其他 jrebel 登记不警告', () => {
    const a = app('a1', 'one', { mode: 'java', args: ['-Drebel.base=/opt/rebel'] });
    const b = app('a2', 'two', { args: ['-Drebel.base=/opt/rebel'] });
    assert.deepEqual(codes(jrebelWarnings(b, regOf(a, b))), []);
    assert.deepEqual(codes(jrebelWarnings(b, regOf(b))), []);
    const plain = app('a3', 'three', { mode: 'node' });
    assert.deepEqual(codes(jrebelWarnings(plain, regOf(a, b, plain))), []);
  });

  check('command 模式：带引号的 -Drebel.base 也能解析，且后出现的 -D 覆盖先出现的', () => {
    const a = app('a1', 'one', { command: 'java -Drebel.base="/opt/x y" -cp target/classes com.Main' });
    const b = app('a2', 'two', { command: 'java -Drebel.base=/opt/first -Drebel.base="/opt/x y" com.Main' });
    const warnings = jrebelWarnings(b, regOf(a, b));
    assert.deepEqual(codes(warnings), ['JREBEL_LOG_SHARED']);
    assert.equal(warnings[0].rebelBase, '/opt/x y');
  });

  check('rebel.xml 的 <dir> 落在 root 之外 → 警告跨 worktree 串类风险（相对路径按 rebel.xml 目录解析）', () => {
    const file = writeRebelXml(classesDir, `    <dir name="${path.relative(classesDir, mainRepoClasses)}"/>`);
    const b = app('a2', 'two', { args: ['-cp', classesDir, '-Drebel.log.file=/tmp/two.log'] });
    const warnings = jrebelWarnings(b, regOf(b));
    assert.deepEqual(codes(warnings), ['JREBEL_REBEL_XML_OUTSIDE_ROOT']);
    assert.equal(warnings[0].file, file);
    assert.equal(warnings[0].resolved, mainRepoClasses);
    assert.match(warnings[0].message, /跨 worktree 串类风险/);
    assert.match(warnings[0].message, /仅提示/);
  });

  check('rebel.xml 的 <dir> 在 root 之内（含绝对路径）→ 不警告', () => {
    writeRebelXml(classesDir, `    <dir name="."/>\n    <dir name="${classesDir}"/>`);
    const b = app('a2', 'two', { args: ['-cp', classesDir, '-Drebel.log.file=/tmp/two.log'] });
    assert.deepEqual(codes(jrebelWarnings(b, regOf(b))), []);
  });

  check('同一越界 <dir> 重复声明只报一次', () => {
    const rel = path.relative(classesDir, mainRepoClasses);
    writeRebelXml(classesDir, `    <dir name="${rel}"/>\n    <dir name="${rel}"/>`);
    const b = app('a2', 'two', { args: ['-cp', classesDir, '-Drebel.log.file=/tmp/two.log'] });
    assert.deepEqual(codes(jrebelWarnings(b, regOf(b))), ['JREBEL_REBEL_XML_OUTSIDE_ROOT']);
  });

  check('classpath 多条目（path.delimiter）与 command 模式 -cp 都能找到 rebel.xml', () => {
    const other = path.join(root, 'other-classes');
    fs.mkdirSync(other, { recursive: true });
    writeRebelXml(classesDir, `    <dir name="${path.relative(classesDir, mainRepoClasses)}"/>`);
    const cp = `${other}${path.delimiter}${classesDir}`;
    const direct = app('a2', 'two', { args: ['-cp', cp, '-Drebel.log.file=/tmp/two.log'] });
    assert.deepEqual(codes(jrebelWarnings(direct, regOf(direct))), ['JREBEL_REBEL_XML_OUTSIDE_ROOT']);
    const command = app('a3', 'three', { command: `java -cp "${cp}" com.Main -Drebel.log.file=/tmp/three.log` });
    assert.deepEqual(codes(jrebelWarnings(command, regOf(command))), ['JREBEL_REBEL_XML_OUTSIDE_ROOT']);
    const inline = app('a4', 'four', { args: [`-cp=${classesDir}`, '-Drebel.log.file=/tmp/four.log'] });
    assert.deepEqual(codes(jrebelWarnings(inline, regOf(inline))), ['JREBEL_REBEL_XML_OUTSIDE_ROOT']);
  });

  check('找不到 rebel.xml（classpath 无该文件）→ 不警告、不报错', () => {
    const empty = path.join(base, 'empty-classes');
    fs.mkdirSync(empty, { recursive: true });
    const b = app('a2', 'two', { args: ['-cp', empty, '-Drebel.log.file=/tmp/two.log'] });
    assert.deepEqual(jrebelWarnings(b, regOf(b)), []);
    const noCp = app('a3', 'three', { args: ['-jar', 'app.jar'] });
    assert.deepEqual(jrebelWarnings(noCp, regOf(noCp)), []);
  });

  check('只输出警告：不修改 args、不修改 rebel.xml', () => {
    const file = writeRebelXml(classesDir, `    <dir name="${path.relative(classesDir, mainRepoClasses)}"/>`);
    const before = fs.readFileSync(file, 'utf8');
    const args = ['-cp', classesDir, '-Drebel.base=/opt/rebel'];
    const snapshot = JSON.stringify(args);
    const a = app('a1', 'one', { args: [...args] });
    const b = app('a2', 'two', { args });
    const warnings = jrebelWarnings(b, regOf(a, b));
    assert.equal(warnings.length, 2, JSON.stringify(codes(warnings)));
    assert.equal(JSON.stringify(args), snapshot, 'args 被修改');
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'rebel.xml 被修改');
  });

  check('缺字段（无 args/command/root）不抛错', () => {
    assert.deepEqual(jrebelWarnings({ appId: 'x', alias: 'x', mode: 'jrebel' }, { apps: {} }), []);
    assert.deepEqual(jrebelWarnings(null, null), []);
  });
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

if (failed) { console.error(`\n${failed} 项失败`); process.exit(1); }
console.log('\nunit jrebel ok');
