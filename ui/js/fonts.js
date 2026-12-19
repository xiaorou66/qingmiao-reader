// 正文字体清单（单一事实源）。
// 分两组：系统字体（不占包体，依赖用户机器已装）+ 内置字体（woff2 随包发布）。
// 设置里存的是 id（docFont），CSS 需要的是 font-family 栈（fontStack）。
//
// 内置两款的 stack 用本软件自有注册名（MiaoReader WenKai / MiaoReader Serif SC；界面标「瞄楷 / 瞄宋」），不是上游名。
// 原因：包内是子集化的「修改版」，上游声明了 OFL 保留字体名，修改版不得沿用
// （详见 styles.css 顶部注释与 scripts/build-fonts.py）。id 保持不变，
// 老配置文件里的 'lxgw' / 'source' 仍能命中。

export const DOC_FONTS = [
  { id: 'msyh',   name: '微软雅黑（默认）',   group: 'system',  stack: '"Microsoft YaHei UI", "Microsoft YaHei", sans-serif' },
  { id: 'deng',   name: '等线字体',           group: 'system',  stack: 'DengXian, "Microsoft YaHei", sans-serif' },
  { id: 'simsun', name: '宋体',               group: 'system',  stack: 'SimSun, "宋体", serif' },
  { id: 'lxgw',   name: '瞄楷（霞鹜文楷子集）', group: 'bundled', stack: '"MiaoReader WenKai", "Microsoft YaHei", sans-serif' },
  { id: 'source', name: '瞄宋（思源宋体子集）', group: 'bundled', stack: '"MiaoReader Serif SC", SimSun, serif' },
];

export const DEFAULT_DOC_FONT = 'msyh';

export function isDocFont(id) {
  return DOC_FONTS.some((f) => f.id === id);
}

/** id → CSS font-family 值；未知 id 回退默认，避免老存档写入非法值导致正文无字体。 */
export function fontStack(id) {
  const f = DOC_FONTS.find((x) => x.id === id);
  return (f || DOC_FONTS[0]).stack;
}

export function fontName(id) {
  const f = DOC_FONTS.find((x) => x.id === id);
  return f ? f.name : DOC_FONTS[0].name;
}
