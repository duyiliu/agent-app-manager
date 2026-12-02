#!/usr/bin/env node
/**
 * 无人值守流水线的草稿 PR 标题解析器。
 *
 * cezar 的 github.draft-pr 默认使用任务初始标题；GitHub issue 自动化任务的首行
 * 是整段执行提示，直接作为 PR 标题会污染 PR 列表。这里用运行环境提供的
 * CEZ_GITHUB_REPO / CEZ_GITHUB_NUMBER 回查权威 issue 标题，并输出单行标题，
 * 供工作流通过 {{nodes.pr-title.output}} 显式注入。
 *
 * 规则：
 * - issue 标题已是 conventional commit 形态时原样采用；
 * - 否则用 issue 标题本身生成 `ci(cezar): <摘要> (#<编号>)`；
 * - 已有 `(#<编号>)` / `#<编号>` 引用时不重复追加；
 * - 输出永远折叠为单行，最多 100 个 Unicode 字符。
 */

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const MAX_CHARS = 100;
const CONVENTIONAL_RE = /^(?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([^\n()]+\))?!?:\s+\S/;

function collapse(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim();
}

function truncateChars(value, max = MAX_CHARS) {
  const chars = [...value];
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : value;
}

function hasIssueRef(title, number) {
  const escaped = String(number).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:\\(#${escaped}\\)|#${escaped}\\b)`).test(title);
}

export function renderUnattendedPrTitle(issueTitle, issueNumber) {
  const title = collapse(issueTitle);
  const number = Number(issueNumber);
  if (!title) throw new Error('issue 标题为空');
  if (!Number.isInteger(number) || number < 1) throw new Error('issue 编号无效');

  let rendered = CONVENTIONAL_RE.test(title) ? title : `ci(cezar): ${title}`;
  if (!hasIssueRef(rendered, number)) rendered = `${rendered} (#${number})`;
  return truncateChars(rendered);
}

function main() {
  const repo = collapse(process.env.CEZ_GITHUB_REPO);
  const number = collapse(process.env.CEZ_GITHUB_NUMBER);
  if (!repo) throw new Error('缺少 CEZ_GITHUB_REPO');
  if (!number) throw new Error('缺少 CEZ_GITHUB_NUMBER');

  const raw = execFileSync('gh', ['issue', 'view', number, '--repo', repo, '--json', 'title', '--jq', '.title'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  process.stdout.write(`${renderUnattendedPrTitle(raw, number)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`PR 标题解析失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
