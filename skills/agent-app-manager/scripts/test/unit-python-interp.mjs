#!/usr/bin/env node
// 单元测试：Linux pidfd 解释器选择（lib/python.mjs）。
// 覆盖：候选顺序（PATH 上的 python3 → python3.<minor> 最高版本 → python）、只接受 3.9+、
// 低版本跳过并继续找、缺少 pidfd API 时继续找、错误信息列出尝试过的解释器与实际原因。
// POSIX 上用临时目录造 PATH，真实复现「PATH 上只有 python3.11、没有 python3」的场景
// （实测 CentOS 7：只有 /root/.local/bin/python3.11，/usr/bin/python 是 2.7）。
// 用法：node scripts/test/unit-python-interp.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { isWindows } from './platform.mjs';
import {
  pythonInterpreterCandidates, probePython, selectPidfdInterpreter, probePidfdSupport,
  clearPythonProbeCache, versionSupported, PYTHON_MIN_MINOR,
} from '../lib/python.mjs';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-unit-python-'));
let seq = 0;
// 每个用例独立目录：probePython 按绝对路径缓存，避免用例间串味。
const newDir = () => {
  const dir = path.join(base, `d${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
// Windows 侧候选名带 .exe；POSIX 需要可执行位（真实候选判定含 X_OK）。
const exeName = (name) => (isWindows ? `${name}.exe` : name);
const makeExe = (dir, name, versionLine) => {
  const file = path.join(dir, exeName(name));
  if (isWindows) fs.writeFileSync(file, '');
  else {
    fs.writeFileSync(file, `#!/bin/sh\necho "${versionLine}"\n`);
    fs.chmodSync(file, 0o755);
  }
  return file;
};
const PATH_OF = (dirs) => dirs.join(path.delimiter);
// 注入式探测：按映像基名返回固定版本行，不依赖本机真实解释器。
const fakeSpawn = (versions) => (exe) => {
  const name = path.basename(exe).replace(/\.exe$/i, '');
  const line = versions[name];
  return line == null
    ? { error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) }
    : { status: 0, stdout: `${line}\n`, stderr: '' };
};

let failed = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}: ${e.message}`); }
};

try {
  check('候选顺序：python3 → python3.<minor> 最高版本 → python', () => {
    const a = newDir();
    const b = newDir();
    const p3 = makeExe(a, 'python3', '3.6.8 1');
    makeExe(a, 'python3.9', '3.9.18 1');
    const p311 = makeExe(b, 'python3.11', '3.11.9 1');
    const p312 = makeExe(b, 'python3.12', '3.12.1 1');
    const py = makeExe(a, 'python', '2.7.5 1');
    const cands = pythonInterpreterCandidates({ env: { PATH: PATH_OF([a, b]) } });
    assert.deepEqual(cands.map((c) => c.source), ['python3', 'python3.12', 'python3.11', 'python3.9', 'python'],
      `候选顺序不符：${cands.map((c) => c.source).join(',')}`);
    assert.deepEqual(cands.map((c) => c.exe), [p3, p312, p311, path.join(a, exeName('python3.9')), py]);
  });

  check('候选去重：同一真实文件在多个 PATH 目录只出现一次', () => {
    const a = newDir();
    const real = makeExe(a, 'python3', '3.11.9 1');
    const linkDir = newDir();
    const link = path.join(linkDir, exeName('python3'));
    try { fs.symlinkSync(real, link); } catch { return; } // Windows 无权限时跳过该断言
    const cands = pythonInterpreterCandidates({ env: { PATH: PATH_OF([a, linkDir]) } });
    assert.equal(cands.filter((c) => c.source === 'python3').length, 1, JSON.stringify(cands));
  });

  check('不可执行文件不算候选（POSIX X_OK）', () => {
    const a = newDir();
    const file = path.join(a, exeName('python3'));
    fs.writeFileSync(file, '#!/bin/sh\necho "3.11.9 1"\n');
    if (!isWindows) fs.chmodSync(file, 0o644);
    const cands = pythonInterpreterCandidates({ env: { PATH: PATH_OF([a]) } });
    if (isWindows) assert.equal(cands.length, 1, 'Windows 只看文件存在');
    else assert.equal(cands.length, 0, `不可执行文件不应成为候选：${JSON.stringify(cands)}`);
  });

  check('选择：python3 是 3.6 时跳过，取最高版本 python3.12', () => {
    const a = newDir();
    const b = newDir();
    makeExe(a, 'python3', '3.6.8 1');
    makeExe(a, 'python3.9', '3.9.18 1');
    makeExe(b, 'python3.11', '3.11.9 1');
    const p312 = makeExe(b, 'python3.12', '3.12.1 1');
    makeExe(a, 'python', '2.7.5 1');
    const r = selectPidfdInterpreter({
      env: { PATH: PATH_OF([a, b]) },
      spawn: fakeSpawn({ python3: '3.6.8 1', 'python3.9': '3.9.18 1', 'python3.11': '3.11.9 1', 'python3.12': '3.12.1 1', python: '2.7.5 1' }),
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.exe, p312);
    assert.equal(r.version, '3.12.1');
    const low = r.tried.find((t) => t.exe === path.join(a, exeName('python3')));
    assert(low, `低版本 python3 应记入 tried：${JSON.stringify(r.tried)}`);
    assert.match(low.reason, /3\.6\.8/);
    assert.match(low.reason, /低于 3\.9/);
  });

  check('选择：3.9+ 但缺 pidfd API 时跳过并继续找下一个', () => {
    const a = newDir();
    const b = newDir();
    makeExe(a, 'python3.12', '3.12.1 0');
    const p311 = makeExe(b, 'python3.11', '3.11.9 1');
    const r = selectPidfdInterpreter({
      env: { PATH: PATH_OF([a, b]) },
      spawn: fakeSpawn({ 'python3.12': '3.12.1 0', 'python3.11': '3.11.9 1' }),
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.exe, p311);
    const skipped = r.tried.find((t) => t.version === '3.12.1');
    assert(skipped, `缺 pidfd 的解释器应记入 tried：${JSON.stringify(r.tried)}`);
    assert.match(skipped.reason, /pidfd/);
  });

  check('选择：只有 2.7/3.6 时失败，错误列出每个解释器与原因', () => {
    const a = newDir();
    const p3 = makeExe(a, 'python3', '3.6.8 1');
    const py = makeExe(a, 'python', '2.7.5 1');
    const r = selectPidfdInterpreter({
      env: { PATH: PATH_OF([a]) },
      spawn: fakeSpawn({ python3: '3.6.8 1', python: '2.7.5 1' }),
    });
    assert.equal(r.ok, false);
    assert.equal(r.exe, null);
    assert.match(r.error, /3\.9/, r.error);
    assert(r.error.includes(p3), `错误信息缺少尝试过的解释器路径：${r.error}`);
    assert(r.error.includes(py), `错误信息缺少尝试过的解释器路径：${r.error}`);
    assert.match(r.error, /2\.7\.5/, r.error);
    assert.equal(r.tried.length, 2);
  });

  check('选择：PATH 为空时给出明确原因（不是「未找到 python3/python」含糊结论）', () => {
    const r = selectPidfdInterpreter({ env: { PATH: '' }, spawn: fakeSpawn({}) });
    assert.equal(r.ok, false);
    assert.match(r.error, /PATH/, r.error);
    assert.deepEqual(r.tried, []);
  });

  check('版本门槛：3.9 起可用，3.8 不可用', () => {
    assert.equal(versionSupported({ major: 3, minor: 9, patch: 0, version: '3.9.0', pidfd: true }), true);
    assert.equal(versionSupported({ major: 3, minor: 8, patch: 10, version: '3.8.10', pidfd: true }), false);
    assert.equal(versionSupported({ major: 2, minor: 7, patch: 5, version: '2.7.5', pidfd: true }), false);
    assert.equal(versionSupported({ major: 4, minor: 0, patch: 0, version: '4.0.0', pidfd: true }), true);
    assert.equal(PYTHON_MIN_MINOR, 9);
  });

  check('probePython 结果按路径缓存（同一解释器不重复 spawn）', () => {
    clearPythonProbeCache();
    const a = newDir();
    const exe = makeExe(a, 'python3.11', '3.11.9 1');
    let calls = 0;
    const spawn = (file) => { calls++; return { status: 0, stdout: '3.11.9 1\n', stderr: '' }; };
    const first = probePython(exe, { spawn });
    const second = probePython(exe, { spawn });
    assert.equal(first.version, '3.11.9');
    assert.deepEqual(second, first);
    assert.equal(calls, 1, `重复探测了 ${calls} 次`);
    clearPythonProbeCache();
  });

  // POSIX 真实 PATH 场景：伪造解释器是 #!/bin/sh 脚本（忽略 -c 参数直接输出探测行），
  // 因此这里验证的是真实 spawn 路径（候选枚举 + X_OK + 版本解析），不依赖本机 python。
  if (!isWindows) {
    check('POSIX 真实 PATH：只有 python3.11（没有 python3）也能选中', () => {
      clearPythonProbeCache();
      const dir = newDir();
      const p311 = makeExe(dir, 'python3.11', '3.11.9 1');
      const cands = pythonInterpreterCandidates({ env: { PATH: dir } });
      assert.deepEqual(cands.map((c) => c.source), ['python3.11'], JSON.stringify(cands));
      const r = selectPidfdInterpreter({ env: { PATH: dir } });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.exe, p311);
      assert.equal(r.version, '3.11.9');
      assert.equal(r.pidfd, true);
    });

    check('POSIX 真实 PATH：低版本 python3.8 被跳过且原因写明 3.9（不误选）', () => {
      clearPythonProbeCache();
      const lowDir = newDir();
      const p38 = makeExe(lowDir, 'python3.8', '3.8.10 1');
      const only = selectPidfdInterpreter({ env: { PATH: lowDir } });
      assert.equal(only.ok, false, JSON.stringify(only));
      assert.equal(only.tried.length, 1, JSON.stringify(only.tried));
      assert.equal(only.tried[0].exe, p38);
      assert.equal(only.tried[0].version, '3.8.10');
      assert.match(only.tried[0].reason, /低于 3\.9/);
      assert(only.error.includes(p38), only.error);
    });

    check('POSIX 真实 PATH：3.8 与 3.11 共存时选中 3.11（按最高可用版本）', () => {
      clearPythonProbeCache();
      const dir = newDir();
      makeExe(dir, 'python3.8', '3.8.10 1');
      const p311 = makeExe(dir, 'python3.11', '3.11.9 1');
      const r = selectPidfdInterpreter({ env: { PATH: dir } });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.exe, p311);
      assert.equal(r.version, '3.11.9');
    });

    check('POSIX 真实 PATH：只有 python（2.7 风格）时明确失败，不误报成功', () => {
      clearPythonProbeCache();
      const dir = newDir();
      const py = makeExe(dir, 'python', '2.7.5 1');
      const r = selectPidfdInterpreter({ env: { PATH: dir } });
      assert.equal(r.ok, false, JSON.stringify(r));
      assert(r.error.includes(py), r.error);
      assert.match(r.error, /2\.7\.5/);
    });

    check('POSIX 真实 PATH：probePidfdSupport 输出实际选中的路径与版本', () => {
      clearPythonProbeCache();
      const dir = newDir();
      const p311 = makeExe(dir, 'python3.11', '3.11.9 1');
      const r = probePidfdSupport({ env: { PATH: dir } });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.exe, p311);
      assert.equal(r.version, '3.11.9');
    });
  } else {
    console.log('  skip POSIX 真实 PATH 场景（Windows 无 #!/bin/sh 伪造解释器）');
  }
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

if (failed) { console.error(`\n${failed} 项失败`); process.exit(1); }
console.log('\nunit python interp ok');
