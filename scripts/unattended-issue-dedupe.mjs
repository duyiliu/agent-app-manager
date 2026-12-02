#!/usr/bin/env node
/**
 * 无人值守接单的同一 issue 去重检查（AAM-Q14 / #256）。
 *
 * 背景：#250 已有 open PR #251，自动化仍为同一 issue 启动第二个 run 并重复实现。
 * 本脚本在 workflow 进入 implement 之前做确定性判定：
 *
 * - 已有 open PR 引用该 issue（Closes/Fixes/Resolves #N，或标题含 `(#N)`）时退出 1，
 *   工作流据此直接转人工门禁，不再进入实现；
 * - 本机已有同一 issue 的在途 run（queued/running/waiting/review，且不是本 run）时退出 1；
 * - 两者都没有时退出 0，放行；
 * - 无法判定（gh 调用失败、编号非法等）时退出 2，宁停不赌。
 *
 * 没有绑定 issue 的普通 run（手工触发）跳过检查并退出 0。
 *
 * 环境变量（check 节点由 cezar 注入）：
 *   CEZ_GITHUB_NUMBER   本次接单的 issue 编号
 *   CEZ_GITHUB_REPO     owner/repo
 *   CEZ_BRANCH          本 run 分支（自身 PR 不当作重复）
 *   CEZ_RUN_ID          本 run id（自身记录不当作在途）
 *   CEZ_RUNS_FILE       runs.json 路径覆盖（默认从 git 公共目录推导）
 *   GH_PR_LIST_FIXTURE  测试注入：用 JSON 文件代替 `gh pr list`
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const EXIT_DUPLICATE = 1;
export const EXIT_ERROR = 2;

/** 仍会继续产出提交、因此与本次接单构成重复劳动的状态。 */
export const ACTIVE_RUN_STATUSES = new Set(['queued', 'running', 'waiting', 'review']);

function issueTag(issue) {
  return new RegExp(`[(（]#${issue}[)）]`);
}

function closingPhrase(issue) {
  return new RegExp(`\\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\\s*[:：]?\\s*#${issue}\\b`, 'i');
}

/**
 * cezar 在草稿 PR 标题未显式指定时的兜底格式是 `<run 标题>`，即任务提示词开头
 * 被截断的「编号: 你是无人值守…」；PR #269 就是这种标题。按「编号 + 冒号在开头」
 * 认领，避免同一 issue 的兜底标题 PR 漏判。
 */
function leadingNumber(issue) {
  return new RegExp(`^\\s*${issue}\\s*[:：]`);
}

/** 文本里是否以「issue 引用」的形式提到该编号（而不是顺带提及）。 */
export function issueReferenceIn(text, issue) {
  if (typeof text !== 'string' || text === '') return false;
  return issueTag(issue).test(text) || closingPhrase(issue).test(text) || leadingNumber(issue).test(text);
}

/** 一个 PR 是否引用了该 issue：closing 关联、标题 `(#N)` 或正文的 closing 关键词都算。 */
export function prReferencesIssue(pr, issue) {
  if (!pr) return false;
  const refs = Array.isArray(pr.closingIssuesReferences) ? pr.closingIssuesReferences : [];
  if (refs.some((ref) => Number(ref?.number) === Number(issue))) return true;
  return issueReferenceIn(pr.title, issue) || issueReferenceIn(pr.body, issue);
}

/** open PR 中引用了该 issue、且不是本 run 自己分支的那些。 */
export function findDuplicatePrs(prs, issue, branch) {
  return (prs ?? []).filter(
    (pr) => prReferencesIssue(pr, issue) && (!branch || pr.headRefName !== branch),
  );
}

function runIssueNumbers(run) {
  const numbers = [];
  if (Number.isFinite(Number(run.issueNumber)) && Number(run.issueNumber) > 0) {
    numbers.push(Number(run.issueNumber));
  }
  const fromUrl = /\/issues\/(\d+)/.exec(typeof run.referencedIssueUrl === 'string' ? run.referencedIssueUrl : '');
  if (fromUrl) numbers.push(Number(fromUrl[1]));
  if (Number.isFinite(Number(run.markerRefs?.issue)) && Number(run.markerRefs.issue) > 0) {
    numbers.push(Number(run.markerRefs.issue));
  }
  return numbers;
}

/** runs.json 里仍在处理该 issue 的另一个 run（本 run 与已归档/已结束的不算）。 */
export function activeRunForIssue(runs, issue, runId) {
  return (runs ?? []).find((run) => {
    if (!run || run.archived) return false;
    if (runId && run.id === runId) return false;
    if (!ACTIVE_RUN_STATUSES.has(run.status)) return false;
    return runIssueNumbers(run).includes(Number(issue));
  });
}

/** 纯判定：返回是否重复以及逐条原因。 */
export function evaluateDedupe({ issue, branch, runId, prs, runs }) {
  const blockers = [];
  for (const pr of findDuplicatePrs(prs, issue, branch)) {
    const title = typeof pr.title === 'string' && pr.title.trim() ? pr.title.trim() : (pr.url ?? '');
    blockers.push(`已有 open PR #${pr.number} 引用 issue #${issue}：${title}`);
  }
  const active = activeRunForIssue(runs, issue, runId);
  if (active) {
    blockers.push(`已有在途 run ${String(active.id).slice(0, 8)}（status=${active.status}）处理 issue #${issue}`);
  }
  return { duplicate: blockers.length > 0, blockers };
}

function readPrs({ repo, cwd }) {
  const fixture = process.env.GH_PR_LIST_FIXTURE;
  if (fixture) {
    const parsed = JSON.parse(readFileSync(fixture, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : parsed?.prs;
    if (!Array.isArray(list)) throw new Error(`fixture 不是 PR 数组：${fixture}`);
    return list;
  }
  const args = [
    'pr', 'list', '--state', 'open', '--limit', '100',
    '--json', 'number,title,headRefName,url,body,closingIssuesReferences',
  ];
  if (repo) args.push('--repo', repo);
  const raw = execFileSync('gh', args, { encoding: 'utf8', cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('gh pr list 返回的不是数组');
  return parsed;
}

/** 从 git 公共目录推导项目根，再取 `.ai/cezar/runs.json`；worktree 也指向主仓库。 */
export function defaultRunsFile(cwd) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!commonDir) return null;
    return join(dirname(resolve(cwd, commonDir)), '.ai', 'cezar', 'runs.json');
  } catch {
    return null;
  }
}

/** 读取本机 run 索引；文件缺失或损坏时按「没有信号」处理，不让本地缓存阻断流水线。 */
export function readRuns(file, log = () => {}) {
  if (!file || !existsSync(file)) return { runs: [], source: null };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const runs = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.runs) ? parsed.runs : [];
    return { runs, source: file };
  } catch (err) {
    log(`读取 run 索引失败（忽略在途 run 信号）：${err instanceof Error ? err.message : String(err)}`);
    return { runs: [], source: null };
  }
}

async function main({ log = console.log } = {}) {
  const issueRaw = process.env.CEZ_GITHUB_NUMBER?.trim() ?? '';
  const branch = process.env.CEZ_BRANCH?.trim() ?? '';
  const runId = process.env.CEZ_RUN_ID?.trim() ?? '';
  const repo = process.env.CEZ_GITHUB_REPO?.trim() ?? '';

  if (issueRaw === '') {
    log('未附带 GitHub issue 编号，跳过同一 issue 去重检查');
    log('CEZ_DEDUPE=skip');
    return 0;
  }
  if (!/^[1-9]\d*$/.test(issueRaw)) {
    log(`issue 编号非法：${issueRaw}`);
    log('CEZ_DEDUPE=error');
    return EXIT_ERROR;
  }
  const issue = Number(issueRaw);

  let prs;
  try {
    prs = readPrs({ repo, cwd: process.cwd() });
  } catch (err) {
    log(`无法读取 open PR 列表，无法确认是否重复接单：${err instanceof Error ? err.message : String(err)}`);
    log('CEZ_DEDUPE=error');
    return EXIT_ERROR;
  }

  const runsFile = process.env.CEZ_RUNS_FILE?.trim() || defaultRunsFile(process.cwd());
  const { runs } = readRuns(runsFile, log);
  const { duplicate, blockers } = evaluateDedupe({ issue, branch, runId, prs, runs });

  if (duplicate) {
    log(`issue #${issue} 已有在途实现，不再重复开工：`);
    for (const reason of blockers) log(`- ${reason}`);
    log('请先在对应 PR / run 上收尾或关闭，再由人工决定是否重新接单。');
    log('CEZ_DEDUPE=duplicate');
    return EXIT_DUPLICATE;
  }

  log(`issue #${issue} 没有 open PR 或在途 run，放行进入实现`);
  log('CEZ_DEDUPE=ok');
  return 0;
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`去重检查失败：${err instanceof Error ? err.message : String(err)}`);
      process.exit(EXIT_ERROR);
    });
}
