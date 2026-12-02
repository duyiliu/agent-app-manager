#!/usr/bin/env node
/**
 * 无人值守流水线的「草稿 PR 可合并性」守卫（#250 / AAM-Q9）。
 *
 * 背景：GitHub 对存在 merge 冲突的 PR 不生成 merge ref，`pull_request` 类工作流
 * 因此不会启动。流水线若直接进入 `github.wait-ci`，只能盲等 30 分钟超时，期间
 * fix 节点拿不到任何 CI 信号，容易凭本地结果扩大改动范围。
 *
 * 位置：`push.done` 之后、`wait-ci` 之前。退出码 0 = 可继续等 CI；
 * 非 0 = 立即走 blocked 交人工，不空等。
 *
 * 判定：
 * - MERGEABLE            → 通过；
 * - CONFLICTING          → 失败（先同步 base 再重新触发）；
 * - UNKNOWN              → GitHub 异步计算中，有界轮询后仍未知则失败（不赌运气）；
 * - 无 PR / PR 已非 OPEN → 失败（pipeline 状态异常，交人工）。
 *
 * GitHub 首次查询常返回 UNKNOWN（它按需计算合并状态），所以默认轮询
 * 6 次 × 5 秒；CI 里 `gh` 走与 auto-merge-gate 相同的 WSL/盘符兜底环境。
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DEFAULT_POLL_MS = 5000;
const DEFAULT_ATTEMPTS = 6;

/**
 * Cezar 的 check 节点经 `bash -lc`（本机为 WSL bash）执行；Windows git 创建的
 * worktree 在 WSL 侧记录的是盘符路径，git 无法解析。与 auto-merge-gate.mjs
 * 同一兜底：把 GIT_DIR / GIT_WORK_TREE 指向真实路径。
 */
function gitEnv(cwd) {
  const env = { ...process.env };
  if (process.platform !== 'win32' && /^\/mnt\/[a-z]\//i.test(cwd)) {
    const wt = cwd.replace(/\/+$/, '');
    const m = wt.match(/^(.*)[\\/]\.ai[\\/]cezar[\\/]worktrees[\\/]([^\\/]+)$/);
    if (m) {
      const repoRootPosix = m[1].replace(/\\/g, '/');
      const gitDir = `${repoRootPosix}/.git/worktrees/${m[2]}`;
      if (existsSync(gitDir)) {
        env.GIT_DIR = gitDir;
        env.GIT_WORK_TREE = wt;
      }
    }
  }
  return env;
}

/** 纯判定：输入 gh 返回的 PR 状态，输出 pass / fail / unknown。 */
export function decideMergeability(pr) {
  if (!pr || pr.number == null) {
    return { verdict: 'fail', reason: '当前分支没有关联的 PR' };
  }
  if (pr.state && pr.state !== 'OPEN') {
    return { verdict: 'fail', reason: `PR #${pr.number} 状态为 ${pr.state}` };
  }
  if (pr.mergeable === 'MERGEABLE') return { verdict: 'pass' };
  if (pr.mergeable === 'CONFLICTING') {
    return {
      verdict: 'fail',
      reason: `PR #${pr.number} 与 base 冲突（CONFLICTING）：有冲突的 PR 不会触发 CI，`
        + '请先同步 base 解决冲突，再重新触发流水线',
    };
  }
  return { verdict: 'unknown', reason: `PR #${pr.number} 合并状态未定（${pr.mergeable ?? '空'}）` };
}

function readPrState(cwd) {
  try {
    const raw = execFileSync(
      'gh',
      ['pr', 'view', '--json', 'number,state,mergeable,mergeStateStatus', '--jq', '.'],
      { cwd, encoding: 'utf8', env: gitEnv(cwd), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return JSON.parse(raw);
  } catch (err) {
    // 分支没有关联 PR 时 gh 以非零退出：交给纯判定给出可读原因，不吞掉其他错误。
    if (/no pull requests found/i.test(String(err?.stderr ?? err?.message ?? ''))) return null;
    throw err;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const pollMs = Number(process.env.CEZ_GUARD_POLL_MS ?? DEFAULT_POLL_MS);
  const attempts = Number(process.env.CEZ_GUARD_ATTEMPTS ?? DEFAULT_ATTEMPTS);
  let last;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(pollMs);
    last = decideMergeability(readPrState(process.cwd()));
    if (last.verdict !== 'unknown') break;
  }
  if (last.verdict === 'pass') {
    process.stdout.write('PR 可合并（MERGEABLE），继续等待 CI。\n');
    return;
  }
  process.stderr.write(`${last.reason}\n`);
  process.exit(1);
}

// 入口守卫必须用 pathToFileURL：手拼 `file://` 会把 `#` 当 fragment、`%` 当转义起点，
// 与 import.meta.url 的百分号编码形式不相等，脚本于是静默不执行、退出码 0（AAM-Q13 / #255）。
// 对守卫脚本而言这就是 fail-open——workflow 把「没执行」当成「可合并」，继续盲等 CI。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`PR 可合并性守卫执行失败：${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
