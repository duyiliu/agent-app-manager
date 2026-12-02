// 隔离 home + 假项目：验证真实受管启动、配置复用、端口隔离与停止。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { cmdWorkbench } from '../lib/commands/workbench.mjs';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-workbench-'));
const home = path.join(base, 'home');
// 工作台会调用 scenario-test 的项目登记（projects ensure）；测试必须隔离用户目录，
// 否则真实 ~/.scenario-test/projects.json 会被测试项目污染。
process.env.SCENARIO_TEST_HOME = path.join(base, 'scenario-test-home');
const manager = fileURLToPath(new URL('../manager.mjs', import.meta.url));
const cliRaw = (...args) => {
  const p = spawnSync(process.execPath, [manager, '--json', '--home', home, ...args], { encoding: 'utf8', timeout: 120000 });
  if (p.error) throw p.error;
  let result; try { result = JSON.parse(p.stdout); } catch { throw new Error(`invalid manager output: ${p.stdout} ${p.stderr}`); }
  return { result, code: p.status };
};
const cli = (...args) => {
  const { result } = cliRaw(...args);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};
function project(name, dir = 'scenario-test') {
  const root = path.join(base, name), dirPath = path.join(root, dir);
  fs.mkdirSync(path.join(dirPath, '.scenario-test'), { recursive: true });
  if (process.env.SCENARIO_TEST_REPO) {
    const repo = process.env.SCENARIO_TEST_REPO;
    fs.cpSync(path.join(repo, 'examples', 'basic'), dirPath, { recursive: true });
    fs.cpSync(path.join(repo, 'dist'), path.join(dirPath, '.scenario-test'), { recursive: true });
  } else {
    fs.writeFileSync(path.join(dirPath, 'scenario.config.js'), 'throw new Error("discovery must not execute config")');
    fs.writeFileSync(path.join(dirPath, 'index.html'), name);
    fs.writeFileSync(path.join(dirPath, '.scenario-test', 'scenario-test-cli.cjs'), `const http=require('http'); const p=Number(process.argv[process.argv.indexOf('--port')+1]); http.createServer((req,res)=>res.end(${JSON.stringify(name)})).listen(p,'127.0.0.1');`);
  }
  return root;
}
function register(alias, root, entry) {
  const file = path.join(base, `${alias}.json`);
  fs.writeFileSync(file, JSON.stringify({ alias, root, entry, mode: 'node' }));
  cli('record-unmanaged', '--desc', file);
}
const started = [];
let ui;
function loggerPids() {
  const dir = path.join(home, 'runtime');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')).current?.loggerPid).filter(Number.isInteger) : [];
}
try {
  const first = project('first'), second = project('second');
  register('one', first, 'one'); register('one-other', first, 'other'); register('two', second, 'one');
  assert.equal(cli('workbench', 'status', 'one').state, 'STOPPED');
  const port = await new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  ui = spawn(process.execPath, [manager, '--home', home, 'ui', '--port', String(port)], { stdio: 'ignore', windowsHide: true });
  const origin = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) { try { ready = (await fetch(origin + '/api/meta')).ok; } catch {} if (!ready) await new Promise((resolve) => setTimeout(resolve, 100)); }
  assert(ready, 'UI not ready');
  started.push('one');
  const opening = fetch(origin + '/api/workbench?app=one&op=open', { method: 'POST', headers: { Origin: origin } });
  assert((await fetch(origin + '/api/meta')).ok, 'UI must stay responsive during launch');
  assert((await fetch(origin + '/api/status?app=one')).ok, 'app status must remain available during launch');
  const response = await opening; const payload = await response.json(); assert(response.ok, JSON.stringify(payload));
  const a = payload.data; assert.equal(a.state, 'RUNNING', JSON.stringify(a));
  const page = await (await fetch(a.url)).text();
  assert(process.env.SCENARIO_TEST_REPO ? page.includes('ScenarioTest') : page === 'first');
  if (process.env.SCENARIO_TEST_REPO) {
    assert((await fetch(new URL('/dist/scenario-test.umd.js', a.url))).ok, 'scenario-test browser runtime missing');
    assert((await fetch(new URL('/scenario.config.js', a.url))).ok, 'scenario-test config missing');
  }
  const same = cli('workbench', 'open', 'one-other'); assert.equal(same.pid, a.pid); assert.equal(same.url, a.url);
  started.push('two'); let b = cli('workbench', 'open', 'two'); assert.equal(b.state, 'RUNNING', JSON.stringify(b)); assert.notEqual(b.url, a.url);
  // 真实 scenario-test 模式由项目内 CLI 的 projects ensure 登记；
  // fixture 模式的假 CLI 不支持该命令，由管理台按同一格式补写。两条路径都必须固定端口。
  {
    const registry = JSON.parse(fs.readFileSync(path.join(process.env.SCENARIO_TEST_HOME, 'projects.json'), 'utf8'));
    const registered = Object.values(registry.projects).map((entry) => entry.port);
    assert(registered.includes(Number(new URL(a.url).port)), `工作台端口未写入 scenario-test 登记: ${a.url}`);
    assert(registered.includes(Number(new URL(b.url).port)), `第二个工作台端口未写入 scenario-test 登记: ${b.url}`);
  }
  assert.equal(cli('list').apps.length, 3);
  cli('workbench', 'stop', 'one'); started.splice(started.indexOf('one'), 1);
  assert.equal(cli('workbench', 'status', 'two').state, 'RUNNING');
  // 端口冲突口径（#234）：登记端口被外部占用时 open 一律报告失败（PORT_IN_USE），
  // 不自动顺延换端口、不改写 scenario-test 登记；释放后重开仍沿用原端口。
  {
    const twoPort = Number(new URL(b.url).port);
    cli('workbench', 'stop', 'two');
    assert.equal(cli('workbench', 'status', 'two').state, 'STOPPED');
    const occupant = net.createServer((q, s) => s.end('occupied'));
    await new Promise((resolve, reject) => { occupant.once('error', reject); occupant.listen(twoPort, '127.0.0.1', resolve); });
    try {
      const { result, code } = cliRaw('workbench', 'open', 'two');
      assert.equal(result.ok, false, `冲突时 open 应失败：${JSON.stringify(result)}`);
      assert.equal(code, 3, `冲突退出码应为 3（conflict），实际 ${code}`);
      assert.equal(result.error.code, 'PORT_IN_USE', `错误码应为 PORT_IN_USE：${JSON.stringify(result.error)}`);
      assert.match(result.error.message, /拒绝启动/, `错误信息应报告冲突拒绝：${result.error.message}`);
      assert.equal(cli('workbench', 'status', 'two').state, 'STOPPED', '冲突失败后不应留下运行实例');
      const registry = JSON.parse(fs.readFileSync(path.join(process.env.SCENARIO_TEST_HOME, 'projects.json'), 'utf8'));
      const entry = Object.values(registry.projects).find((e) => e.port === twoPort);
      assert(entry, `冲突失败后登记端口不应被改写（应为 ${twoPort}）：${JSON.stringify(Object.values(registry.projects).map((e) => e.port))}`);
    } finally {
      await new Promise((resolve) => occupant.close(resolve));
    }
    const reopened = cli('workbench', 'open', 'two');
    assert.equal(reopened.state, 'RUNNING', JSON.stringify(reopened));
    assert.equal(reopened.url, b.url, `释放冲突后应沿用登记端口 ${twoPort}：${reopened.url}`);
    b = reopened; // 重开产生新进程，后续断言（INCOMPLETE pid 核验等）以新实例为准
  }
  // 自定义目录：默认 scenario-test 缺失，通过浅扫描在项目根内发现接入目录（如 qa/scenarios）。
  const customRoot = project('custom', path.join('qa', 'scenarios'));
  // 残留的默认页面不能遮蔽完整自定义目录。
  fs.mkdirSync(path.join(customRoot, 'scenario-test'));
  fs.writeFileSync(path.join(customRoot, 'scenario-test', 'index.html'), 'leftover');
  register('three', customRoot, 'one');
  const customStatus = cli('workbench', 'status', 'three');
  assert.equal(customStatus.state, 'STOPPED', JSON.stringify(customStatus));
  started.push('three');
  const customOpen = cli('workbench', 'open', 'three');
  assert.equal(customOpen.state, 'RUNNING', JSON.stringify(customOpen));
  const customPage = await (await fetch(customOpen.url)).text();
  assert(process.env.SCENARIO_TEST_REPO ? customPage.includes('ScenarioTest') : customPage === 'custom');
  cli('workbench', 'stop', 'three'); started.splice(started.indexOf('three'), 1);
  const ambiguousRoot = project('ambiguous', 'qa-a');
  project('ambiguous', 'qa-b');
  register('ambiguous', ambiguousRoot, 'one');
  const cacheFile = path.join(home, 'workbench-dir-cache.json');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  const realAmbiguousRoot = fs.realpathSync.native(ambiguousRoot);
  const cacheKey = process.platform === 'win32' ? realAmbiguousRoot.toLowerCase() : realAmbiguousRoot;
  // 旧版缓存只记录第一项，升级后必须重新发现歧义。
  cache[cacheKey] = { dir: path.join(realAmbiguousRoot, 'qa-a'), at: Date.now() };
  fs.writeFileSync(cacheFile, JSON.stringify(cache));
  for (const op of ['status', 'open', 'status']) {
    await assert.rejects(cmdWorkbench({ home, rest: [op, 'ambiguous'] }, op, 'ambiguous'),
      e => e.code === 'WORKBENCH_AMBIGUOUS' && e.message.includes('qa-a') && e.message.includes('qa-b'));
  }
  // 缓存命中后文件完整性变化仍能恢复到唯一候选，不需等五分钟。
  fs.unlinkSync(path.join(ambiguousRoot, 'qa-b', 'index.html'));
  assert.equal(cli('workbench', 'status', 'ambiguous').state, 'STOPPED');
  // 完整默认目录仍优先，不受其他完整目录干扰。
  project('ambiguous');
  assert.equal(cli('workbench', 'status', 'ambiguous').state, 'STOPPED');
  fs.unlinkSync(path.join(second, 'scenario-test', '.scenario-test', 'scenario-test-cli.cjs'));
  const incomplete = cli('workbench', 'status', 'two'); assert.equal(incomplete.state, 'INCOMPLETE'); assert.equal(incomplete.pid, b.pid);
  cli('workbench', 'stop', 'two'); started.splice(started.indexOf('two'), 1);
  console.log(`workbench smoke (${process.env.SCENARIO_TEST_REPO ? 'real scenario-test' : 'fixture'}): PASS`);
} finally {
  if (ui) ui.kill();
  const loggers = loggerPids();
  let cleanupFailed = false;
  for (const alias of started) { try { cli('workbench', 'stop', alias); } catch (e) { cleanupFailed = true; console.error('cleanup:', e.message); } }
  const deadline = Date.now() + 30000;
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  while (loggers.some(alive) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250));
  if (loggers.some(alive)) { cleanupFailed = true; console.error('logger still running:', loggers.filter(alive)); }
  if (cleanupFailed) console.error(`fixture retained: ${base}`);
  else fs.rmSync(base, { recursive: true, force: true });
}
