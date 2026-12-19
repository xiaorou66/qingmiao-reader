// 开发期工具：通过 WebView2 远程调试协议（CDP）读取页面状态、调用命令、截图。
// 不进安装包（scripts/ 不在 frontendDist 内）。
//
// 启动方式（必须带调试端口，用 dev:cdp 而不是 start）：
//   npm run dev:cdp        （= tauri dev --config src-tauri/tauri.dev.conf.json）
//
// 用法：
//   node scripts/cdp.js eval "表达式"     在页面里求值（支持 async，会等 Promise），打印 JSON
//   node scripts/cdp.js shot out.png      截当前视口
//   node scripts/cdp.js targets           列出调试目标
//
// 实现要点（踩过的坑）：
// 1. WebView2 的 /json 不列页面目标，Target.getTargets 也可能返回空数组，
//    但 Target.setDiscoverTargets 会推送 Target.targetCreated 事件——靠事件发现目标。
// 2. Target.attachToTarget 在目标已被占用（attached:true）时不返回，改用
//    /devtools/page/<targetId> 端点直连。
// 3. 每条命令都带超时，避免页面无响应时把脚本挂死。
const fs = require('fs');

const PORT = process.env.CDP_PORT || 9222;
const DISCOVER_MS = 600;
const TIMEOUT_MS = Number(process.env.CDP_TIMEOUT || 20000);

async function getJson(path) {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`);
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`);
  return res.json();
}

function connect(url, onEvent) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let seq = 0;
    const pending = new Map();
    ws.addEventListener('open', () =>
      resolve({
        send(method, params = {}) {
          const id = ++seq;
          ws.send(JSON.stringify({ id, method, params }));
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`${method} 超时（${TIMEOUT_MS}ms 无响应）`));
            }, TIMEOUT_MS);
            pending.set(id, {
              res: (v) => {
                clearTimeout(timer);
                res(v);
              },
              rej: (e) => {
                clearTimeout(timer);
                rej(e);
              },
            });
          });
        },
        close() {
          ws.close();
        },
      })
    );
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id === undefined) {
        if (onEvent) onEvent(msg);
        return;
      }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.rej(new Error(msg.error.message));
      else p.res(msg.result);
    });
    ws.addEventListener('error', () =>
      reject(new Error('WebSocket 连接失败（应用没带调试端口启动？请用 npm run dev:cdp）'))
    );
  });
}

async function discoverTargets() {
  const version = await getJson('/json/version');
  const created = [];
  const cdp = await connect(version.webSocketDebuggerUrl, (msg) => {
    if (msg.method === 'Target.targetCreated') created.push(msg.params.targetInfo);
  });
  await cdp.send('Target.setDiscoverTargets', { discover: true });
  await new Promise((r) => setTimeout(r, DISCOVER_MS));
  let infos = created;
  if (!infos.length) {
    const { targetInfos } = await cdp.send('Target.getTargets');
    infos = targetInfos;
  }
  cdp.close();
  return infos;
}

function pickTarget(infos) {
  return (
    infos.find((t) => t.type === 'page' && t.url) ||
    infos.find((t) => t.type === 'page') ||
    infos[0] ||
    null
  );
}

(async () => {
  const [mode, arg] = process.argv.slice(2);

  if (mode === 'targets') {
    const infos = await discoverTargets();
    console.log(
      JSON.stringify(
        infos.map((t) => ({ targetId: t.targetId, type: t.type, title: t.title, url: t.url, attached: t.attached })),
        null,
        2
      )
    );
    return;
  }

  const target = pickTarget(await discoverTargets());
  if (!target) throw new Error('没有可用目标');
  const page = await connect(`ws://127.0.0.1:${PORT}/devtools/page/${target.targetId}`);
  try {
    if (mode === 'eval') {
      const r = await page.send('Runtime.evaluate', {
        expression: arg,
        awaitPromise: true,
        returnByValue: true,
      });
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        console.error(`页面内异常：${d.text} ${d.exception ? d.exception.description || d.exception.value : ''}`);
        process.exitCode = 1;
      } else {
        console.log(JSON.stringify(r.result.value, null, 2));
      }
    } else if (mode === 'shot') {
      const r = await page.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(arg, Buffer.from(r.data, 'base64'));
      console.log(`截图已保存：${arg}`);
    } else {
      console.error('用法：node scripts/cdp.js eval "表达式" | shot out.png | targets');
      process.exitCode = 1;
    }
  } finally {
    page.close();
  }
})().catch((e) => {
  console.error(`[cdp] ${e.message}`);
  process.exitCode = 1;
});
