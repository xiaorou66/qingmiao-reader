// 生成 src-tauri/THIRD-PARTY-NOTICES.txt —— 随安装包分发的第三方许可声明。
//
// 为什么需要它：包内字体是子集化的「修改版」，上游均为 SIL OFL 1.1，OFL 要求
// 分发时附带版权声明与许可证全文；渲染链里的 Apache-2.0 / EPL-2.0 组件也有
// 各自的声明义务。没有这份文件，授权在再分发那一刻就断了。
//
// 为什么要脚本而不是手写：依赖版本会变，手写的清单必然漂移。重跑 `npm run notices`，
// 版本号与依赖闭包从 node_modules 现读，只有字体的上游版权行需要人工维护（升级字体时改）。
//
// 许可证正文放在 docs/legal/（事实源），本脚本只做拼装，不复制法律文本。
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LEGAL = path.join(ROOT, 'docs/legal');
const OUT = path.join(ROOT, 'src-tauri/THIRD-PARTY-NOTICES.txt');

/** 随包分发的前端组件（构建期工具 esbuild / tauri-cli 不进包，不列）。 */
const DIRECT = ['marked', 'marked-footnote', 'highlight.js', 'katex', 'mermaid', 'dompurify', 'pdfjs-dist'];

/** 字体条目：版权行取自字体内部 nameID 0（升级字体版本时必须同步核对）。 */
const FONTS = [
  {
    name: '瞄楷',
    family: 'MiaoReader WenKai',
    origin: 'LXGW WenKai 1.530',
    originUrl: 'https://github.com/lxgw/LxgwWenKai',
    copyright: [
      "Copyright 2021-2026 LXGW (https://github.com/lxgw/LxgwWenKai), with Reserved Font Name '霞鹜', '霞鶩', '落霞孤鹜', '落霞孤鶩' and 'LXGW'.",
      'Copyright 2020 The Klee Project Authors (https://github.com/fontworks-fonts/Klee)',
    ],
    reserved: "'霞鹜', '霞鶩', '落霞孤鹜', '落霞孤鶩', 'LXGW'",
    license: 'SIL Open Font License 1.1（附录 A）',
  },
  {
    name: '瞄宋',
    family: 'MiaoReader Serif SC',
    origin: 'Source Han Serif CN 2.003',
    originUrl: 'https://github.com/adobe-fonts/source-han-serif',
    copyright: ["© 2017-2024 Adobe (http://www.adobe.com/), with Reserved Font Name 'Source'."],
    reserved: "'Source'",
    license: 'SIL Open Font License 1.1（附录 A）',
  },
];

const SUBSET_NOTE = '本软件分发的是该字体的子集化版本（字符集为 ASCII + GB2312 全部汉字 + '
  + '常用标点符号，共 7552 个字符），未改动字形设计。子集化属于 OFL 1.1 定义的「修改版」，'
  + '而上述字体声明了保留字体名（Reserved Font Name），OFL 第 3 条禁止修改版沿用保留名，'
  + '因此本软件内的字体名已改为本软件自有名称（MiaoReader WenKai / MiaoReader Serif SC），不使用上游保留名。字体文件内部的'
  + ' nameID 0 原样保留上述版权行，nameID 13 记录了修改事实。上游原版可从 originUrl 获取。';

function read(file) {
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();
}

function pkg(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', name, 'package.json'), 'utf8'));
}

function licenseOf(p) {
  if (!p.license) return null;
  return typeof p.license === 'string' ? p.license : p.license.type;
}

/**
 * 包里没有版权行的少数几个（LICENSE 只放了许可全文，没写自己的 Copyright）。
 * 这类必须人工给定，否则只能输出一句「见上游仓库」——那等于声明不全。
 */
const COPYRIGHT_OVERRIDE = {
  dompurify: 'Copyright 2015 Mario Heiderich (https://github.com/cure53/DOMPurify)',
  'pdfjs-dist': 'Copyright 2024 Mozilla Foundation (https://github.com/mozilla/pdf.js)',
  khroma: 'MIT © Fabio Spampinato, Andrew Maney',
  'marked-footnote': 'Copyright (c) 2022 bent10 (https://github.com/bent10/marked-extensions)',
};

/** 从包的 LICENSE 文件里抠出第一行版权声明；没有就退回仓库地址。 */
function copyrightOf(name) {
  if (COPYRIGHT_OVERRIDE[name]) return COPYRIGHT_OVERRIDE[name];
  const dir = path.join(ROOT, 'node_modules', name);
  for (const f of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE', 'COPYING']) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) continue;
    const lines = read(p).split('\n');
    // 只认「行首 Copyright/© + 年份」。Apache 全文里有十几句含 copyright 的定义与条款
    // （如 '"Licensor" shall mean the copyright owner'、'copyright notice that is included in'），
    // 用宽匹配会把条款当版权行抄进声明。
    const line = lines.find((l) => /^\s*(copyright\s*(\(c\)|©)?\s*\d{4}|©\s*\d{4})/i.test(l));
    if (line) return line.replace(/\s+/g, ' ').trim().slice(0, 160);
  }
  const p = pkg(name);
  const repo = typeof p.repository === 'string' ? p.repository : p.repository && p.repository.url;
  const url = repo
    ? repo.replace(/^git\+/, '').replace(/^git:[/]{2}/, 'https://').replace(/\.git$/, '')
    : null;
  return url ? `版权行见上游仓库 ${url}` : '版权行见上游包内说明';
}

/** 依赖闭包：从入口包的 dependencies 递归收集（构建产物内实际包含的代码）。 */
function closure(entry) {
  const seen = new Set();
  const out = [];
  (function walk(name) {
    if (seen.has(name)) return;
    seen.add(name);
    let p;
    try { p = pkg(name); } catch (_) { return; }
    out.push(p);
    for (const dep of Object.keys(p.dependencies || {})) walk(dep);
  })(entry);
  return out;
}

function fmtEntry(p, extraLicense) {
  const lic = extraLicense || licenseOf(p) || 'MIT（上游未在 package.json 声明，见 README）';
  return `  ${p.name} ${p.version} · ${lic} · ${copyrightOf(p.name)}`;
}

function main() {
  const direct = DIRECT.map((n) => pkg(n));
  const directNames = new Set(direct.map((p) => p.name));
  const transitive = closure('mermaid')
    .filter((p) => !directNames.has(p.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  const L = [];
  const push = (...lines) => L.push(...lines);

  push(
    '轻瞄阅读器 Qingmiao Reader 第三方组件许可声明',
    '='.repeat(78),
    '',
    '本文件随安装包分发，安装后位于程序目录（与 QingmiaoReader.exe 同级）。',
    '本软件不联网、不从 CDN 拉取任何资源：下列字体与代码全部内置在安装包内，',
    '其许可义务由本文件承担。若本文件缺失，请到发布仓库重新获取。',
    '',
    '许可一览：',
    '  内置字体 2 款        SIL Open Font License 1.1（附录 A）',
    `  内置前端组件 ${DIRECT.length} 个    MIT / BSD-3-Clause / Apache-2.0（附录 B / C / D）`,
    `  传递依赖 ${transitive.length} 个     MIT / ISC / BSD / Apache-2.0 / EPL-2.0（第三节逐条列明）`,
    '',
    '',
    '一、内置字体',
    '-'.repeat(78),
    '',
  );

  FONTS.forEach((f, i) => {
    push(
      `${i + 1}. ${f.name}（字体名 ${f.family}）`,
      `   来源：${f.origin} — ${f.originUrl}`,
      '   版权：',
      ...f.copyright.map((c) => `     ${c}`),
      `   许可：${f.license}`,
      `   保留字体名：${f.reserved}`,
      '   修改说明：',
      ...wrap(SUBSET_NOTE, 74).map((l) => `     ${l}`),
      '',
    );
  });

  push(
    '说明：界面上的中文名「瞄楷」「瞄宋」是本软件为子集版起的名，不用于指代上游原版字体。',
    '本软件没有修改字形轮廓，也没有单独销售字体；字体仅作为阅读器排版的一部分随软件分发。',
    '若你本机已安装上游原版字体，程序会优先使用本机版本（CSS 的 local() 探测），',
    '这种情况使用的是你自己安装的字体，不涉及本文件的再分发条款。',
    '',
    '',
    '二、内置前端组件',
    '-'.repeat(78),
    '',
  );
  for (const p of direct) push(fmtEntry(p));
  push(
    '',
    '说明：以上组件经 esbuild 打包进 ui/vendor/，产物已剥离源码注释（含许可注释），',
    '版权声明与许可条款由本文件承担。DOMPurify 为 MPL-2.0 OR Apache-2.0 双许可，',
    '本软件选择 Apache-2.0；KaTeX 的数学字体（ui/vendor/katex/fonts/）随 KaTeX 以 MIT 分发。',
    'PDF.js（pdfjs-dist）不经 esbuild 打包：以官方构建文件与 CMap 资源原样随包分发在',
    'ui/vendor/pdfjs/（源文件头部保留其版权与 Apache-2.0 许可注释），只用于本地解析渲染，不调用其网络能力。',
    '',
    '',
    '三、传递依赖（Mermaid 渲染链，构建产物内实际包含的代码）',
    '-'.repeat(78),
    '',
  );
  for (const p of transitive) {
    const lic = licenseOf(p);
    push(fmtEntry(p, p.name === 'khroma' ? 'MIT' : null));
    if (!lic && p.name !== 'khroma') {
      // 兜底：package.json 没写许可的包必须人工确认后写进映射表，不能默默带过
      process.stderr.write(`[notices] 警告：${p.name} 未声明 license 字段，已按 MIT 兜底，请人工核对\n`);
    }
  }

  push(
    '',
    '四、需要单独说明的组件',
    '-'.repeat(78),
    '',
    '1. elkjs（Mermaid 的图形布局引擎）',
    '   许可：EPL-2.0 OR GPL-3.0-or-later。本软件选择 EPL-2.0。',
    '   EPL-2.0 要求分发时提供获取源代码的途径，源码地址：',
    '     https://github.com/kieler/elkjs',
    '   本软件以未修改的 npm 发行版形式内嵌该组件，未对其做任何改动。',
    '',
    '2. Apache-2.0 组件（chevrotain 系列、DOMPurify、pdfjs-dist）',
    '   许可全文见附录 D。上述组件未附带额外 NOTICE 文件。',
    '',
    '3. MPL-2.0（DOMPurify 的可选许可）',
    '   源码地址：https://github.com/cure53/DOMPurify',
    '   本软件按 Apache-2.0 选项使用，不适用 MPL-2.0 的源码公开义务。',
    '',
    '',
    '附录 A — SIL Open Font License 1.1 全文',
    '-'.repeat(78),
    '',
    read(path.join(LEGAL, 'OFL-1.1.txt')),
    '',
    '',
    '附录 B — MIT License 全文',
    '-'.repeat(78),
    '',
    '适用于：marked、marked-footnote、katex、mermaid，以及第三节中标注 MIT 的组件。',
    '（各组件的版权行见第一节与第三节的对应条目，此处不再重复。）',
    '',
    read(path.join(LEGAL, 'MIT.txt')),
    '',
    '',
    '附录 C — BSD 3-Clause License 全文',
    '-'.repeat(78),
    '',
    '适用于：highlight.js、d3-ease、d3-sankey、rw。',
    '',
    read(path.join(LEGAL, 'BSD-3-Clause.txt')),
    '',
    '',
    '附录 D — Apache License 2.0 全文',
    '-'.repeat(78),
    '',
    '适用于：DOMPurify、pdfjs-dist、chevrotain 及其 @chevrotain/* 子包。',
    '',
    read(path.join(LEGAL, 'Apache-2.0.txt')),
    '',
    '',
    '附录 E — Eclipse Public License 2.0 全文',
    '-'.repeat(78),
    '',
    '适用于：elkjs。源码地址 https://github.com/kieler/elkjs（EPL-2.0 第 3.2 条要求的',
    '源码获取途径）。若需 GPL-3.0-or-later 备选许可的全文，见',
    'https://www.gnu.org/licenses/gpl-3.0.txt',
    '',
    read(path.join(LEGAL, 'EPL-2.0.txt')),
    '',
    '',
    `本文件由 scripts/build-notices.js 生成，最后生成于 ${new Date().toISOString().slice(0, 10)}。`,
    '依赖版本变更后请重跑 `npm run notices`。',
    '',
  );

  fs.writeFileSync(OUT, L.join('\n'), 'utf8');
  const kb = (fs.statSync(OUT).size / 1024).toFixed(1);
  console.log(`[notices] 已写入 ${path.relative(ROOT, OUT)}（${kb} KB，`
    + `字体 ${FONTS.length} 款 / 直接依赖 ${direct.length} 个 / 传递依赖 ${transitive.length} 个）`);
}

/** 按宽度折行，避免一行长到记事本要横向滚动。 */
function wrap(text, width) {
  const out = [];
  let line = '';
  for (const ch of text) {
    line += ch;
    if (line.length >= width) { out.push(line); line = ''; }
  }
  if (line) out.push(line);
  return out;
}

main();
