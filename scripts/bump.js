// 版本号递增助手：npm run bump patch|minor
// package.json.version 是唯一版本源；递增后立刻跑 sync-version，同步各源文件，避免漏同步。
const fs = require('fs');
const path = require('path');
const { sync, readVersion } = require('./sync-version');

const ROOT = path.resolve(__dirname, '..');
const PKG_PATH = path.join(ROOT, 'package.json');

/**
 * 计算下一个版本号（纯函数，test-artifact 直接验证）。
 * patch：x.y.z → x.y.(z+1)；minor：x.y.z → x.(y+1).0。
 * 只接受正式的三段式版本（带 -dev 等后缀的版本不应出现在 package.json 里）。
 * @throws 当前版本号非法或 kind 不被支持时抛错
 */
function bumpVersion(current, kind) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(current));
  if (!m) throw new Error(`当前版本号不是 x.y.z 格式：${current}`);
  if (kind !== 'patch' && kind !== 'minor') {
    throw new Error(`用法：npm run bump patch|minor（收到 ${kind || '空'}）`);
  }
  const [maj, min, pat] = m.slice(1).map(Number);
  return kind === 'patch' ? `${maj}.${min}.${pat + 1}` : `${maj}.${min + 1}.0`;
}

/** 只改写 package.json 里首个 version 字段的值，不动其余内容与格式。 */
function writePkgVersion(next) {
  const text = fs.readFileSync(PKG_PATH, 'utf8');
  const re = /("version"\s*:\s*)"[^"]*"/;
  if (!re.test(text)) throw new Error('package.json 中找不到 version 字段');
  fs.writeFileSync(PKG_PATH, text.replace(re, `$1"${next}"`));
}

function main() {
  const kind = process.argv[2];
  const current = readVersion();
  const next = bumpVersion(current, kind);
  writePkgVersion(next);
  // 与 npm run sync-version 相同：改写 tauri*.json / Cargo.toml / Cargo.lock / build-info.js。
  // 传空 --notes 抑制改动点列表：版本递增不是发版，不需要把提交记录刷一遍。
  sync({ argv: ['--notes', ''] });
  console.log(`[bump] v${current} → v${next}（${kind}）。`);
  console.log('[bump] 请把 package.json 与同步产生的版本改动一起提交；正式发布切到 main 后跑 npm run dist。');
}

module.exports = { bumpVersion };

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(`[bump] ${e.message || e}`);
    process.exit(1);
  }
}
