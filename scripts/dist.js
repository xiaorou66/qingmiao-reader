// 一键打包：版本同步 → vendor → tauri build → 产物拷到新时间戳目录 → CHANGELOG 追加。
// 目录约定：release/release-YYYYMMDD-HHmmss，全新目录，绝不删除或覆盖旧产物。
// 两种模式（按分支自动分流，可用 --dev / --release 显式覆盖）：
//   - main 分支：正式发布。要求工作区干净（仅放行 package.json 版本改动）；写 CHANGELOG、提交发布元数据、打 tag。
//   - 其它分支：开发预览包。允许脏工作区；临时版本 x.y.z-dev，产物目录 release/release-<stamp>-dev；
//     不写 CHANGELOG、不提交、不打 tag，构建结束后还原版本元数据（dev 分支不残留 -dev 版本号）。
const fs = require('fs');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { sync, readVersion } = require('./sync-version');
const { checkArtifacts } = require('./artifact-check');

const ROOT = path.resolve(__dirname, '..');
const NSIS_DIR = path.join(ROOT, 'src-tauri/target/release/bundle/nsis');
const CHANGELOG = path.join(ROOT, 'docs/design/CHANGELOG.md');

// 开发包构建期间会被临时写入版本号的文件；打包结束（无论成败）原样还原。
// Cargo.lock 也要还原：Cargo.toml 版本变化时 Cargo 会改写 lock 里本包的 version。
const META_FILES_FIXED = [
  'src-tauri/Cargo.toml',
  'src-tauri/Cargo.lock',
  'ui/js/build-info.js',
  'src-tauri/THIRD-PARTY-NOTICES.txt',
];

function fail(msg) {
  throw new Error(msg);
}

function run(cmd, args) {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', shell: true });
  if (r.error || r.status !== 0) {
    fail(`${cmd} 失败`);
  }
}

function pad(n) { return String(n).padStart(2, '0'); }

function readIfExists(p) {
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

/** 当前分支名；detached HEAD 返回 "HEAD"（按非 main 处理 → 开发包模式）。 */
function currentBranch() {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || 'HEAD';
  } catch (_) {
    return 'HEAD';
  }
}

/**
 * 决定构建模式（纯函数，test-artifact 直接验证组合）。
 * 规则：--dev 强制开发包；--release 仅 main 分支允许；都不传时 main 为正式、其余分支为开发包。
 * @returns {{mode: 'dev'|'release'}|{error: string}}
 */
function resolveBuildMode(argv, branch) {
  const wantDev = argv.includes('--dev');
  const wantRelease = argv.includes('--release');
  if (wantDev && wantRelease) return { error: '--dev 与 --release 不能同时使用' };
  if (wantDev) return { mode: 'dev' };
  if (wantRelease) {
    if (branch !== 'main') return { error: `--release 只能在 main 分支使用（当前分支：${branch}）` };
    return { mode: 'release' };
  }
  return branch === 'main' ? { mode: 'release' } : { mode: 'dev' };
}

/** 开发包版本号：当前版本加 -dev 后缀（如 1.0.0 → 1.0.0-dev）。 */
function devVersionOf(version) {
  return `${String(version).split('-')[0]}-dev`;
}

/**
 * 产物文件名是否属于指定版本。必须带 _ 或 . 分隔精确匹配：
 * 正式版本 1.0.0 不能用 includes('1.0.0')，否则会误吞 target 里残留的 1.0.0-dev 安装包。
 */
function matchesVersionFile(name, version) {
  const esc = String(version).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`_${esc}[_.]`).test(name);
}

/** 已存在的 git tag（只读本地；读不到时返回空数组，不阻断构建）。 */
function listTags() {
  try {
    return execFileSync('git', ['tag', '--list'], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  } catch (_) {
    return [];
  }
}

/**
 * 正式发版前校验版本号是否已被占用（纯函数，test-artifact 直接验证）。
 * 同号重打在 main 上会改写 CHANGELOG 里该版本块的安装包路径，且 tag 仍指向旧提交；
 * 正式包必须先升版本号再打。开发包用 x.y.z-dev、不写 tag，不走这里。
 * @returns {string|null} 有冲突返回错误信息；通过返回 null
 */
function checkReleaseTagFree(version, tags) {
  const tag = `v${version}`;
  if ((tags || []).some(t => String(t).trim() === tag)) {
    return `版本号 ${version} 已有 tag ${tag}：正式发版前请先升版本号（npm run bump patch|minor），避免同号重打`;
  }
  return null;
}

/** 产物目录名：正式包 release-<stamp>，开发包 release-<stamp>-dev。 */
function outDirName(stamp, mode) {
  return `release-${stamp}${mode === 'dev' ? '-dev' : ''}`;
}

/** 产物目录（相对仓库根）：统一放在 release/ 下，即 release/<outDirName>。 */
function outDirPath(stamp, mode) {
  return path.join('release', outDirName(stamp, mode));
}

/** 开发包：打包前快照所有会被写版本号的元数据文件（Buffer 保留原换行符）。 */
function snapshotMeta() {
  const files = [...META_FILES_FIXED];
  for (const f of fs.readdirSync(path.join(ROOT, 'src-tauri'))) {
    if (f.endsWith('.json')) files.push(`src-tauri/${f}`);
  }
  const snap = new Map();
  for (const rel of files) {
    const p = path.join(ROOT, rel);
    snap.set(p, fs.existsSync(p) ? fs.readFileSync(p) : null);
  }
  return snap;
}

/** 还原快照：原本存在的写回原内容，原本不存在的删掉。 */
function restoreMeta(snap) {
  for (const [p, buf] of snap) {
    if (buf === null) {
      if (fs.existsSync(p)) fs.rmSync(p);
    } else {
      fs.writeFileSync(p, buf);
    }
  }
}

function assertClean() {
  let out = '';
  try {
    out = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  } catch (_) {
    fail('无法读取 git 状态');
  }
  // 唯一允许的脏状态：package.json 的版本号改动（即发版前的正常动作）。
  // 功能代码必须先 commit，否则 tag 指向的 commit 不含功能改动。
  // 开发包模式不走这里：开发中途允许未提交改动，产物靠 -dev 后缀与正式包区分。
  const bad = out.split('\n').map(s => s.trim()).filter(Boolean)
    .filter(line => !line.endsWith(' package.json'));
  if (bad.length) {
    fail('工作区有未提交改动（仅允许 package.json 版本改动），请先 commit：\n' + bad.join('\n'));
  }
}

/** 读安装包的 PE 版本资源。非 Windows 或读取失败时返回 null，由判定函数降级为告警。 */
function readExeFileVersion(exePath) {
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `(Get-Item -LiteralPath '${exePath}').VersionInfo.FileVersion`,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || null;
  } catch (_) {
    return null;
  }
}

/**
 * 采集产物事实 → 交给 artifact-check 纯函数判定。
 * 采集与判定分离，是为了让每个断言分支都能不打包就跑（scripts/test-artifact.js）。
 */
function verifyArtifacts(files, version) {
  const exeName = files.find((f) => f.endsWith('.exe'));
  const exePath = exeName ? path.join(NSIS_DIR, exeName) : null;

  let sizeMB = null;
  if (exePath && fs.existsSync(exePath)) {
    sizeMB = fs.statSync(exePath).size / 1024 / 1024;
  }

  const fileVersion = exePath ? readExeFileVersion(exePath) : null;

  const nsiPath = path.join(ROOT, 'src-tauri/target/release/nsis/x64/installer.nsi');
  const nsiText = fs.existsSync(nsiPath) ? fs.readFileSync(nsiPath, 'utf8') : null;
  // 钩子宏体写在源文件里，installer.nsi 只有 !include 引用；断言必须读源文件本体。
  const hookPath = path.join(ROOT, 'src-tauri/nsis/installer-hooks.nsh');
  const hookText = fs.existsSync(hookPath) ? fs.readFileSync(hookPath, 'utf8') : null;
  // 安装界面显示名在自定义语言文件里覆盖 NSIS 内置 ^Name / ^NameDA；
  // productName 保持 QingmiaoReader（安装包名 / 安装目录 / 卸载登记的身份锚），「打开方式」显示名由 FriendlyAppName 承担。
  const langPath = path.join(ROOT, 'src-tauri/nsis/SimpChinese.nsh');
  const langText = fs.existsSync(langPath) ? fs.readFileSync(langPath, 'utf8') : null;

  // 第三方许可：文件本体 + 配置声明 + 安装脚本落点，三件事分开采集、分开判定。
  const noticesPath = path.join(ROOT, 'src-tauri/THIRD-PARTY-NOTICES.txt');
  const noticesText = fs.existsSync(noticesPath) ? fs.readFileSync(noticesPath, 'utf8') : null;

  let resources = null;
  let productName = null;
  let acceleratorKeys = null;
  try {
    const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/tauri.conf.json'), 'utf8'));
    productName = conf.productName || null;
    resources = (conf.bundle && conf.bundle.resources) || [];
    const dev = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/tauri.dev.conf.json'), 'utf8'));
    const win = (c) => (c.app && c.app.windows && c.app.windows[0]) || {};
    acceleratorKeys = [win(conf).browserAcceleratorKeys, win(dev).browserAcceleratorKeys];
  } catch (_) { /* 配置读不到就交给判定层告警，不在这里中断 */ }

  const cssPath = path.join(ROOT, 'ui/styles.css');
  const cssText = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, 'utf8') : null;

  // ui/ 顶层条目：frontendDist 会把整个目录嵌进安装包，陌生文件会跟着分发出去。
  // 读不到就传 null，由判定层降级为告警（与其它采集项同一口径）。
  let uiEntries = null;
  try {
    uiEntries = fs.readdirSync(path.join(ROOT, 'ui'));
  } catch (_) { /* 目录读不到就交给判定层告警，不在这里中断 */ }

  // 文件类型图标：钩子的 DefaultIcon 指向 $INSTDIR\icons\filetype\<名>.ico，
  // 缺文件或没进包，装完这些类型的图标会回退成 exe 内嵌的眼睛图标。
  let filetypeIcons = null;
  try {
    filetypeIcons = fs.readdirSync(path.join(ROOT, 'src-tauri/icons/filetype'))
      .filter((f) => f.endsWith('.ico'));
  } catch (_) { /* 目录读不到就交给判定层告警 */ }

  const { errors, warnings, notes } = checkArtifacts({
    version, files, sizeMB, fileVersion, nsiText, hookText, langText, noticesText, resources,
    productName, cssText, acceleratorKeys, uiEntries, filetypeIcons,
  });

  for (const n of notes) console.log(`[dist] ${n}`);
  for (const w of warnings) console.warn(`[dist] ${w}`);
  if (errors.length) {
    for (const e of errors) console.error(`[dist] ${e}`);
    fail('产物断言未通过，已中止发布');
  }
}

/** 正式包 / 开发包共用的构建与产物拷贝；发布元数据（CHANGELOG / commit / tag）只在正式包写。 */
function buildAndCollect({ argv, mode, version }) {
  const { date, changes } = sync({ argv, version });

  // sync 改了文件，接下来的 vendor/build 读的是当前工作区（含这些改动），符合预期。
  // 第三方许可声明必须跟着依赖版本走：自动重跑，避免「包里的库升级了、声明还停在上一版」。
  // 若重跑后内容有变化，下面的 git 提交会带上它，日志里能看出是哪个版本变的。
  const noticesBefore = readIfExists(path.join(ROOT, 'src-tauri/THIRD-PARTY-NOTICES.txt'));
  run('node', ['scripts/build-notices.js']);
  if (readIfExists(path.join(ROOT, 'src-tauri/THIRD-PARTY-NOTICES.txt')) !== noticesBefore) {
    console.log(mode === 'dev'
      ? '[dist] 第三方许可声明内容已随依赖变化更新（开发包结束后一并还原）'
      : '[dist] 第三方许可声明内容已随依赖变化更新，将随发布元数据一起提交');
  }
  run('npm', ['run', 'vendor']);
  // 只打 NSIS：tauri build 默认会连 MSI 一起打，需下载 WiX 工具链（慢且非本项目所需）。
  run('npx', ['tauri', 'build', '--config', 'src-tauri/tauri.release.conf.json', '--bundles', 'nsis']);

  if (!fs.existsSync(NSIS_DIR)) {
    fail(`找不到构建产物：${NSIS_DIR}`);
  }
  // 只拷当前产品名 + 当前版本的文件：target/bundle/nsis 里可能残留旧产品名（QingMiaoReader）/ 旧版安装包。
  // 产品名从 tauri.conf.json 读，与构建产物前缀同源；旧大写名不会被误拷进交付目录。
  const productName = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/tauri.conf.json'), 'utf8')).productName;
  const files = fs.readdirSync(NSIS_DIR)
    .filter(f => /\.(exe|msi|zip|sig)$/i.test(f) && f.startsWith(`${productName}_`) && matchesVersionFile(f, version));
  if (!files.length) {
    fail(`NSIS 产物中没有版本 ${version} 的文件`);
  }

  verifyArtifacts(files, version);

  const d = new Date();
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const outDir = path.join(ROOT, outDirPath(stamp, mode));
  if (fs.existsSync(outDir)) {
    fail(`目录已存在，拒绝覆盖：${outDir}`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  for (const f of files) fs.copyFileSync(path.join(NSIS_DIR, f), path.join(outDir, f));
  console.log(`\n[dist] 产物目录：${path.relative(ROOT, outDir)}`);

  if (mode === 'dev') {
    // 开发包到此为止：不写 CHANGELOG（否则会把正式版同号记录的安装包路径改掉）、不提交、不打 tag。
    console.log('[dist] 开发包完成：未写 CHANGELOG、未提交、未打 tag。');
    return { files, outDir, date, changes };
  }

  // CHANGELOG：同版本不重复写
  let text = fs.existsSync(CHANGELOG) ? fs.readFileSync(CHANGELOG, 'utf8') : '# 更新记录\n';
  const title = `## v${version} — ${date}`;
  const exeFile = files.find(f => f.endsWith('.exe')) || files[0];
  const artifact = `\`${path.relative(ROOT, outDir).split(path.sep).join('/')}/${exeFile}\``;
  if (!text.includes(title)) {
    const lines = changes.length
      ? changes.map(c => `- ${c}`).join('\n')
      : '- （无提交记录）';
    // 倒序（最新在上）：新版本块插在文件头之后、第一条 ## 段之前，旧版本自然被推到下方。
    const block = `${title}\n\n${lines}\n\n安装包：${artifact}\n\n`;
    const anchor = text.search(/^## /m);
    if (anchor >= 0) {
      text = text.slice(0, anchor) + block + text.slice(anchor);
    } else {
      text = text.trimEnd() + '\n\n' + block.trimEnd() + '\n';
    }
  } else {
    // 同版本重新打包：只更新安装包路径，不重复追加记录。
    // 必须锚定具体版本号：否则非贪婪匹配会从第一个版本块开始，把旧版本的路径改成本版本。
    // 同时兼容「待打包」占位（首次打包后 CHANGELOG 里就是它）。
    const ver = version.replace(/\./g, '\\.');
    const blockRe = new RegExp(`(## v${ver} — [\\d-]+[\\s\\S]*?)安装包：(?:\`[^\`]+\`|待打包)`);
    text = text.replace(blockRe, `$1安装包：${artifact}`);
  }
  fs.writeFileSync(CHANGELOG, text);
  console.log(`[dist] 已写入 ${path.relative(ROOT, CHANGELOG)}`);

  // 把本次发布产生的元数据一起提交，让 tag 指向完整快照。
  const touched = [
    'package.json', 'src-tauri/tauri.conf.json', 'src-tauri/tauri.release.conf.json',
    'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'ui/js/build-info.js',
    'src-tauri/THIRD-PARTY-NOTICES.txt',
  ];
  execFileSync('git', ['add', ...touched], { cwd: ROOT, stdio: 'inherit' });
  const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: ROOT, encoding: 'utf8' }).trim();
  if (staged) {
    execFileSync('git', ['commit', '-m', `chore: 发布 v${version}`], { cwd: ROOT, stdio: 'inherit' });
    console.log('[dist] 发布元数据已提交');
  }

  // git tag（同版本跳过）
  try {
    execFileSync('git', ['rev-parse', `v${version}`], { cwd: ROOT, stdio: 'ignore' });
    console.log(`[dist] tag v${version} 已存在，跳过`);
  } catch (_) {
    execFileSync('git', ['tag', '-a', `v${version}`, '-m', `Release v${version}`], { cwd: ROOT, stdio: 'inherit' });
    console.log(`[dist] 已打 tag v${version}`);
  }

  console.log('\n[dist] 完成。产物目录与 CHANGELOG 已就位。');
}

function main() {
  const argv = process.argv.slice(2);
  const branch = currentBranch();
  const resolved = resolveBuildMode(argv, branch);
  if (resolved.error) fail(resolved.error);
  const mode = resolved.mode;

  // 正式发版读 package.json；开发包只临时用 x.y.z-dev，dev 分支不落任何版本改动。
  const pkgVersion = readVersion();
  if (mode === 'release') {
    assertClean();
    const tagErr = checkReleaseTagFree(pkgVersion, listTags());
    if (tagErr) fail(tagErr);
  }
  const version = mode === 'dev' ? devVersionOf(pkgVersion) : pkgVersion;

  const snap = mode === 'dev' ? snapshotMeta() : null;
  if (mode === 'dev') {
    console.log(`[dist] 开发包模式（分支 ${branch}）：临时版本 ${version}，产物目录 release/release-<时间>-dev；`
      + '不写 CHANGELOG、不提交、不打 tag，结束后还原版本元数据。');
  } else {
    console.log(`[dist] 正式发布模式（分支 ${branch}）：版本 ${version}`);
  }

  try {
    buildAndCollect({ argv, mode, version });
  } finally {
    if (snap) {
      restoreMeta(snap);
      console.log('[dist] 开发包版本元数据已还原（工作区不含临时 -dev 版本改动）');
    }
  }
}

module.exports = { resolveBuildMode, devVersionOf, outDirName, outDirPath, matchesVersionFile, checkReleaseTagFree };

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(`\n[dist] ${e.message || e}`);
    process.exit(1);
  }
}
