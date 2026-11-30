// JRebel 一致性检查（mode=jrebel 的启动前提示）：只产出警告文本，
// 不修改 args、不修改 rebel.xml、不阻断启动。
// 两条实测问题的来源：
// 1. 多个实例共用同一个 -Drebel.base 时都写同一份 jrebel.log，Reloading 行除时间戳外完全一致，
//    无法归因到具体实例；没有 -Drebel.log.file 时日志必然混在一起。
// 2. classpath 上的 rebel.xml 里 <dir name=...> 若解析到应用 root 之外（典型是指向主仓的
//    target/classes），热加载会把主仓/其它 worktree 的类串进当前实例。
import fs from 'node:fs';
import path from 'node:path';

// -D<name>=<value>：args 逐项匹配（值可含空格），command 按整串匹配并去掉包裹引号。
const ARG_PROP_RE = /^-D([A-Za-z0-9._-]+)(?:=([\s\S]*))?$/;
const CMD_PROP_RE = /(?:^|\s)-D([A-Za-z0-9._-]+)(?:=("[^"]*"|'[^']*'|[^\s"']+))?/g;
const CLASSPATH_ARG_RE = /^(?:-cp|-classpath|--class-path)=([\s\S]+)$/;
const CLASSPATH_CMD_RE = /(?:^|\s)(?:-cp|--class-path|-classpath)(?:=|\s+)("[^"]*"|'[^']*'|[^\s"']+)/g;
const REBEL_DIR_RE = /<dir\b[^>]*\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const unquote = (value) => {
  const text = String(value);
  if (text.length >= 2 && (text[0] === '"' || text[0] === "'") && text[text.length - 1] === text[0]) {
    return text.slice(1, -1);
  }
  return text;
};

// 解析 -D 系统属性：后出现的覆盖先出现的（与 JVM 相同语义）；无值属性记为 null。
function sysProps(app) {
  const props = new Map();
  for (const arg of app?.args ?? []) {
    const m = ARG_PROP_RE.exec(String(arg));
    if (!m) continue;
    props.set(m[1], m[2] === undefined ? null : unquote(m[2]));
  }
  for (const m of String(app?.command ?? '').matchAll(CMD_PROP_RE)) {
    props.set(m[1], m[2] === undefined ? null : unquote(m[2]));
  }
  return props;
}

// rebel.base 的比对键：未指定时按 JVM 默认位置（~/.jrebel）计——两个实例都不写也仍然共用一份日志。
// 只做去尾分隔符与 Windows 大小写归一，不展开 ~（shell 才展开，JVM 不展开）。
function baseKey(value) {
  if (value == null) return 'default:~/.jrebel';
  const text = String(value).trim().replace(/[\\/]+$/, '');
  return `path:${process.platform === 'win32' ? text.toLowerCase() : text}`;
}

function baseDisplay(value) {
  return value == null ? '未指定（默认 ~/.jrebel）' : String(value).trim();
}

// classpath 条目：args 的 -cp/-classpath/--class-path（含 = 内联形式）与 command 中的同名字段。
function classpathEntries(app) {
  const args = (app?.args ?? []).map(String);
  const raw = [];
  for (let i = 0; i < args.length; i++) {
    const inline = CLASSPATH_ARG_RE.exec(args[i]);
    if (inline) { raw.push(inline[1]); continue; }
    if (args[i] === '-cp' || args[i] === '-classpath' || args[i] === '--class-path') {
      if (args[i + 1] != null) { raw.push(String(args[i + 1])); i++; }
    }
  }
  for (const m of String(app?.command ?? '').matchAll(CLASSPATH_CMD_RE)) raw.push(unquote(m[1]));
  return raw
    .flatMap((value) => String(value).split(path.delimiter))
    .map((value) => value.trim())
    .filter(Boolean);
}

// classpath 上的 rebel.xml：只看目录条目里的 rebel.xml；jar 内的不解析（不臆造压缩包内容）。
function rebelXmlFiles(app) {
  const baseDir = app?.cwd ?? app?.root;
  const files = [];
  if (!baseDir) return files;
  for (const entry of classpathEntries(app)) {
    const dir = path.isAbsolute(entry) ? entry : path.resolve(baseDir, entry);
    const file = path.join(dir, 'rebel.xml');
    try {
      if (fs.statSync(file).isFile()) files.push(file);
    } catch { /* 该 classpath 条目没有 rebel.xml：不是错误 */ }
  }
  return [...new Set(files)];
}

// root 之外判定：相对路径回退到 rebel.xml 所在目录解析，与 JRebel 自身的相对解析口径一致。
function isInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (!rel) return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

// mode=jrebel 的一致性警告：返回 [{code, message, ...证据}]，调用方只负责输出。
// 找不到 rebel.xml 时不警告、不报错；任何检查都不修改启动参数或项目文件。
export function jrebelWarnings(app, reg) {
  if (app?.mode !== 'jrebel') return [];
  const warnings = [];
  const props = sysProps(app);
  if (!props.has('rebel.log.file')) {
    const mine = baseKey(props.get('rebel.base'));
    const shared = Object.values(reg?.apps ?? {})
      .filter((other) => other && other.appId !== app.appId && other.mode === 'jrebel')
      .filter((other) => baseKey(sysProps(other).get('rebel.base')) === mine);
    if (shared.length) {
      const names = shared.map((other) => `${other.alias}（${other.appId}）`).join('、');
      warnings.push({
        code: 'JREBEL_LOG_SHARED',
        rebelBase: baseDisplay(props.get('rebel.base')),
        apps: shared.map((other) => ({ appId: other.appId, alias: other.alias })),
        message: `mode=jrebel 但启动参数没有 -Drebel.log.file，且 rebel.base=${baseDisplay(props.get('rebel.base'))} 与 ${names} 相同：`
          + '多个实例的 JRebel 日志会写到同一份文件，Reloading 行除时间戳外无法区分、无法归因到实例；'
          + '建议各自用 -Drebel.log.file 指向本实例日志（仅提示，不修改启动参数、不阻断启动）',
      });
    }
  }
  const seen = new Set();
  // 没有 root 无法判定「之外」，只跳过该项检查（不报错）。
  const rebelRoot = app?.root;
  for (const file of rebelRoot ? rebelXmlFiles(app) : []) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const m of text.matchAll(REBEL_DIR_RE)) {
      const name = unquote(m[1] ?? m[2] ?? '');
      if (!name) continue;
      const resolved = path.isAbsolute(name) ? name : path.resolve(path.dirname(file), name);
      if (isInside(rebelRoot, resolved)) continue;
      const key = `${resolved}\u0000${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      warnings.push({
        code: 'JREBEL_REBEL_XML_OUTSIDE_ROOT',
        file, name, resolved, root: rebelRoot,
        message: `classpath 上的 rebel.xml（${file}）里 <dir name="${name}"> 解析为 ${resolved}，`
          + `落在应用 root（${rebelRoot}）之外：热加载可能把主仓或其它 worktree 的类串进本实例（跨 worktree 串类风险）；`
          + '请核对该监控目录与当前 worktree 的构建产物（仅提示，不修改 rebel.xml、不阻断启动）',
      });
    }
  }
  return warnings;
}
