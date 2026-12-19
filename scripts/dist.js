// 一键打包：版本同步 → vendor → tauri build → 产物拷到新时间戳目录 → CHANGELOG 追加。
// 目录约定：release-YYYYMMDD-HHmmss，全新目录，绝不删除或覆盖旧产物。
// 工作区脏检查：有未提交改动则中止，避免打包到未记录的代码。
const fs = require('fs');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { sync, readVersion, localDate } = require('./sync-version');
const { checkArtifacts } = require('./artifact-check');

const ROOT = path.resolve(__dirname, '..');
const NSIS_DIR = path.join(ROOT, 'src-tauri/target/release/bundle/nsis');
const CHANGELOG = path.join(ROOT, 'docs/CHANGELOG.md');

function run(cmd, args) {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', shell: true });
  if (r.error || r.status !== 0) {
    console.error(`[dist] ${cmd} 失败`);
    process.exit(r.status || 1);
  }
}

function pad(n) { return String(n).padStart(2, '0'); }

function readIfExists(p) {
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

function assertClean() {
  let out = '';
  try {
    out = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  } catch (_) {
    console.error('[dist] 无法读取 git 状态');
    process.exit(1);
  }
  // 唯一允许的脏状态：package.json 的版本号改动（即发版前的正常动作）。
  // 功能代码必须先 commit，否则 tag 指向的 commit 不含功能改动。
  const bad = out.split('\n').map(s => s.trim()).filter(Boolean)
    .filter(line => !line.endsWith(' package.json'));
  if (bad.length) {
    console.error('[dist] 工作区有未提交改动（仅允许 package.json 版本改动），请先 commit：\n' + bad.join('\n'));
    process.exit(1);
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
  // 安装界面显示名在自定义语言文件里覆盖 NSIS 内置 ^Name / ^NameDA，productName 保持不变。
  const langPath = path.join(ROOT, 'src-tauri/nsis/SimpChinese.nsh');
  const langText = fs.existsSync(langPath) ? fs.readFileSync(langPath, 'utf8') : null;

  // 第三方许可：文件本体 + 配置声明 + 安装脚本落点，三件事分开采集、分开判定。
  const noticesPath = path.join(ROOT, 'src-tauri/THIRD-PARTY-NOTICES.txt');
  const noticesText = fs.existsSync(noticesPath) ? fs.readFileSync(noticesPath, 'utf8') : null;

  // 免责声明：关于页底部入口要用默认浏览器打开它，同样三处采集、三处判定。
  const disclaimerPath = path.join(ROOT, 'src-tauri/disclaimer.html');
  const disclaimerText = fs.existsSync(disclaimerPath) ? fs.readFileSync(disclaimerPath, 'utf8') : null;

  let resources = null;
  let acceleratorKeys = null;
  try {
    const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/tauri.conf.json'), 'utf8'));
    resources = (conf.bundle && conf.bundle.resources) || [];
    const dev = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/tauri.dev.conf.json'), 'utf8'));
    const win = (c) => (c.app && c.app.windows && c.app.windows[0]) || {};
    acceleratorKeys = [win(conf).browserAcceleratorKeys, win(dev).browserAcceleratorKeys];
  } catch (_) { /* 配置读不到就交给判定层告警，不在这里中断 */ }

  const cssPath = path.join(ROOT, 'ui/styles.css');
  const cssText = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, 'utf8') : null;

  const { errors, warnings, notes } = checkArtifacts({
    version, files, sizeMB, fileVersion, nsiText, hookText, langText, noticesText, disclaimerText, resources,
    cssText, acceleratorKeys,
  });

  for (const n of notes) console.log(`[dist] ${n}`);
  for (const w of warnings) console.warn(`[dist] ${w}`);
  if (errors.length) {
    for (const e of errors) console.error(`[dist] ${e}`);
    console.error('[dist] 产物断言未通过，已中止发布');
    process.exit(1);
  }
}

function main() {
  const argv = process.argv.slice(2);

  assertClean();

  const { version, date, changes } = sync({ argv });

  // sync 改了文件，接下来的 vendor/build 读的是当前工作区（含这些改动），符合预期。
  // 第三方许可声明必须跟着依赖版本走：自动重跑，避免「包里的库升级了、声明还停在上一版」。
  // 若重跑后内容有变化，下面的 git 提交会带上它，日志里能看出是哪个版本变的。
  const noticesBefore = readIfExists(path.join(ROOT, 'src-tauri/THIRD-PARTY-NOTICES.txt'));
  run('node', ['scripts/build-notices.js']);
  if (readIfExists(path.join(ROOT, 'src-tauri/THIRD-PARTY-NOTICES.txt')) !== noticesBefore) {
    console.log('[dist] 第三方许可声明内容已随依赖变化更新，将随发布元数据一起提交');
  }
  run('npm', ['run', 'vendor']);
  // 只打 NSIS：tauri build 默认会连 MSI 一起打，需下载 WiX 工具链（慢且非本项目所需）。
  run('npx', ['tauri', 'build', '--config', 'src-tauri/tauri.release.conf.json', '--bundles', 'nsis']);

  if (!fs.existsSync(NSIS_DIR)) {
    console.error(`[dist] 找不到构建产物：${NSIS_DIR}`);
    process.exit(1);
  }
  // 只拷当前产品名 + 当前版本的文件：target/bundle/nsis 里可能残留旧产品名（QingMiaoReader）/ 旧版安装包。
  // 产品名从 tauri.conf.json 读，与构建产物前缀同源；旧大写名不会被误拷进交付目录。
  const productName = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri/tauri.conf.json'), 'utf8')).productName;
  const files = fs.readdirSync(NSIS_DIR)
    .filter(f => /\.(exe|msi|zip|sig)$/i.test(f) && f.startsWith(`${productName}_`) && f.includes(version));
  if (!files.length) {
    console.error(`[dist] NSIS 产物中没有版本 ${version} 的文件`);
    process.exit(1);
  }

  verifyArtifacts(files, version);

  const d = new Date();
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const outDir = path.join(ROOT, `release-${stamp}`);
  if (fs.existsSync(outDir)) {
    console.error(`[dist] 目录已存在，拒绝覆盖：${outDir}`);
    process.exit(1);
  }
  fs.mkdirSync(outDir);
  for (const f of files) fs.copyFileSync(path.join(NSIS_DIR, f), path.join(outDir, f));
  console.log(`\n[dist] 产物目录：${path.relative(ROOT, outDir)}`);

  // CHANGELOG：同版本不重复写
  let text = fs.existsSync(CHANGELOG) ? fs.readFileSync(CHANGELOG, 'utf8') : '# 更新记录\n';
  const title = `## v${version} — ${date}`;
  const exeFile = files.find(f => f.endsWith('.exe')) || files[0];
  const artifact = `\`${path.relative(ROOT, outDir)}/${exeFile}\``;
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
    'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'ui/js/build-info.js', 'docs/CHANGELOG.md',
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

main();
