// 拖入打开（PRD 4.2 / PLAN 6.2）。
//
// Tauri v2 的拖放事件走 window 事件通道：`tauri://drag-enter` / `drag-over` /
// `drag-drop` / `drag-leave`，payload 形如 { paths, position }。
// `core:default` 已含 `core:event:default`（allow-listen），订阅不需要新增权限。
//
// 不在这里 import app.js（会成环）：由调用方传回调进来。

import { fileStat, errKind, errText } from './ipc.js';
import { toast, toFwdPath, dirName } from './dom.js';

const EV = window.__TAURI__ && window.__TAURI__.event ? window.__TAURI__.event : null;

function setOver(on) {
  document.body.classList.toggle('is-dragover', !!on);
}

/**
 * @param {{ onFolder: (dir: string) => Promise<void>,
 *           onFile: (path: string, dir: string) => Promise<void> }} h
 * @returns {Promise<boolean>} 是否真的订阅上了
 */
export async function initDragDrop(h) {
  if (!EV) return false;

  const run = async (paths) => {
    const list = (paths || []).map(toFwdPath).filter(Boolean);
    if (!list.length) return;
    if (list.length > 1) {
      toast('一次只能拖入一个文件夹或一份 Markdown 文档', 'warn');
      return;
    }

    const p = list[0];
    // 扩展名与后端 MD_EXTS / 文件关联保持一致：.md 与 .markdown 都算
    if (/\.(md|markdown)$/i.test(p)) {
      await h.onFile(p, dirName(p));
      return;
    }

    // 不带 Markdown 后缀：区分「文件夹」与「别的文件」。
    // 复用 file_stat——它对目录返回 kind = 'not_a_file'，不需要新增命令。
    try {
      await fileStat(p);
      toast('只能拖入文件夹或 .md / .markdown 文件', 'warn');
    } catch (e) {
      if (errKind(e) === 'not_a_file') {
        await h.onFolder(p);
      } else {
        toast('无法打开：' + errText(e), 'warn');
      }
    }
  };

  const on = (name, fn) => EV.listen(name, fn);

  await on('tauri://drag-enter', () => setOver(true));
  await on('tauri://drag-over', () => setOver(true));
  await on('tauri://drag-leave', () => setOver(false));
  await on('tauri://drag-drop', (e) => {
    setOver(false);
    const paths = e && e.payload ? e.payload.paths : null;
    run(paths).catch((err) => toast('拖入打开失败：' + errText(err), 'warn'));
  });

  return true;
}
