# 内置字体子集化 + 按 SIL OFL 保留字体名条款改名。
#
# 为什么要改名：OFL 1.1 第 3 条规定，修改版（subsetting 属于修改）不得使用原字体的
# 保留字体名（Reserved Font Name），除非获得版权方书面许可。两款上游字体的 nameID 0
# 都声明了保留名：
#   LXGW WenKai 1.530 -> '霞鹜','霞鶩','落霞孤鹜','落霞孤鶩','LXGW'
#   Source Han Serif CN 2.003 -> 'Source'
# 因此本脚本在子集化后重写 nameID 1/3/4/6/16，把「呈现给用户的主字体名」换成
# 本软件自有名称（MiaoReader WenKai / MiaoReader Serif SC），同时原样保留版权行（nameID 0）与厂商信息（nameID 8/9/11/12），
# 并在 nameID 13 里写明这是修改版及其依据。许可证全文见 src-tauri/THIRD-PARTY-NOTICES.txt。
# 注：字体注册名沿用历史前缀 MiaoReader（MiaoReader WenKai / MiaoReader Serif SC），
# 不随产品改名而重生成二进制——改它需要重跑本脚本并同步许可声明与产物断言，属独立改动。
#
# 用法：
#   python scripts/build-fonts.py lxgw   <源字体.ttf> <输出.woff2>
#   python scripts/build-fonts.py serif  <源字体.otf> <输出.woff2>
#
# 源字体下载地址（版本号必须与下方 VERSION 一致，否则版权行年份可能对不上）：
#   lxgw : https://github.com/lxgw/LxgwWenKai/releases  LXGWWenKai-Regular.ttf v1.530
#   serif: https://github.com/adobe-fonts/source-han-serif/releases  SourceHanSerifCN-Regular.otf 2.003
import sys

from fontTools import subset as font_subset
from fontTools.ttLib import TTFont

# 每款字体的上游元数据与子集版新名。改名只动「主字体名」，版权与厂商信息一律保留。
FAMILIES = {
    'lxgw': {
        'latin': 'MiaoReader WenKai',
        'cjk': '瞄楷',
        'full': 'MiaoReader WenKai Subset',
        'ps': 'MiaoReaderWenKai-Subset',
        'unique': 'MiaoReader WenKai Subset;1.0;2026;MiaoReader',
        'origin': 'LXGW WenKai 1.530',
        'reserved': ['霞鹜', '霞鶩', '落霞孤鹜', '落霞孤鶩', 'LXGW'],
    },
    'serif': {
        'latin': 'MiaoReader Serif SC',
        'cjk': '瞄宋',
        'full': 'MiaoReader Serif SC Subset',
        'ps': 'MiaoReaderSerifSC-Subset',
        'unique': 'MiaoReader Serif SC Subset;1.0;2026;MiaoReader',
        'origin': 'Source Han Serif CN 2.003',
        'reserved': ['Source'],
    },
}

NOTICE = (' This is a subset (Modified Version) of {origin}, renamed to avoid the Reserved '
          'Font Name(s) declared by the original copyright holder, as required by the SIL Open '
          'Font License, Version 1.1, section 3. The original copyright notice is retained in '
          'name ID 0. Full license text: THIRD-PARTY-NOTICES.txt.')


def charset():
    """子集字符集：ASCII + GB2312 全字 + 常用标点符号 + 少量兜底生僻字。

    与首版 subset.py 保持一致——换字符集会让已排版好的文档少字，属于产品变更而非构建变更。
    """
    chars = {chr(c) for c in range(0x20, 0x7F)}
    for high in range(0xA1, 0xF8):
        for low in range(0xA1, 0xFF):
            try:
                chars.add(bytes([high, low]).decode('gb2312'))
            except UnicodeDecodeError:
                pass
    chars.update('—…·“”‘’、。，；：？！（）《》【】〈〉「」『』'
                 '─━│┌┐└┘├┤┬┴┼←→↑↓✓✗★☆●○◆◇■□※§¶†‡€£¥°℃±×÷≠≤≥∞')
    chars.update('〇丿亅亠冫冖讠讣仃憔悴拗绽曙晖瞰瞑镌镂铿锵')
    return chars


def rename(font, cfg):
    """重写主字体名，保留版权行；顺手把子集事实写进 nameID 13。"""
    name = font['name']
    notice = name.getDebugName(13) or ''
    for rec in list(name.names):
        nid = rec.nameID
        new = None
        if nid in (1, 16):
            # 中文语言记录用中文新名，其余（含 0x0409 英文）用拉丁新名。
            new = cfg['cjk'] if rec.langID in (0x0804, 0x0404, 0x0C04, 0x1404) else cfg['latin']
        elif nid == 4:
            new = cfg['cjk'] if rec.langID in (0x0804, 0x0404, 0x0C04, 0x1404) else cfg['full']
        elif nid == 6:
            new = cfg['ps']
        elif nid == 3:
            new = cfg['unique']
        elif nid == 13:
            new = notice + NOTICE.format(origin=cfg['origin'])
        if new is not None:
            name.setName(new, nid, rec.platformID, rec.platEncID, rec.langID)
    # 子集版没有 nameID 16 的情况（老字体）：补一条，避免 Windows 排版族名缺失。
    if name.getDebugName(16) is None:
        name.setName(cfg['latin'], 16, 3, 1, 0x409)


def verify(path, cfg):
    """生成后自检：主字体名里不得再出现上游保留名。"""
    font = TTFont(path)
    bad = []
    for nid in (1, 4, 6, 16):
        value = font['name'].getDebugName(nid) or ''
        for word in cfg['reserved']:
            if word.lower() in value.lower():
                bad.append(f'nameID {nid} = {value!r} 仍含保留名 {word!r}')
    if not font['name'].getDebugName(0):
        bad.append('nameID 0（版权行）缺失，OFL 要求保留')
    if 'SIL Open Font License' not in (font['name'].getDebugName(13) or ''):
        bad.append('nameID 13 未声明 OFL 许可')
    return bad


def main():
    if len(sys.argv) != 4 or sys.argv[1] not in FAMILIES:
        print(__doc__ or '')
        sys.exit('用法：python scripts/build-fonts.py {lxgw|serif} <源字体> <输出.woff2>')
    key, src, dst = sys.argv[1], sys.argv[2], sys.argv[3]
    cfg = FAMILIES[key]

    chars = charset()
    font = TTFont(src)
    opts = font_subset.Options()
    opts.flavor = 'woff2'
    opts.desubroutinize = True          # CFF 字体（OTF）必需，否则子程序引用错乱
    opts.layout_features = ['*']        # 保留全部 OpenType 特性
    opts.name_IDs = ['*']
    opts.name_legacy = True
    opts.name_languages = ['*']
    opts.notdef_outline = True
    opts.recalc_bounds = True
    subsetter = font_subset.Subsetter(options=opts)
    subsetter.populate(unicodes=[ord(c) for c in chars])
    subsetter.subset(font)

    rename(font, cfg)
    font.flavor = 'woff2'
    font.save(dst)

    bad = verify(dst, cfg)
    print(f'{src} -> {dst}  chars={len(chars)}  name={cfg["latin"]}')
    if bad:
        for b in bad:
            print('  [FAIL]', b)
        sys.exit(1)
    print('  自检通过：主名已无保留名，版权行与 OFL 声明齐全')


if __name__ == '__main__':
    main()
