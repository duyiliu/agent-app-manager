// 测试辅助：平台探测、可执行文件查找与进程树清理。
// 产品代码不依赖本文件；仅用于让冒烟测试在 Windows / Linux 上一致运行。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { spawnPwsh, psProc, listDescendants as probeDescendants } from '../lib/probe.mjs';
import { probePidfdSupport } from '../lib/python.mjs';

export const isWindows = process.platform === 'win32';
export const isLinux = process.platform === 'linux';

// Windows 需要 pwsh 7；Linux 需要 /proc 与可用的 Python pidfd API。
export function hasProcessProbe() {
  if (isWindows) {
    // 与产品同口径：PATH 命中 WindowsApps 别名（EPERM）时回退常见安装路径。
    const r = spawnPwsh(['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { encoding: 'utf8', timeout: 30000, windowsHide: true });
    return !r.error && r.status === 0;
  }
  if (isLinux) {
    try { fs.accessSync('/proc/self/stat', fs.constants.R_OK); } catch { return false; }
    // 与产品同一解释器选择口径（python3 → python3.<minor> 最高版本 → python，只接受 3.9+）：
    // 只认 python3/python 会把「只有版本化解释器」的机器（如只有 /root/.local/bin/python3.11）
    // 误判为无探针而整批跳过，反而掩盖真实的 pidfd 能力。
    return probePidfdSupport().ok;
  }
  return false;
}

// 跨平台查找可执行文件：Windows 用 where，Linux 按 PATH 顺序找可执行普通文件。
export function findExecutable(name) {
  if (isWindows) {
    const r = spawnSync('where', [name], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    if (r.status !== 0) return null;
    return r.stdout.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] ?? null;
  }
  for (const dir of String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const cand = path.join(dir, name);
    try {
      if (!fs.statSync(cand).isFile()) continue;
      fs.accessSync(cand, fs.constants.X_OK);
      return cand;
    } catch { /* 下一个 PATH 目录 */ }
  }
  return null;
}

// 枚举某 pid 的当前直接子进程：Windows 用 CIM，Linux 用 /proc 的 ppid 字段。
export function childrenOf(pid) {
  if (isWindows) {
    return probeDescendants(pid).map(row => row.pid);
  }
  let names;
  try { names = fs.readdirSync('/proc'); } catch { return []; }
  const kids = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let raw;
    try { raw = fs.readFileSync(`/proc/${name}/stat`, 'utf8'); } catch { continue; }
    const close = raw.lastIndexOf(')');
    if (close < 0) continue;
    const fields = raw.slice(close + 2).trim().split(/\s+/);
    if (Number.parseInt(fields[1], 10) === pid) kids.push(Number(name));
  }
  return kids;
}

// 枚举当时仍在的全部子孙（含多级）；父已死时 Windows 仍保留旧 ppid，Linux 用 /proc。
export function listDescendants(pid) {
  const out = [];
  const seen = new Set();
  const queue = [pid];
  while (queue.length) {
    const cur = queue.shift();
    for (const child of childrenOf(cur)) {
      if (seen.has(child)) continue;
      seen.add(child);
      out.push(child);
      queue.push(child);
    }
  }
  return out;
}

// 按命令行/参数匹配进程（用于断言“本轮启动的进程都已退出”）。
// ownerToken：只保留命令行（自身或任一祖先）含该 token 的进程。冒烟测试必须传本次
// 临时目录的随机名——宿主机上同时跑着别的 cezar 任务（甚至同一测试的另一个 worktree）
// 时，仅按 two.js / setInterval 这类通用词匹配会把别人的进程算成本轮残留（#246 同源）。
export function findProcesses(pattern, { ownerToken } = {}) {
  const re = new RegExp(pattern, isWindows ? 'i' : '');
  const rows = isWindows ? listWindowsProcessRows() : listPosixProcessRows();
  if (!rows.length) return [];
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const token = ownerToken ? String(ownerToken).toLowerCase() : null;
  const ownedByToken = (pid) => {
    if (!token) return true;
    const seen = new Set();
    let cur = pid;
    for (let depth = 0; depth < 64 && Number.isInteger(cur) && cur > 0 && !seen.has(cur); depth++) {
      seen.add(cur);
      const row = byPid.get(cur);
      if (!row) return false;
      if (String(row.cmd ?? '').toLowerCase().includes(token)) return true;
      cur = row.ppid;
    }
    return false;
  };
  return rows
    .filter((row) => {
      if (row.pid === process.pid) return false;
      if (String(row.cmd ?? '').includes('Get-CimInstance')) return false;
      return re.test(row.cmd ?? '');
    })
    .filter((row) => ownedByToken(row.pid))
    .map((row) => row.pid);
}

// pid → { pid, ppid, cmd } 全表快照；用同一份快照做匹配与祖先归属判定，避免
// “先查祖先再查进程”两次快照之间的 PID 复用竞态。
function listWindowsProcessRows() {
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'],
    { encoding: 'utf8', timeout: 30000, windowsHide: true });
  if (r.status !== 0 || !r.stdout || !r.stdout.trim()) return [];
  let parsed;
  try { parsed = JSON.parse(r.stdout); } catch { return []; }
  return (Array.isArray(parsed) ? parsed : [parsed]).map((p) => ({
    pid: Number(p.ProcessId), ppid: Number(p.ParentProcessId), cmd: p.CommandLine ?? '',
  })).filter((p) => Number.isInteger(p.pid) && p.pid > 0);
}

function listPosixProcessRows() {
  const r = spawnSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0 || !r.stdout) return [];
  return r.stdout.trim().split('\n').map((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) return null;
    return { pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] };
  }).filter(Boolean);
}

// 测试兜底清理：Windows 结束整棵树，Linux 先尝试进程组再退化为单进程。
// 返回是否成功：清理失败必须由调用方显式报告（不得静默，#46）。
export function killTree(pid, testRoot) {
  if (!pid) return false;
  if (isWindows) {
    if (!testRoot || !Number.isInteger(pid) || pid <= 0) return false;
    const identity = psProc('capture', { id: pid });
    if (identity.result !== 'ok') return false;
    const rows = [{ pid, ...identity }, ...probeDescendants(pid)];
    // 候选证据不代表归属：根或其后代的命令行/映像绝对路径任一明确落在本次临时目录内，
    // 才允许兜底清理。cmd 包装进程命令行是相对路径（.\app.exe）且映像属系统目录，
    // 只能靠后代归属反推；相对命令行的 exe 映像绝对路径仍可自证。
    // TEMP 可能是 8.3 短名（ZHANGQ~1）而进程映像/命令行用长名，Get-Item.FullName 展开长名；
    // realpath 可能返回 \\?\ 扩展前缀，比对前先剥掉。
    const stripPrefix = (v) => String(v).replace(/^\\\\\?\\(UNC\\)?/i, (m, unc) => unc ? '\\\\' : '');
    const refs = new Set([stripPrefix(testRoot).toLowerCase()]);
    const expand = spawnPwsh(['-NoProfile', '-NonInteractive', '-Command',
      `(Get-Item -LiteralPath '${String(testRoot).replace(/'/g, "''")}').FullName`],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    if (expand.status === 0 && expand.stdout.trim()) refs.add(stripPrefix(expand.stdout.trim()).toLowerCase());
    const ownedByRef = (text, prefixOnly) => [...refs].some(ref =>
      prefixOnly ? String(text).toLowerCase().startsWith(ref) : String(text).toLowerCase().includes(ref));
    const r = spawnPwsh(['-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -Property CommandLine).CommandLine`],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    const owned = (r.status === 0 && ownedByRef(r.stdout))
      || rows.some(row => ownedByRef(row.image, true));
    if (!owned) return false;
    let ok = true;
    for (const row of rows.reverse()) {
      if (!row.creationFileTime || !row.image) { ok = false; continue; }
      const result = psProc('terminate', { id: row.pid, creationFileTime: row.creationFileTime, image: row.image });
      if (!['terminated', 'notfound', 'exited'].includes(result.result)) ok = false;
    }
    return ok;
  }
  try { process.kill(-pid, 'SIGKILL'); return true; } catch { /* 不在同一进程组 */ }
  try { process.kill(pid, 'SIGKILL'); return true; } catch { /* 已退出 */ }
  return false;
}
