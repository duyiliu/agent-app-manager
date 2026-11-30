// Linux 受管终止/等待依赖随 Skill 分发的 Python pidfd helper（scripts/linux/pidfd-terminate.py）。
// 解释器选择顺序：PATH 上的 python3 → PATH 上 python3.<minor> 中可用的最高版本 → python。
// 只接受 3.9+（os.pidfd_open / signal.pidfd_send_signal 自 3.9 起提供）：低版本跳过并继续找，
// 绝不靠 python 兜底到 2.x 后误报成功。实测 CentOS 7 只有 /root/.local/bin/python3.11 而没有
// python3、/usr/bin/python 又是 2.7，只认 python3/python 会把可用环境判成 PIDFD_UNAVAILABLE。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// 3.9 是 os.pidfd_open / signal.pidfd_send_signal 的最早版本。
export const PYTHON_MIN_MINOR = 9;

// 探测脚本：一次输出 "主.次.修 pidfdApi"。只查 API 是否存在，不实际调用 pidfd_open——
// 内核不支持 pidfd 与解释器版本不足是两种原因，由 helper 的 pidfdUnsupported 单独区分。
const PROBE_SCRIPT = 'import os,signal,sys;print("%d.%d.%d %d" % (sys.version_info[0], sys.version_info[1], sys.version_info[2], int(hasattr(os,"pidfd_open") and hasattr(signal,"pidfd_send_signal"))))';

// 版本合格后的内核能力冒烟：pidfd_open 自身进程并发 0 号信号（不终止任何进程）。
const PIDFD_SMOKE_SCRIPT = 'import os,signal;fd=os.pidfd_open(os.getpid());signal.pidfd_send_signal(fd,0);os.close(fd);print("ok")';

const isWindows = process.platform === 'win32';
// Windows 的解释器文件名带 .exe；Linux 为无扩展名。
const VERSIONED_RE = isWindows ? /^python3\.(\d+)\.exe$/i : /^python3\.(\d+)$/;
// 可执行普通文件判定：Windows 只看 .exe 存在（X_OK 在 Windows 无意义），
// Linux 额外要求可执行位——不可执行的同名文件不是候选。
function isExecutableFile(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!isWindows) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// 同一解释器可能在 PATH 里出现多次（软链/重复目录）：按真实路径去重，保留首次出现顺序。
function dedupeKey(file) {
  try { return fs.realpathSync.native(file); } catch { return path.resolve(file); }
}

const exeNames = (base) => (isWindows ? [`${base}.exe`, base] : [base]);

function findInDir(dir, base) {
  for (const name of exeNames(base)) {
    const file = path.join(dir, name);
    if (isExecutableFile(file)) return file;
  }
  return null;
}

function listDir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

// 候选解释器（按尝试顺序，已去重）。PATH 为空或目录不可读时返回空数组，
// 由调用方给出「PATH 上没有可用的 python3/python3.x/python」的明确原因。
export function pythonInterpreterCandidates({ env = process.env } = {}) {
  const dirs = String(env?.PATH ?? '').split(path.delimiter).filter(Boolean);
  const out = [];
  const seen = new Set();
  const add = (file, source) => {
    if (!file) return;
    const key = dedupeKey(file);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ exe: file, source });
  };
  // 1) PATH 上的 python3（多个 PATH 目录的都保留，按 PATH 顺序）
  for (const dir of dirs) add(findInDir(dir, 'python3'), 'python3');
  // 2) python3.<minor>：取可用最高版本（同版本按 PATH 顺序）
  const versioned = [];
  for (const dir of dirs) {
    for (const name of listDir(dir)) {
      const m = VERSIONED_RE.exec(name);
      if (!m) continue;
      const minor = Number(m[1]);
      if (!Number.isInteger(minor) || minor < 0) continue;
      const file = path.join(dir, name);
      if (isExecutableFile(file)) versioned.push({ minor, file, source: `python3.${minor}` });
    }
  }
  versioned.sort((a, b) => b.minor - a.minor);
  for (const v of versioned) add(v.file, v.source);
  // 3) python（兜底候选；2.x 会在探测阶段被跳过，不会误报成功）
  for (const dir of dirs) add(findInDir(dir, 'python'), 'python');
  return out;
}

const probeCache = new Map();

// 清空探测缓存（测试与 doctor 复探用）。
export function clearPythonProbeCache() {
  probeCache.clear();
}

// 探测单个解释器的版本与 pidfd API 可用性。spawn 可注入（测试用假探测，避免依赖真解释器）。
// 返回 {exe, version, major, minor, patch, pidfd} 或 {exe, error}。
export function probePython(exe, { spawn = spawnSync, cache = true } = {}) {
  const key = `${exe}`;
  if (cache && probeCache.has(key)) return probeCache.get(key);
  const remember = (value) => { if (cache) probeCache.set(key, value); return value; };
  const r = spawn(exe, ['-c', PROBE_SCRIPT], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  if (r.error) {
    return remember({ exe, error: r.error.code === 'ENOENT' ? '无法执行（ENOENT）' : `无法执行：${r.error.message}` });
  }
  if (r.status !== 0) {
    return remember({ exe, error: `探测退出码 ${r.status}：${String(r.stderr ?? '').trim().slice(0, 160) || '无输出'}` });
  }
  const text = String(r.stdout ?? '').trim();
  const m = /^(\d+)\.(\d+)\.(\d+)\s+([01])$/.exec(text);
  if (!m) return remember({ exe, error: `无法解析版本输出：${text.slice(0, 160) || '空输出'}` });
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return remember({ exe, version: `${major}.${minor}.${patch}`, major, minor, patch, pidfd: m[4] === '1' });
}

// 版本门槛：只认 3.9+（更低版本即使有 pidfd 名字也不采用，行为与 helper 的 API 要求一致）。
export function versionSupported(probe) {
  if (!probe || probe.error) return false;
  return probe.major > 3 || (probe.major === 3 && probe.minor >= PYTHON_MIN_MINOR);
}

function skipReason(probe) {
  if (probe.error) return probe.error;
  if (!versionSupported(probe)) return `版本 ${probe.version} 低于 3.${PYTHON_MIN_MINOR}`;
  if (!probe.pidfd) return `版本 ${probe.version} 缺少 pidfd API（os.pidfd_open / signal.pidfd_send_signal）`;
  return '不可用';
}

// 选择实际使用的 pidfd 解释器：按候选顺序探测，第一个 3.9+ 且带 pidfd API 的解释器胜出。
// 返回 {ok, exe, version, pidfd, tried:[{exe,version?,reason}]}；失败时 error 列出全部尝试与原因。
export function selectPidfdInterpreter({ env = process.env, spawn = spawnSync } = {}) {
  const tried = [];
  const candidates = pythonInterpreterCandidates({ env });
  for (const cand of candidates) {
    const probe = probePython(cand.exe, { spawn });
    if (!versionSupported(probe) || !probe.pidfd) {
      tried.push({ exe: cand.exe, ...(probe.version ? { version: probe.version } : {}), reason: skipReason(probe) });
      continue;
    }
    return { ok: true, exe: cand.exe, version: probe.version, pidfd: true, tried };
  }
  return { ok: false, exe: null, version: null, pidfd: null, tried, error: describeTried(tried, candidates.length) };
}

// 错误文案：写出最终尝试过的解释器与实际原因，便于直接定位（含 PATH 一个候选都没有的情况）。
export function describeTried(tried, candidateCount) {
  if (!candidateCount) return 'PATH 上未找到 python3 / python3.<minor> / python（可用 PATH 为空或目录不可读）';
  return tried.map((t) => `${t.exe}${t.version ? `（${t.version}）` : ''}：${t.reason}`).join('；');
}

// doctor 用的完整能力探测：选中解释器后真正调用一次 pidfd_open（只发 0 号信号，不终止进程），
// 这样「解释器版本够但内核不支持 pidfd」也会在 doctor 里如实报告。
export function probePidfdSupport({ env = process.env, spawn = spawnSync } = {}) {
  const tried = [];
  const candidates = pythonInterpreterCandidates({ env });
  for (const cand of candidates) {
    const probe = probePython(cand.exe, { spawn });
    if (!versionSupported(probe) || !probe.pidfd) {
      tried.push({ exe: cand.exe, ...(probe.version ? { version: probe.version } : {}), reason: skipReason(probe) });
      continue;
    }
    const r = spawn(cand.exe, ['-c', PIDFD_SMOKE_SCRIPT], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    if (r.error) {
      tried.push({ exe: cand.exe, version: probe.version, reason: `无法执行：${r.error.message}` });
      continue;
    }
    if (r.status !== 0) {
      tried.push({ exe: cand.exe, version: probe.version, reason: `pidfd 不可用：${String(r.stderr ?? '').trim().slice(0, 160) || `退出码 ${r.status}`}` });
      continue;
    }
    return { ok: true, exe: cand.exe, version: probe.version, pidfd: true, tried };
  }
  return { ok: false, exe: null, version: null, pidfd: null, tried, error: describeTried(tried, candidates.length) };
}
