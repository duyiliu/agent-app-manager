/**
 * unit-unattended-pr-mergeable：mergeability 检查脚本的分类与重试逻辑。
 *
 * 覆盖 #250 的核心诉求：CONFLICTING 必须立刻失败转人工，MERGEABLE 放行，
 * UNKNOWN 有界重试后按不可合并处理（宁停不等）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'unattended-pr-mergeable.mjs');

const { classifyMergeable, EXIT_CONFLICT, EXIT_ERROR } = await import(`file://${SCRIPT.replace(/\\/g, '/')}`);

// 1. 分类：三种状态精确映射
assert.equal(classifyMergeable('CONFLICTING'), 'conflicting');
assert.equal(classifyMergeable('MERGEABLE'), 'mergeable');
assert.equal(classifyMergeable('UNKNOWN'), 'unknown');
assert.equal(classifyMergeable('unknown'), 'unknown', '大小写不敏感');
assert.equal(classifyMergeable(null), 'unknown');
assert.equal(classifyMergeable(undefined), 'unknown');
assert.equal(classifyMergeable(''), 'unknown');

// 2. 退出码常量稳定（workflow 依赖退出码分流）
assert.equal(EXIT_CONFLICT, 1);
assert.equal(EXIT_ERROR, 2);

// 3. 端到端：用 GH_MERGEABLE_FIXTURE 注入 gh 响应，验证 CONFLICTING 立即失败
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aam-prmergeable-'));
const fixturePath = path.join(tmp, 'gh-payload.json');

function writeGh(payload) {
  fs.writeFileSync(fixturePath, JSON.stringify(payload));
}

function runScript(env = {}) {
  try {
    const out = execFileSync(process.execPath, [SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CEZ_PR_NUMBER: '249',
        CEZ_GITHUB_REPO: 'duyiliu/agent-app-manager',
        PR_MERGEABLE_UNKNOWN_DELAY_MS: '0',
        GH_MERGEABLE_FIXTURE: fixturePath,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (err) {
    return { code: err.status, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

// 3a. CONFLICTING → 退出码 1，输出含冲突提示
writeGh({ number: 249, mergeable: 'CONFLICTING', headRefOid: 'abc', baseRefName: 'main' });
let r = runScript();
assert.equal(r.code, EXIT_CONFLICT, `CONFLICTING 应退出 1，实际 ${r.code}：${r.out}`);
assert.match(r.out, /CONFLICTING/, '输出应指出冲突状态');
assert.match(r.out, /CI 不会启动/, '输出应说明 CI 不启动的原因');

// 3b. MERGEABLE → 退出码 0
writeGh({ number: 249, mergeable: 'MERGEABLE', headRefOid: 'abc', baseRefName: 'main' });
r = runScript();
assert.equal(r.code, 0, `MERGEABLE 应退出 0，实际 ${r.code}：${r.out}`);

// 3c. UNKNOWN 持续 → 有界重试后按不可合并退出 1
writeGh({ number: 249, mergeable: 'UNKNOWN', headRefOid: 'abc', baseRefName: 'main' });
r = runScript({ PR_MERGEABLE_UNKNOWN_RETRIES: '2' });
assert.equal(r.code, EXIT_CONFLICT, `持续 UNKNOWN 应退出 1，实际 ${r.code}：${r.out}`);
assert.match(r.out, /UNKNOWN/, '输出应提及 UNKNOWN');

// 3d. gh 不可用（无 fixture 注入且 PATH 清空）→ 退出码 2
r = runScript({ GH_MERGEABLE_FIXTURE: '', PATH: tmp });
assert.equal(r.code, EXIT_ERROR, `gh 不可用应退出 2，实际 ${r.code}：${r.out}`);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('unit-unattended-pr-mergeable 通过');
