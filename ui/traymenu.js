// 自绘托盘菜单：唯一入口是「退出轻瞄」，点击走后端命令（命令内负责保存窗口状态再退出）。
// 走 window.__TAURI__.core.invoke（withGlobalTauri=true），不引入 @tauri-apps/api。
(function () {
  'use strict';

  var btn = document.getElementById('quit');
  if (!btn) return;

  var tauri = window.__TAURI__;
  var invoke = tauri && tauri.core ? tauri.core.invoke : null;

  btn.addEventListener('click', function () {
    if (!invoke) return;
    invoke('tray_menu_quit', {}).catch(function () { /* 后端退出，正常不会 reject */ });
  });
})();
