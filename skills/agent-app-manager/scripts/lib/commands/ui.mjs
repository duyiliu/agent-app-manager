// 本地只读 Web 管理台（ui，design.md §2.2 / AC08）。
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { usageError, conflictError } from '../errors.mjs';
import { EXIT, ManagerError } from '../constants.mjs';
import { resolveLogFile, listRuns, listSources, resolveSource, listTree, readProjectFile } from '../log-sources.mjs';
import { resolveRepoRoot } from '../repo.mjs';
import { MANAGER_MJS, UI_DEFAULT_HOST, UI_DEFAULT_PORT, ensureUi, probeManagerUi, uiUrl } from '../ensure-ui.mjs';
import { parseNamed } from './common.mjs';
import { parseGraceMsValue } from './lifecycle.mjs';

// ---------- 本地只读 Web 管理台（ui，design.md §2.2 / AC08） ----------

// 生命周期操作经 manager.mjs --json 子进程执行：stdout 是同一数据契约的 JSON。
// 子进程退出码即 ManagerError exitCode（1-6），重构错误后 errorStatus 映射不变；
// 180s 超时兜底（CLI 前端 150s abort 通常先到），超时强杀子进程——中断的
// start/stop 按既有语义留下 STARTING/UNKNOWN 未结证据，不静默伪造结果。
function runLifecycleSubprocess(home, op, ref, ack, { tree = false, graceMs = null, owner = null, deps = false } = {}) {
  const args = [MANAGER_MJS, '--json', '--home', home, op, ref];
  if (ack) args.push('--ack-unresolved', ack);
  if (owner) args.push('--kill-port-owner', Buffer.from(owner, 'utf8').toString('base64url'));
  // 仅 stop/restart 接受 --tree/--grace（调用方已校验，这里再按 op 防守一次）。
  if (op === 'stop' || op === 'restart') {
    if (tree) args.push('--tree');
    if (graceMs != null) args.push('--grace', String(graceMs));
  }
  if (deps && op === 'stop') args.push('--with-dependents');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already dead */ }
      reject(Object.assign(new Error(`${op} ${ref} 子进程超时（180s）已终止；状态可能未落定，请刷新后人工核验`), { code: 'LIFECYCLE_TIMEOUT', exitCode: 4 }));
    }, 180000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`manager 子进程拉起失败：${e.message}`), { code: 'LIFECYCLE_SPAWN_FAILED', exitCode: 4 }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let j = null;
      try { j = JSON.parse(out); } catch { /* stdout 非 JSON：走通用错误 */ }
      // prepareLaunchEnv 在任何启动副作用前把机密 env 告警写到 stderr；
      // 成功响应已有结构化告警，失败时也把这一行（不含值）附到错误里，避免 UI 丢失。
      const envWarningLine = String(err).split(/\r?\n/).find((line) => line.startsWith('[agent-app-manager] 警告：'))?.trim() ?? null;
      if (j?.ok === true) {
        const data = j.data ?? {};
        if (envWarningLine && !data.envWarning) {
          data.envWarning = envWarningLine.replace(/^\[agent-app-manager\]\s*/, '');
        }
        return resolve(data);
      }
      const e2 = j?.error ?? {};
      const baseMessage = e2.message || err.trim() || `manager ${op} 异常退出（code=${code}）`;
      const message = envWarningLine && !baseMessage.includes(envWarningLine)
        ? `${baseMessage}\n${envWarningLine}`
        : baseMessage;
      const errObj = Object.assign(
        new Error(message),
        { code: e2.code ?? 'LIFECYCLE_FAILED', exitCode: Number.isInteger(code) && code >= 1 && code <= 6 ? code : 4 },
      );
      if (e2.detail !== undefined) errObj.detail = e2.detail;
      reject(errObj);
    });
  });
}

// 采集类命令（list/health）经 manager.mjs --json 子进程执行：
// 二者内部用 spawnSync 调 pwsh 做全量进程/端口枚举，单次耗时 5-20s。
// 在 ui 主进程里同步执行会冻结事件循环——连 /api/meta 这种零 IO 接口都要
// 排队数秒，页面表现为「整体卡死」。下沉子进程后主进程只做 JSON 转交，
// 事件循环始终可响应；再配合 server.mjs 的单飞+短缓存，避免请求叠加。
function runManagerJson(home, args, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MANAGER_MJS, '--json', '--home', home, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already dead */ }
      reject(Object.assign(new Error(`${args[0]} 采集子进程超时（${timeoutMs}ms）已终止`), { code: 'COLLECT_TIMEOUT', exitCode: 4 }));
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`manager 子进程拉起失败：${e.message}`), { code: 'COLLECT_SPAWN_FAILED', exitCode: 4 }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let j = null;
      try { j = JSON.parse(out); } catch { /* stdout 非 JSON：走通用错误 */ }
      if (j?.ok === true) return resolve(j.data ?? {});
      const e2 = j?.error ?? {};
      reject(Object.assign(
        new Error(e2.message || err.trim() || `manager ${args[0]} 异常退出（code=${code}）`),
        { code: e2.code ?? 'COLLECT_FAILED', exitCode: Number.isInteger(code) && code >= 1 && code <= 6 ? code : 4, ...(e2.detail !== undefined ? { detail: e2.detail } : {}) },
      ));
    });
  });
}

// 列表附带 git 仓库归属（管理台「工作目录」分组）：worktree 与仓库子目录归并到
// 主仓库。解析结果短缓存，避免快照轮询反复读盘；失败不缓存，目录之后变成仓库
// 时能自动恢复。
const REPO_TTL_MS = 60_000;
const repoCache = new Map();
async function repoInfoOf(root) {
  const key = String(root ?? '');
  if (!key) return null;
  const hit = repoCache.get(key);
  if (hit && Date.now() - hit.at < REPO_TTL_MS) return hit.value;
  const value = await resolveRepoRoot(key);
  if (value) repoCache.set(key, { at: Date.now(), value });
  else repoCache.delete(key);
  return value;
}
async function listWithRepo(home) {
  const data = await runManagerJson(home, ['list']);
  const apps = Array.isArray(data.apps) ? data.apps : [];
  // 并发解析：每个 root 最多几次 stat，不经过 pwsh，不阻塞事件循环。
  const enriched = await Promise.all(apps.map(async (app) => {
    const repo = await repoInfoOf(app.root);
    const out = repo ? { ...app, repoRoot: repo.root, worktree: repo.worktree, branch: repo.branch } : { ...app };
    // 目录可及性：登记目录已删除/盘符不在时标记 false，UI 据此提示「目录不存在」，
    // 避免把「解析不到 git 归属」误读为分组异常。只把 ENOENT 视为缺失，
    // 权限等其它 stat 失败不误报。
    let dirExists = true;
    const rootText = String(app.root ?? '');
    if (rootText) {
      try { await fs.promises.stat(rootText); } catch (e) { if (e?.code === 'ENOENT') dirExists = false; }
    }
    return { ...out, dirExists };
  }));
  return { ...data, apps: enriched };
}

export async function cmdUi(ctx) {
  const opts = parseNamed(ctx.rest, {
    '--port': 'value', '--open': 'flag', '--host': 'value', '--token': 'value', '--public-host': 'multi', '--detach': 'flag',
  });
  if (opts.positional.length) throw usageError(`无法识别的参数：${opts.positional[0]}`);
  let port = UI_DEFAULT_PORT; // 固定端口契约；--port 0 使用随机端口
  if (opts.has('--port')) {
    port = Number.parseInt(opts.get('--port'), 10);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw usageError('--port 需要 0-65535 的整数（0 为随机端口）');
  }
  // --token/--host/--public-host 供隧道/局域网暴露场景使用：server.mjs 完成令牌鉴权与
  // Host/Origin 白名单，令牌等同完全控制权，泄露后重启换令牌。默认仍仅本机无令牌。
  const host = opts.get('--host') ?? UI_DEFAULT_HOST;
  const token = opts.get('--token') ?? null;
  const publicHosts = opts.getAll('--public-host');
  // --detach：spawn 一个真正脱离父进程的后台实例后立即返回，输出固定地址；
  // 已在运行则按既有语义返回退出码 3（PORT_IN_USE，消息里给出地址）。
  // 令牌/局域网暴露模式需要前台常驻自行管理生命周期，不做后台化。
  if (opts.has('--detach')) {
    if (opts.has('--host') || opts.has('--token') || opts.has('--public-host')) {
      throw usageError('--detach 仅支持默认本机回环（--host/--token/--public-host 需前台模式运行）');
    }
    if (port === 0) throw usageError('--detach 需要固定端口：--port 0 为随机端口，无法给出固定地址');
    const url = uiUrl(port);
    const r = await ensureUi({ home: ctx.home, port, open: opts.has('--open') });
    if (r.spawned === false && r.reason === 'already-running') {
      throw conflictError('PORT_IN_USE', `端口 ${port} 已有 manager ui 实例在运行：${url}（--detach 未重复拉起，直接复用该地址）`);
    }
    if (!r.running) {
      throw new ManagerError('UI_START_FAILED', `manager ui 后台拉起失败：${r.error ?? r.reason}`, EXIT.DEPENDENCY, {
        url, pid: r.pid ?? null, logPath: r.logPath ?? null, ...(r.logTail ? { logTail: r.logTail } : {}),
      });
    }
    return {
      detached: true, url, port, pid: r.pid ?? null, logPath: r.logPath ?? null,
      started: r.started, reused: !r.started,
      note: r.started
        ? `manager ui 已后台拉起：${url}（detached，父进程退出后继续存活）`
        : `复用已在运行的 manager ui：${url}（本次未重复拉起）`,
    };
  }
  const { startUiServer } = await import('../../manager-ui/server.mjs');
  try {
    await startUiServer({
      home: ctx.home,
      port,
      host,
      token,
      publicHosts,
      open: opts.has('--open'), // 默认不开浏览器：Agent 前台拉起场景不期望弹窗
      api: {
        // 这三项是重采集（每次 3 次全量 pwsh 枚举，3-20s），必须走子进程，
        // 否则同步执行会阻塞 ui 事件循环（实测 /api/meta 也从 1ms 退化到 3-8s）。
        list: () => listWithRepo(ctx.home),
        // UI 需要 actualPorts，CLI 侧对应 --probe（会顺带做 expectedPort 的 TCP 探测）。
        // sample=true 时追加 --resources：只在用户展开详情时做一次有界 RSS/CPU 采样，
        // 4s 轮询不带，避免把按需采样变成常驻轮询。
        status: (ref, sample) => runManagerJson(ctx.home, ['status', ref, '--probe', ...(sample ? ['--resources'] : [])], { timeoutMs: 30000 })
          .then((data) => { delete data.portListening; delete data.portNote; return data; }),
        health: () => runManagerJson(ctx.home, ['health'], { timeoutMs: 90000 }),
        // 时间序列曲线专用：采样是同步 pwsh，必须走子进程，否则 2s 一次的采样会冻结事件循环。
        sample: (ref) => runManagerJson(ctx.home, ['sample', ref], { timeoutMs: 15000 }),
        workbench: (op, ref) => runManagerJson(ctx.home, ['workbench', op, ref], { timeoutMs: 90000 }),
        listRuns: (ref) => listRuns(ctx.home, ref),
        resolveLogFile: (ref, run, stream) => resolveLogFile(ctx.home, ref, run, stream),
        listSources: (ref) => listSources(ctx.home, ref),
        resolveSource: (ref, src) => resolveSource(ctx.home, ref, src),
        listTree: (ref, p) => listTree(ctx.home, ref, p),
        readFile: (ref, p, offset) => readProjectFile(ctx.home, ref, p, offset),
        // doctor/port 内部含 spawnSync 进程探测（Windows 起 pwsh、Linux 扫 /proc），
        // 与 list/status 一样必须走子进程，否则同步执行冻结 ui 事件循环。
        doctor: () => runManagerJson(ctx.home, ['doctor'], { timeoutMs: 90000 }),
        // 端口诊断复用 CLI 同一只读实现；HTTP 层再按白名单裁剪字段（server.mjs），
        // 避免 commandLine 等敏感内容进入页面。
        port: (port) => runManagerJson(ctx.home, ['port', String(port)], { timeoutMs: 30000 }),
        // 受管启停与移除：改由 manager.mjs 子进程执行（#82-B1）——start/stop/restart
        // 可能持锁等待与进程核验数十秒，同进程同步执行会冻结 ui 事件循环、
        // 期间全部轮询停摆。--json 输出保证数据契约与直调 cmd* 一致（同一实现）。
        lifecycle: (ref, op, ack, treeRaw, graceRaw, owner, depsRaw) => {
          if (!['start', 'stop', 'restart', 'remove'].includes(op)) throw usageError(`不支持的操作：${op}（仅 start|stop|restart|remove）`);
          if (owner && (op !== 'start' || owner.length > 4096)) throw usageError('端口进程参数无效');
          // --ack-unresolved 只在支持它的操作上生效；对 stop/restart 明确拒绝而非静默丢弃，
          // 避免调用方误以为未结记录已被确认。
          if (ack && op !== 'start' && op !== 'remove') throw usageError(`${op} 不支持 ack 参数（仅 start/remove 接受 --ack-unresolved）`);
          // tree/grace 是 stop/restart 的专属参数；其他操作携带一律 400，避免静默丢弃。
          const stopLike = op === 'stop' || op === 'restart';
          if (!stopLike && (treeRaw != null || graceRaw != null)) {
            throw usageError(`${op} 不支持 tree/grace 参数（仅 stop/restart 接受）`);
          }
          let tree = false;
          if (treeRaw != null) {
            const raw = String(treeRaw);
            if (!['1', 'true', '0', 'false'].includes(raw)) throw usageError('tree 需要 1/true/0/false');
            tree = raw === '1' || raw === 'true';
          }
          const graceMs = parseGraceMsValue(graceRaw);
          const deps = depsRaw != null && ['1', 'true'].includes(String(depsRaw));
          if (depsRaw != null && (!['1', 'true', '0', 'false'].includes(String(depsRaw)) || op !== 'stop')) {
            throw usageError('deps 需要 1/true/0/false 且仅 stop 支持');
          }
          return runLifecycleSubprocess(ctx.home, op, ref, ack, { tree, graceMs, owner, deps });
        },
        // 登记备份（#142）：导出经 manager export --out 临时文件，读回后删除；
        // 导入把上传体写临时文件再交 manager import（同一 CLI 实现，校验/冲突语义一致）。
        exportBackup: async () => {
          const tmp = path.join(os.tmpdir(), `aam-export-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`);
          try {
            const r = await runManagerJson(ctx.home, ['export', '--out', tmp], { timeoutMs: 30000 });
            const content = fs.readFileSync(tmp, 'utf8');
            return { ...r, content };
          } finally { try { fs.unlinkSync(tmp); } catch { /* 已删则忽略 */ } }
        },
        importBackup: async (bodyText, { dryRun = false, force = false } = {}) => {
          const tmp = path.join(os.tmpdir(), `aam-import-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`);
          try {
            fs.writeFileSync(tmp, bodyText);
            const args = ['import', '--from', tmp];
            if (dryRun) args.push('--dry-run');
            if (force) args.push('--force');
            return await runManagerJson(ctx.home, args, { timeoutMs: 30000 });
          } finally { try { fs.unlinkSync(tmp); } catch { /* 已删则忽略 */ } }
        },
      },
    });
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    const ours = await probeManagerUi(port, host);
    throw conflictError('PORT_IN_USE', ours
      ? `端口 ${port} 已有 manager ui 实例在运行：直接访问 ${uiUrl(port, host)}/，或 --port <N> 换端口另起实例`
      : `端口 ${port} 被其他程序占用：用 --port <N> 换端口（--port 0 为随机端口）`);
  }
  return null; // 前台常驻：不走 emitOk
}
