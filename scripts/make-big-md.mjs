#!/usr/bin/env node
// 生成「大文档」测试文件：内容按块轮换，覆盖渲染管线的每一段。
//
// 用途有两个：
// 1. 手动测超大文档（十几 MB 的 md 网上不好找，且真拿别人的文档测，内容和元素
//    是否齐全全靠运气）。这里生成的是**可控**的：标题、段落、表格、代码块、
//    列表、任务列表、引用、公式、本地/远程图片都按比例出现。
// 2. `scripts/e2e.mjs` 的夹具，直接 import 这个模块，不落盘。
//
// 用法：
//   node scripts/make-big-md.mjs                    # 默认 15MB 写到 .tmp/大文档-15mb.md
//   node scripts/make-big-md.mjs --mb 8 --out D:/tmp/big.md
//   node scripts/make-big-md.mjs --mb 4 --shape table --out D:/tmp/one-table.md  # 整篇一张大表格
//   node scripts/make-big-md.mjs --mb 3 --seed 7    # 换内容

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 可重复的伪随机：同一 seed 生成同一份文档，便于「上次好好的，这次崩了」对比。 */
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

const WORDS = [
  '阅读器', '文档', '标签页', '目录树', '渲染', '公式', '表格', '代码块', '主题',
  '滚动位置', '大纲', '搜索', '拦截', '远程资源', '本地图片', '字体', '行高',
  '段间距', '页宽', '快捷键', '会话恢复', '文件监听', '拖入', '空状态',
];

function sentence(rand, n = 24) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(WORDS[Math.floor(rand() * WORDS.length)]);
  return out.join('，') + '。';
}

function codeBlock(rand) {
  const lang = ['js', 'ts', 'json', 'bash', 'rust'][Math.floor(rand() * 5)];
  const lines = [];
  for (let i = 0; i < 12; i++) {
    lines.push(
      lang === 'json'
        ? `  "字段${i}": ${Math.floor(rand() * 1000)},`
        : `const v${i} = fn(${Math.floor(rand() * 100)}); // ${sentence(rand, 4)}`
    );
  }
  if (lang === 'json') return '```json\n{\n' + lines.join('\n') + '\n}\n```\n';
  return '```' + lang + '\n' + lines.join('\n') + '\n```\n';
}

function table(rand) {
  const rows = [];
  for (let i = 0; i < 6; i++) {
    rows.push(`| ${WORDS[i]} | ${Math.floor(rand() * 100)} | ${sentence(rand, 3)} |`);
  }
  return '| 项目 | 数值 | 说明 |\n| --- | ---: | :--- |\n' + rows.join('\n') + '\n';
}

function list(rand, ordered) {
  const out = [];
  for (let i = 0; i < 5; i++) {
    out.push(`${ordered ? i + 1 + '.' : '-'} ${sentence(rand, 8)}`);
  }
  return out.join('\n') + '\n';
}

function taskList(rand) {
  return [0, 1, 2, 3]
    .map((i) => `- [${rand() > 0.5 ? 'x' : ' '}] 待办 ${i + 1}：${sentence(rand, 6)}`)
    .join('\n') + '\n';
}

/**
 * 生成一份约 `bytes` 字节的 Markdown。
 * 前 4 节固定包含「每个渲染阶段各一个」的样本，方便肉眼与自动断言都对得上。
 */
export function makeBigMarkdown({ bytes = 15 * 1024 * 1024, seed = 1 } = {}) {
  const rand = rng(seed);
  const out = [];
  let size = 0;
  let section = 0;
  const push = (s) => { out.push(s); size += Buffer.byteLength(s, 'utf8'); };

  push('# 大文档性能样本\n\n');
  push(`> 由 \`scripts/make-big-md.mjs\` 生成，seed=${seed}，目标约 ${(bytes / 1024 / 1024).toFixed(1)}MB。\n`);
  push('> 用途：验证分块渲染、搜索上限、滚动与大纲在超大文档下的表现。\n\n');

  // 固定样本：覆盖每一类元素各一次，断言与肉眼检查都靠它
  push('## 一、元素样本\n\n');
  push(sentence(rand, 30) + '\n\n');
  push('| 元素 | 样本 |\n| --- | --- |\n| 表格 | 见下 |\n\n' + table(rand) + '\n');
  push(codeBlock(rand) + '\n');
  push(list(rand, false) + '\n');
  push(taskList(rand) + '\n');
  push('行内代码 `const a = 1` 与公式 $E = mc^2$，以及行间公式：\n\n$$\n\\int_0^1 x^2 dx = \\frac{1}{3}\n$$\n\n');
  push('本地图片（不存在时走占位，不报错）：\n\n![本地图](img/yellowcat.png)\n\n');
  push('远程图片（默认被拦截）：\n\n![远程图](https://example.com/remote.png)\n\n');

  // 剩下的按节灌水，直到达到目标体积
  while (size < bytes) {
    section += 1;
    const level = section % 3 === 0 ? '##' : '###';
    push(`${level} ${section}、${WORDS[section % WORDS.length]}\n\n`);
    push(sentence(rand, 40) + '\n\n');
    if (section % 5 === 0) push(table(rand) + '\n');
    if (section % 7 === 0) push(codeBlock(rand) + '\n');
    if (section % 4 === 0) push(list(rand, section % 8 === 0) + '\n');
    if (section % 11 === 0) push(taskList(rand) + '\n');
    if (section % 9 === 0) push('> ' + sentence(rand, 20) + '\n\n');
    if (section % 13 === 0) push('公式 $x_{' + section + '}^2$ 与 `code_' + section + '`。\n\n');
  }

  return { text: out.join(''), sections: section + 1, bytes: size };
}

/**
 * 生成一份「整篇只有一个 Markdown 表格」的文档，用来测 render.js 的「单巨块」分支：
 * 渲染后顶层只有一个 <table>，splitTopLevel 切不开（chunks=1）→ 拒绝渲染并提示。
 */
export function makeSingleTableMarkdown({ bytes = 4 * 1024 * 1024, seed = 5 } = {}) {
  const rand = rng(seed);
  const head = '| 序号 | 类别 | 说明 A | 说明 B |\n| ---: | --- | --- | --- |\n';
  const out = [head];
  let size = Buffer.byteLength(head, 'utf8');
  let rows = 0;
  while (size < bytes) {
    const row =
      `| ${rows + 1} | ${WORDS[rows % WORDS.length]} | ${sentence(rand, 10)} | ${sentence(rand, 10)} |\n`;
    out.push(row);
    size += Buffer.byteLength(row, 'utf8');
    rows += 1;
  }
  return { text: out.join(''), rows, bytes: size };
}

/* ── CLI ────────────────────────────────────────────────── */

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCli) {
  const arg = (name, def) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
  };
  const mb = Number(arg('mb', '15'));
  const seed = Number(arg('seed', '1'));
  const shape = arg('shape', 'mixed');
  const out = path.resolve(
    arg('out', path.join(ROOT, `.tmp/大文档-${mb}mb.md`))
  );

  if (!Number.isFinite(mb) || mb <= 0) {
    console.error('--mb 需要是正数');
    process.exit(1);
  }
  if (shape !== 'mixed' && shape !== 'table') {
    console.error('--shape 只支持 mixed（默认，混合元素）或 table（整篇一张表）');
    process.exit(1);
  }

  const bytes = mb * 1024 * 1024;
  const built = shape === 'table'
    ? makeSingleTableMarkdown({ bytes, seed })
    : makeBigMarkdown({ bytes, seed });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, built.text, 'utf8');

  console.log(`已生成 ${out}`);
  if (shape === 'table') {
    console.log(`  实际 ${(built.bytes / 1024 / 1024).toFixed(2)}MB，单个表格 ${built.rows} 行`);
  } else {
    console.log(`  实际 ${(built.bytes / 1024 / 1024).toFixed(2)}MB，${built.sections} 个章节，${built.text.split('\n').length} 行`);
  }
  console.log('  测完可删；.tmp/ 不进版本库。');
}
