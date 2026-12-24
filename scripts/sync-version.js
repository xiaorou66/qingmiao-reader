// 版本单一事实源：package.json.version。
// 同步到 src-tauri/*.json 与 Cargo.toml，并生成 ui/js/build-info.js（关于页版本号/日期占位符的数据源）。
// 改动点来自 git log：仅供 dist.js 追加 docs/design/CHANGELOG.md（私有文档仓库，不上传公开仓库）；
// 帮助页正文是 src-tauri/resources/help/*.md（关于/帮助/更新日志/免责声明），由主人手写维护；
// 其中关于页的「当前版本号」写 {{APP_VERSION}} · {{APP_DATE}}，前端 help.js 读取本文件替换，发版无需手改 md。
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PKG_PATH = path.join(ROOT, 'package.json');
const CARGO_PATH = path.join(ROOT, 'src-tauri/Cargo.toml');
const CARGO_LOCK_PATH = path.join(ROOT, 'src-tauri/Cargo.lock');
const BUILD_INFO_PATH = path.join(ROOT, 'ui/js/build-info.js');
const TAURI_DIR = path.join(ROOT, 'src-tauri');

function assert(cond, msg) {
  if (!cond) { console.error('[version] ' + msg); process.exit(1); }
}

function readVersion() {
  const v = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8')).version;
  assert(/^\d+\.\d+\.\d+$/.test(v), 'package.json 版本号必须是 x.y.z 格式');
  return v;
}

function getChanges() {
  let range = '-5';
  try {
    const tag = execFileSync('git', ['describe', '--tags', '--abbrev=0'], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (tag) range = `${tag}..HEAD`;
  } catch (_) { /* 尚无 tag，退回最近 5 条 */ }
  try {
    const out = execFileSync('git', ['log', range, '--pretty=format:%s'], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out
      ? out.split('\n').map(s => s.trim()).filter(Boolean)
        .filter(s => !/^chore:/.test(s)) // 过滤发布脚本自身的提交，避免 CHANGELOG 自指
      : [];
  } catch (_) { return []; }
}

function localDate() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function sync(options = {}) {
  const argv = options.argv || process.argv;
  // 开发包在 dev 分支打包时用 x.y.z-dev 临时版本；正式发版不传 version，仍读 package.json。
  const version = options.version || readVersion();
  assert(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version),
    `版本号必须是 x.y.z 或 x.y.z-开发后缀 格式，实际为 ${version}`);
  const i = argv.indexOf('--notes');
  const changes = i >= 0 && argv[i + 1] !== undefined
    ? argv[i + 1].split('|').map(s => s.trim()).filter(Boolean)
    : getChanges();
  const date = localDate();

  // 1) src-tauri/*.json：只替换首个 version 字段，保留原文件格式（不重排数组）
  let nJson = 0;
  for (const f of fs.readdirSync(TAURI_DIR)) {
    if (!f.endsWith('.json')) continue;
    const p = path.join(TAURI_DIR, f);
    const text = fs.readFileSync(p, 'utf8');
    const re = /("version"\s*:\s*)"[^"]*"/;
    if (!re.test(text)) continue;
    const next = text.replace(re, `$1"${version}"`);
    if (next !== text) { fs.writeFileSync(p, next); nJson += 1; }
  }

  // 2) Cargo.toml 顶层 version（断言唯一，防止误改依赖版本）
  const cargo = fs.readFileSync(CARGO_PATH, 'utf8');
  const re = /^version\s*=\s*"[^"]*"/gm;
  const found = cargo.match(re);
  assert(found && found.length === 1,
    `Cargo.toml 顶层 version 应恰好 1 处，实际 ${found ? found.length : 0}`);
  fs.writeFileSync(CARGO_PATH, cargo.replace(re, `version = "${version}"`));

  // 2.5) Cargo.lock 中本包 version：不一起改的话，下次 cargo 构建会再改一次 lock，
  //      bump 后的提交里就会漏掉 lock（或混进 cargo 的额外改动）。只改本包条目，不动依赖。
  let nLock = 0;
  if (fs.existsSync(CARGO_LOCK_PATH)) {
    const lock = fs.readFileSync(CARGO_LOCK_PATH, 'utf8');
    const lockRe = /(\[\[package\]\]\r?\nname = "qingmiaoreader"\r?\nversion = )"[^"]*"/;
    if (lockRe.test(lock)) {
      const next = lock.replace(lockRe, `$1"${version}"`);
      if (next !== lock) { fs.writeFileSync(CARGO_LOCK_PATH, next); nLock = 1; }
    }
  }

  // 3) 关于页版本号/日期占位符的数据源（ui/js/build-info.js，由 help.js 的 fillVars 替换 {{APP_VERSION}} / {{APP_DATE}}）
  fs.writeFileSync(BUILD_INFO_PATH,
    '// 由 scripts/sync-version.js 自动生成，请勿手改。\n' +
    `export const APP_VERSION = ${JSON.stringify('v' + version)};\n` +
    `export const APP_DATE = ${JSON.stringify(date)};\n`);

  console.log(`[version] v${version} · ${date} · CHANGELOG 改动点 ${changes.length} 条`);
  console.log(`[version] 已同步 ${nJson} 个 JSON + Cargo.toml + ${nLock ? 'Cargo.lock' : '（Cargo.lock 无需改）'} + ui/js/build-info.js`);
  if (changes.length) console.log(changes.map(c => '  - ' + c).join('\n'));
  return { version, date, changes };
}

if (require.main === module) sync();
module.exports = { sync, readVersion, getChanges, localDate };
