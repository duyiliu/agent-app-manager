#!/usr/bin/env node
// 单元测试：无人值守流水线草稿 PR 标题的确定性生成规则。
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const { renderUnattendedPrTitle } = await import(pathToFileURL(path.join(ROOT, 'scripts', 'unattended-pr-title.mjs')).href);

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
};

check('conventional issue 标题原样采用并补 issue 引用', () => {
  assert.equal(
    renderUnattendedPrTitle('test(ui): ui-src-follow.mjs 间歇失败——DOM 桩 box.contains 时序 flake', 245),
    'test(ui): ui-src-follow.mjs 间歇失败——DOM 桩 box.contains 时序 flake (#245)',
  );
});

check('已有 issue 引用时不重复追加', () => {
  assert.equal(
    renderUnattendedPrTitle('fix(manager): 轮转失败时不再截断单块超限日志（#243）', 243),
    'fix(manager): 轮转失败时不再截断单块超限日志（#243）',
  );
  assert.equal(
    renderUnattendedPrTitle('fix(manager): 轮转失败时不再截断单块超限日志 (#243)', 243),
    'fix(manager): 轮转失败时不再截断单块超限日志 (#243)',
  );
});

check('非 conventional issue 标题包装为 ci(cezar)', () => {
  assert.equal(
    renderUnattendedPrTitle('无人值守流水线产出的 PR 标题被目标提示词原文污染（AAM-Q8）', 248),
    'ci(cezar): 无人值守流水线产出的 PR 标题被目标提示词原文污染（AAM-Q8） (#248)',
  );
});

check('空白折叠为单行', () => {
  assert.equal(
    renderUnattendedPrTitle('fix(manager): 第一行\n第二行\t  缩进', 12),
    'fix(manager): 第一行 第二行 缩进 (#12)',
  );
});

check('超长标题按 Unicode 字符截断且不带入提示词正文', () => {
  const title = `fix(manager): ${'很长'.repeat(80)}`;
  const rendered = renderUnattendedPrTitle(title, 9);
  assert.equal([...rendered].length, 100);
  assert.equal(rendered.endsWith('…'), true);
  assert.equal(rendered.includes('你是无人值守开发任务的执行者'), false);
});

check('空标题和无效编号拒绝输出', () => {
  assert.throws(() => renderUnattendedPrTitle('   ', 1), /issue 标题为空/);
  assert.throws(() => renderUnattendedPrTitle('fix(x): y', 0), /issue 编号无效/);
  assert.throws(() => renderUnattendedPrTitle('fix(x): y', 'abc'), /issue 编号无效/);
});

if (failed) {
  console.error(`unit-unattended-pr-title 失败：${failed} 项`);
  process.exit(1);
}
console.log('unit-unattended-pr-title 全部通过');
