#!/usr/bin/env node
// unit-unattended-issue-dedupe：无人值守接单的同一 issue 去重判定（#256 / AAM-Q14）。
// 覆盖「已有 open PR」「已有在途 run」「自身 PR/run 不算重复」「无信号放行」与失败即停。
// 不访问 GitHub、不起进程：gh 响应用 fixture 注入，run 索引用临时文件。
// 用法：node scripts/test/unit-unattended-issue-dedupe.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'unattended-issue-dedupe.mjs');

const {
  EXIT_DUPLICATE, EXIT_ERROR, ACTIVE_RUN_STATUSES,
  issueReferenceIn, prReferencesIssue, findDuplicatePrs, activeRunForIssue, evaluateDedupe,
} = await import(`file://${SCRIPT.replace(/\\/g, '/')}`);

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
};

const pr = (over = {}) => ({
  number: 251, title: 'fix(cezar): 冲突 PR 在等待 CI 前判 blocked（#250）',
  headRefName: 'issue/250-cezar-conflict-guard', url: 'https://x/pull/251',
  body: '', closingIssuesReferences: [], ...over,
});
const issue = (over = {}) => ({
  id: '87f6b94f-a8fd-4848-b914-d276a02dfcaf', issueNumber: 250, status: 'running',
  branch: 'cez/87f6b94f', archived: false, ...over,
});

check('退出码稳定（workflow 依赖分流）', () => {
  assert.equal(EXIT_DUPLICATE, 1);
  assert.equal(EXIT_ERROR, 2);
});

check('issueReferenceIn：标题 `(#N)`、closing 关键词与正文提及的区分', () => {
  assert.equal(issueReferenceIn('fix: x（#250）', 250), true);
  assert.equal(issueReferenceIn('fix: x (#250)', 250), true);
  assert.equal(issueReferenceIn('Closes #250', 250), true);
  assert.equal(issueReferenceIn('Fixes: #250', 250), true);
  assert.equal(issueReferenceIn('resolves #250', 250), true);
  assert.equal(issueReferenceIn('fix #250 的竞态', 250), true);
  assert.equal(issueReferenceIn('关联 #250、#251', 250), false, '顺带提及不算引用');
  assert.equal(issueReferenceIn('fix (#2500)', 250), false, '编号前缀不能误命中');
  assert.equal(issueReferenceIn('closes #2500', 250), false);
  assert.equal(issueReferenceIn('250: 你是无人值守开发任务的执行者', 250), true, 'cezar 兜底标题');
  assert.equal(issueReferenceIn('250：你是无人值守开发任务的执行者', 250), true, '全角冒号');
  assert.equal(issueReferenceIn('1250: 别的任务', 250), false, '开头必须是完整编号');
  assert.equal(issueReferenceIn(undefined, 250), false);
  assert.equal(issueReferenceIn('', 250), false);
});

check('prReferencesIssue：closing 关联 / 标题 / 正文任一命中', () => {
  assert.equal(prReferencesIssue(pr(), 250), true, '标题带 (#250)');
  assert.equal(prReferencesIssue(pr({ title: 'something' }), 250), false);
  assert.equal(prReferencesIssue(pr({ title: 'x', body: 'Closes #250' }), 250), true);
  assert.equal(
    prReferencesIssue(pr({ title: 'x', closingIssuesReferences: [{ number: 250 }] }), 250),
    true, 'GitHub 解析出的 closing 关联',
  );
  assert.equal(prReferencesIssue(null, 250), false);
});

check('findDuplicatePrs：排除本 run 自己分支与未引用该 issue 的 PR', () => {
  const prs = [
    pr(),
    pr({ number: 300, headRefName: 'cez/6f22c2f7', title: 'x (#250)' }),
    pr({ number: 301, title: 'docs: 无关改动', headRefName: 'x/y' }),
  ];
  assert.deepEqual(findDuplicatePrs(prs, 250, 'cez/6f22c2f7').map((p) => p.number), [251]);
  assert.deepEqual(findDuplicatePrs(prs, 250, '').map((p) => p.number), [251, 300]);
  assert.deepEqual(findDuplicatePrs([], 250, ''), []);
});

check('activeRunForIssue：只认活跃状态、非本 run、未归档、且确实指向该 issue', () => {
  assert.equal(activeRunForIssue([issue()], 250, 'other').id, '87f6b94f-a8fd-4848-b914-d276a02dfcaf');
  assert.equal(activeRunForIssue([issue()], 250, issue().id), undefined, '本 run 不算重复');
  assert.equal(activeRunForIssue([issue({ status: 'done' })], 250, 'other'), undefined);
  assert.equal(activeRunForIssue([issue({ status: 'failed' })], 250, 'other'), undefined);
  assert.equal(activeRunForIssue([issue({ archived: true })], 250, 'other'), undefined);
  assert.equal(activeRunForIssue([issue({ issueNumber: undefined, referencedIssueUrl: 'https://x/issues/250' })], 250, 'other').issueNumber, undefined);
  assert.equal(activeRunForIssue([issue({ issueNumber: undefined })], 250, 'other'), undefined);
  for (const status of ['queued', 'running', 'waiting', 'review']) {
    assert.ok(ACTIVE_RUN_STATUSES.has(status), `${status} 应视为在途`);
  }
});

check('evaluateDedupe：PR 与在途 run 都能成为阻断原因，且同时报告', () => {
  const both = evaluateDedupe({ issue: 250, branch: 'cez/6f22c2f7', runId: 'self', prs: [pr()], runs: [issue()] });
  assert.equal(both.duplicate, true);
  assert.equal(both.blockers.length, 2);
  assert.match(both.blockers[0], /PR #251/);
  assert.match(both.blockers[1], /run 87f6b94f/);

  const clear = evaluateDedupe({ issue: 250, branch: 'cez/6f22c2f7', runId: 'self', prs: [], runs: [] });
  assert.equal(clear.duplicate, false);
  assert.deepEqual(clear.blockers, []);
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aam-issue-dedupe-'));
const fixturePath = path.join(tmp, 'prs.json');
const runsPath = path.join(tmp, 'runs.json');

const runScript = (env = {}) => {
  try {
    const out = execFileSync(process.execPath, [SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CEZ_GITHUB_NUMBER: '250',
        CEZ_GITHUB_REPO: 'duyiliu/agent-app-manager',
        CEZ_BRANCH: 'cez/6f22c2f7',
        CEZ_RUN_ID: '6f22c2f7-current',
        GH_PR_LIST_FIXTURE: fixturePath,
        CEZ_RUNS_FILE: runsPath,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (err) {
    return { code: err.status, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
};
const writeFixture = (prs) => fs.writeFileSync(fixturePath, JSON.stringify(prs));
const writeRuns = (runs) => fs.writeFileSync(runsPath, JSON.stringify(runs));

try {
  check('CLI：已有 open PR 引用该 issue → 退出 1 并指出 PR 与 run 闸门', () => {
    writeFixture([pr()]);
    writeRuns([]);
    const r = runScript();
    assert.equal(r.code, EXIT_DUPLICATE, r.out);
    assert.match(r.out, /PR #251/);
    assert.match(r.out, /CEZ_DEDUPE=duplicate/);
  });

  check('CLI：只有本 run 自己分支的 PR → 放行', () => {
    writeFixture([pr({ headRefName: 'cez/6f22c2f7' })]);
    writeRuns([]);
    const r = runScript();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /CEZ_DEDUPE=ok/);
  });

  check('CLI：已有在途 run 处理该 issue → 退出 1', () => {
    writeFixture([]);
    writeRuns([issue()]);
    const r = runScript();
    assert.equal(r.code, EXIT_DUPLICATE, r.out);
    assert.match(r.out, /在途 run 87f6b94f/);
  });

  check('CLI：本 run 自己的在途记录不算重复', () => {
    writeFixture([]);
    writeRuns([issue({ id: '6f22c2f7-current' })]);
    const r = runScript();
    assert.equal(r.code, 0, r.out);
  });

  check('CLI：没有 issue 编号的手工 run 跳过检查', () => {
    writeFixture([pr()]);
    const r = runScript({ CEZ_GITHUB_NUMBER: '' });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /CEZ_DEDUPE=skip/);
  });

  check('CLI：不存在的 run 索引只丢本地信号，不阻断', () => {
    writeFixture([]);
    const r = runScript({ CEZ_RUNS_FILE: path.join(tmp, 'missing.json') });
    assert.equal(r.code, 0, r.out);
  });

  check('CLI：gh 不可用（无 fixture、PATH 清空）→ 退出 2，宁停不赌', () => {
    const r = runScript({ GH_PR_LIST_FIXTURE: '', PATH: tmp });
    assert.equal(r.code, EXIT_ERROR, r.out);
    assert.match(r.out, /CEZ_DEDUPE=error/);
  });

  check('CLI：issue 编号非法 → 退出 2', () => {
    const r = runScript({ CEZ_GITHUB_NUMBER: '250abc' });
    assert.equal(r.code, EXIT_ERROR, r.out);
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed) { console.error(`\nunit-unattended-issue-dedupe: ${failed} 项失败`); process.exit(1); }
console.log('\nunit-unattended-issue-dedupe: 全部通过');
