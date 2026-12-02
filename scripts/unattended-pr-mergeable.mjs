#!/usr/bin/env node
/**
 * 无人值守流水线的 PR mergeability 确定性检查。
 *
 * GitHub 对存在合并冲突的 PR 不生成 merge ref，`pull_request` 工作流不会启动，
 * 因此 `github.wait-ci` 在冲突 PR 上只会盲等到超时（AAM-Q9 / #250）。本脚本在
 * 进入 wait-ci 之前用 `gh pr view` 检查 mergeable 状态：
 *
 * - CONFLICTING：输出冲突说明并以退出码 1 失败，工作流据此直接转人工门禁；
 * - MERGEABLE / 无冲突：退出码 0，放行进入 wait-ci；
 * - UNKNOWN：GitHub 仍在计算，按 `--unknown-retries` / `--unknown-delay-ms`
 *   有界重试，超过次数仍未知时按不可合并处理（宁停不等）；
 * - 查不到 PR / gh 不可用：退出码 2，工作流按失败转人工。
 *
 * 环境变量：
 *   CEZ_PR_NUMBER            PR 编号（缺省时尝试 `gh pr view` 当前分支）
 *   CEZ_GITHUB_REPO          owner/repo，限定查询目标仓库
 *   PR_MERGEABLE_UNKNOWN_RETRIES   UNKNOWN 重试次数（默认 5）
 *   PR_MERGEABLE_UNKNOWN_DELAY_MS  UNKNOWN 重试间隔毫秒（默认 5000，测试可注入 0）
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export const EXIT_CONFLICT = 1;
export const EXIT_ERROR = 2;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function classifyMergeable(mergeable) {
  const value = String(mergeable ?? '').trim().toUpperCase();
  if (value === 'CONFLICTING') return 'conflicting';
  if (value === 'MERGEABLE') return 'mergeable';
  if (value === 'UNKNOWN' || value === '') return 'unknown';
  return 'unknown';
}

function fetchPrMergeable({ number, repo, cwd }) {
  // 测试注入：直接给出 JSON 文件路径，绕过 gh（单元测试无法可靠模拟 .cmd 查找）
  const fixture = process.env.GH_MERGEABLE_FIXTURE;
  if (fixture) {
    return JSON.parse(readFileSync(fixture, 'utf8'));
  }
  const args = number
    ? ['pr', 'view', String(number), '--json', 'number,mergeable,headRefOid,baseRefName']
    : ['pr', 'view', '--json', 'number,mergeable,headRefOid,baseRefName'];
  if (repo) args.push('--repo', repo);
  const raw = execFileSync('gh', args, { encoding: 'utf8', cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  return JSON.parse(raw);
}

export async function checkPrMergeable({
  number = process.env.CEZ_PR_NUMBER,
  repo = process.env.CEZ_GITHUB_REPO,
  cwd = process.cwd(),
  unknownRetries = Number(process.env.PR_MERGEABLE_UNKNOWN_RETRIES ?? 5),
  unknownDelayMs = Number(process.env.PR_MERGEABLE_UNKNOWN_DELAY_MS ?? 5000),
  log = console.log,
} = {}) {
  let pr;
  try {
    pr = fetchPrMergeable({ number, repo, cwd });
  } catch (err) {
    log(`无法读取 PR 状态：${err instanceof Error ? err.message : String(err)}`);
    return { status: 'error', exitCode: EXIT_ERROR };
  }

  let attempts = 0;
  for (;;) {
    const kind = classifyMergeable(pr.mergeable);
    if (kind === 'mergeable') {
      log(`PR #${pr.number} 可合并（base: ${pr.baseRefName ?? '?'}），放行 wait-ci`);
      return { status: 'mergeable', exitCode: 0, pr };
    }
    if (kind === 'conflicting') {
      log(`PR #${pr.number} 与 ${pr.baseRefName ?? 'base'} 存在合并冲突（CONFLICTING）：`);
      log('GitHub 不为冲突 PR 生成 merge ref，CI 不会启动，wait-ci 只会盲等。');
      log('请先解决冲突（rebase/merge 最新 main）再继续。');
      return { status: 'conflicting', exitCode: EXIT_CONFLICT, pr };
    }
    attempts += 1;
    if (attempts > unknownRetries) {
      log(`PR #${pr.number} 的 mergeable 状态在 ${unknownRetries} 次重试后仍为 UNKNOWN，按不可合并处理并转人工。`);
      return { status: 'unknown', exitCode: EXIT_CONFLICT, pr };
    }
    log(`PR #${pr.number} mergeable=UNKNOWN，${unknownDelayMs}ms 后重试（${attempts}/${unknownRetries}）`);
    await sleep(unknownDelayMs);
    try {
      pr = fetchPrMergeable({ number: pr.number ?? number, repo, cwd });
    } catch (err) {
      log(`重试读取 PR 状态失败：${err instanceof Error ? err.message : String(err)}`);
      return { status: 'error', exitCode: EXIT_ERROR };
    }
  }
}

async function main() {
  const result = await checkPrMergeable();
  process.exit(result.exitCode);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href) {
  main().catch((err) => {
    console.error(`mergeability 检查失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(EXIT_ERROR);
  });
}
