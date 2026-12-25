// 把首屏依赖打成 vendor/deps.js（ESM），运行期零构建。
// 另含 DEV 7.2 要求的构建期检查：产物里不得出现远程资源引用。
const { build } = require('esbuild');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const UI = path.join(ROOT, 'ui');
const VENDOR = path.join(UI, 'vendor');

// 目标：首屏一个包；KaTeX / Mermaid 各自单独成包，由前端按需动态 import()
const TARGETS = [
  { out: 'deps.js', entry: path.join(__dirname, 'vendor-entry.js') },
  { out: 'katex.js', entry: path.join(__dirname, 'vendor-katex.js') },
  { out: 'mermaid.js', entry: path.join(__dirname, 'vendor-mermaid.js') },
];

/** KaTeX 的 CSS 引用相对路径的本地字体（fonts/*.woff2），不含 CDN；整份复制到 ui/vendor/katex/。 */
function copyKatexAssets() {
  const src = path.join(ROOT, 'node_modules', 'katex', 'dist');
  const dst = path.join(VENDOR, 'katex');
  if (!fs.existsSync(src)) {
    console.error('[vendor] 找不到 node_modules/katex/dist，请先 npm install');
    process.exit(1);
  }
  fs.mkdirSync(path.join(dst, 'fonts'), { recursive: true });
  fs.copyFileSync(path.join(src, 'katex.min.css'), path.join(dst, 'katex.min.css'));
  let n = 0;
  for (const f of fs.readdirSync(path.join(src, 'fonts'))) {
    if (!/\.(woff2|woff|ttf)$/.test(f)) continue;
    fs.copyFileSync(path.join(src, 'fonts', f), path.join(dst, 'fonts', f));
    n += 1;
  }
  console.log(`[vendor] katex/katex.min.css + ${n} 个字体文件`);
}

/**
 * PDF.js：只拷运行所需三件——主入口、worker、cmaps（中文 PDF 未嵌入字体时的字符映射）。
 * 用 legacy 构建兼容旧版 WebView2（Win10 机器内核可能偏旧）。
 * 不拷 standard_fonts / wasm（各约 0.8MB）：前者缺失时回退系统字体，后者只服务 JPX 图像
 * 与色彩管理等长尾特性，首版按体积取舍省掉。
 */
function copyPdfjsAssets() {
  const src = path.join(ROOT, 'node_modules', 'pdfjs-dist');
  const dst = path.join(VENDOR, 'pdfjs');
  if (!fs.existsSync(src)) {
    console.error('[vendor] 找不到 node_modules/pdfjs-dist，请先 npm install');
    process.exit(1);
  }
  fs.mkdirSync(path.join(dst, 'cmaps'), { recursive: true });
  for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs']) {
    fs.copyFileSync(path.join(src, 'legacy', 'build', f), path.join(dst, f));
  }
  let n = 0;
  for (const f of fs.readdirSync(path.join(src, 'cmaps'))) {
    if (!f.endsWith('.bcmap')) continue;
    fs.copyFileSync(path.join(src, 'cmaps', f), path.join(dst, 'cmaps', f));
    n += 1;
  }
  console.log(`[vendor] pdfjs/pdf.min.mjs + pdf.worker.min.mjs + ${n} 个 cmaps`);
}

// 只认“会被浏览器取用”的形态，避免误伤字符串常量与 SVG 命名空间（http://www.w3.org/2000/svg）
const RESOURCE_PATTERNS = [
  { name: 'css url()', re: /url\(\s*['"]?https?:\/\//i },
  { name: 'src/href 属性', re: /(?:src|href)\s*=\s*['"]https?:\/\//i },
  { name: '@import', re: /@import\s+['"]?https?:\/\//i },
  { name: '模块 from', re: /\bfrom\s*['"]https?:\/\//i },
];

function findRemoteRefs(file) {
  const text = fs.readFileSync(file, 'utf8');
  return RESOURCE_PATTERNS.filter(({ re }) => re.test(text)).map(({ name, re }) => {
    const m = text.match(re);
    return `${name} → ${m[0]}`;
  });
}

async function main() {
  fs.mkdirSync(VENDOR, { recursive: true });

  for (const t of TARGETS) {
    const outfile = path.join(VENDOR, t.out);
    await build({
      entryPoints: [t.entry],
      outfile,
      bundle: true,
      format: 'esm',
      target: 'es2020',
      minify: true,
      legalComments: 'none',
      logLevel: 'warning',
    });
    console.log(`[vendor] ${t.out}  ${(fs.statSync(outfile).size / 1024).toFixed(1)} KB`);
  }

  copyKatexAssets();
  copyPdfjsAssets();

  const scan = [
    ...fs.readdirSync(VENDOR).filter((f) => f.endsWith('.js')).map((f) => path.join(VENDOR, f)),
    path.join(VENDOR, 'katex', 'katex.min.css'),
    path.join(UI, 'styles.css'),
    path.join(UI, 'index.html'),
  ].filter((f) => fs.existsSync(f));

  let failed = false;
  for (const f of scan) {
    const hits = findRemoteRefs(f);
    if (hits.length) {
      failed = true;
      console.error(`[check] 远程资源引用 ${path.relative(ROOT, f)}：${hits.join(' | ')}`);
    }
  }
  if (failed) {
    console.error('[check] 构建失败：产物含远程资源引用，违反零 CDN 约束');
    process.exit(1);
  }
  console.log(`[check] 零远程引用检查通过（扫描 ${scan.length} 个文件）`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
