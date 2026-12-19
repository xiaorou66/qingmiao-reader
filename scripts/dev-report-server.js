// 开发期临时诊断服务（验证完即删）：接收页面 POST 的报告并追加到 .tmp/dev-report.jsonl。
// 用法：node scripts/dev-report-server.js
const http = require('http');
const fs = require('fs');
const path = require('path');

const OUT = path.resolve(__dirname, '..', '.tmp', 'dev-report.jsonl');
const PORT = Number(process.env.REPORT_PORT || 9333);

fs.mkdirSync(path.dirname(OUT), { recursive: true });

http
  .createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Access-Control-Allow-Origin': '*' });
      res.end();
      return;
    }
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      fs.appendFileSync(OUT, body + '\n');
      console.log(`[report] ${body.length} 字节 → ${OUT}`);
      res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain' });
      res.end('ok');
    });
  })
  .listen(PORT, '127.0.0.1', () => {
    console.log(`[report] 监听 http://127.0.0.1:${PORT}`);
  });
