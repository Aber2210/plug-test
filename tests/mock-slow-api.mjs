// A-11 测试桩：首个 /api/v2/me/usage 请求挂死（模拟服务端半死），其余请求正常返回。
// 注意：不能所有请求都挂死——Chrome 对同一源只有 6 个连接，挂满后重试会排队超时，
// 那是测试桩造成的假失败，不是产品行为。
// 用法: node tests/mock-slow-api.mjs <port> [hangCount=1]
import http from 'node:http';

const port = Number(process.argv[2] || 0);
const hangCount = Number(process.argv[3] || 1);
let hits = 0;

const usage = {
  plan: 'pro', planName: 'Pro', status: 'active',
  entitlements: { syncTabs: true, syncReadlater: true, devices: 2, aiAssistant: true },
  usage: { bytesUsed: 1024 }, quotaBytes: 1048576, davBytes: 0, tokens: 1,
  snapshots: { count: 1, bytes: 512 }, aiSessions: { count: 2, bytes: 512 },
  ai: { used: 12, quota: 300, daily: true, date: '2026-11-25' },
  createdAt: 1700000000, serverVersion: '5.0.0-s2',
};

http.createServer((req, res) => {
  const url = req.url || '';
  if (url.startsWith('/__stats')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ hits, hangCount }));
    return;
  }
  if (url.startsWith('/api/v2/me/usage')) {
    hits++;
    if (hits <= hangCount) return;            // 只挂最开始的那几次
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(usage));
    return;
  }
  if (url.startsWith('/api/v2/plans')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"plans":{},"paymentChannels":[]}');
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end('{"error":{"code":"NOT_FOUND"}}');
}).listen(port, '127.0.0.1', () => console.log('mock-slow-api on', port, 'hang', hangCount));
