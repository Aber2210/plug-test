// client-core/private-host.js 参数化单测（A-103 / A-125 单源内网地址过滤）
// 运行：node --test tests/shared/private-host.test.mjs   （无需特殊 flag 或外部网络）
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPrivateHost, isPrivateIp } from "../../client-core/private-host.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// [输入, 期望, 说明]：覆盖 90+ 形态（含主控首评绕过向量 localhost. / [::ffff:7f00:1]）
const HOST_VECTORS = [
  // 域名类（大小写、空白、尾点、子域、相似域名不误伤）
  ["localhost", true, "localhost"],
  ["localhost.", true, "A-103 首评绕过向量 localhost."],
  ["LOCALHOST.", true, "大写 localhost."],
  ["  LocalHost.  ", true, "带空白与混合大小写"],
  ["sub.localhost", true, ".localhost 子域"],
  ["sub.localhost.", true, ".localhost 尾点子域"],
  ["foo.local", true, ".local mDNS"],
  ["printer.internal", true, ".internal"],
  ["localhost.evil.com", false, "localhost 前缀公网域名不误伤"],
  ["notlocalhost", false, "notlocalhost 不误伤"],
  ["example.com", false, "普通公网域名"],
  ["", true, "空 hostname 失败关闭"],
  // IPv4 标准/回环/私网/链路本地/CGNAT/未指定/组播保留
  ["127.0.0.1", true, "IPv4 回环"],
  ["127.255.255.254", true, "127/8 全段回环"],
  ["127.1", true, "inet_aton 缩写 127.1"],
  ["10.0.0.1", true, "10/8 私网"],
  ["10.255.255.255", true, "10/8 边界"],
  ["11.0.0.1", false, "11/8 公网对照"],
  ["172.15.255.255", false, "172.16/12 下界外"],
  ["172.16.0.1", true, "172.16/12 下界"],
  ["172.31.255.255", true, "172.16/12 上界"],
  ["172.32.0.1", false, "172.16/12 上界外"],
  ["192.168.0.1", true, "192.168/16"],
  ["192.169.0.1", false, "192.169 公网对照"],
  ["169.254.169.254", true, "云元数据 link-local"],
  ["169.253.0.1", false, "169.253 非链路本地"],
  ["100.64.0.1", true, "CGNAT 下界"],
  ["100.127.255.255", true, "CGNAT 上界"],
  ["100.128.0.1", false, "CGNAT 上界外"],
  ["100.63.255.255", false, "CGNAT 下界外"],
  ["0.0.0.0", true, "未指定 0.0.0.0"],
  ["0", true, "整数 0"],
  ["0.1.2.3", true, "0/8 段"],
  ["2130706433", true, "十进制整数 127.0.0.1"],
  ["0x7f000001", true, "十六进制 127.0.0.1"],
  ["0X7F000001", true, "大写十六进制前缀"],
  ["0177.0.0.1", true, "八进制 0177 = 127"],
  ["0170.0.0.1", false, "合法八进制 0170 = 120 为公网段"],
  ["192.0.2.10", true, "TEST-NET-1 保留段"],
  ["198.18.0.1", true, "benchmark 198.18/15"],
  ["198.19.1.1", true, "benchmark 上界"],
  ["198.20.0.1", false, "benchmark 外对照"],
  ["198.51.100.5", true, "TEST-NET-2"],
  ["203.0.113.5", true, "TEST-NET-3"],
  ["224.0.0.1", true, "IPv4 组播"],
  ["239.255.255.255", true, "IPv4 组播上界"],
  ["240.0.0.1", true, "240/4 保留段"],
  ["255.255.255.255", true, "受限广播"],
  ["8.8.8.8", false, "公网 8.8.8.8"],
  ["1.1.1.1", false, "公网 1.1.1.1"],
  ["999.1.1.1", false, "非合法 IPv4 字面量"],
  // IPv6 回环/未指定/ULA/链路本地/组播/IPv4 内嵌全形态
  ["::1", true, "::1 裸写"],
  ["[::1]", true, "::1 方括号"],
  ["0:0:0:0:0:0:0:1", true, "::1 完整八组"],
  ["[0:0:0:0:0:0:0:1]", true, "::1 方括号完整八组"],
  ["::", true, ":: 未指定"],
  ["[::]", true, "[::] 方括号未指定"],
  ["0:0:0:0:0:0:0:0", true, "未指定完整八组"],
  ["fe80::1", true, "fe80 链路本地裸写"],
  ["[fe80::1]", true, "fe80 方括号"],
  ["[FE80::ABCD:EF01:2345:6789]", true, "大写链路本地"],
  ["[fe90::1]", true, "fe90 在 fe80/10 内"],
  ["[febf::ffff]", true, "febf 为 fe80/10 上界"],
  ["[fec0::1]", false, "fec0 不在 fe80/10 内"],
  ["[fc00::1]", true, "fc00 ULA"],
  ["[fd00::1234:abcd]", true, "fd00 ULA"],
  ["[fdff:ffff::1]", true, "ULA 上界"],
  ["[fbff::1]", false, "fbff 不在 fc00/7 内"],
  ["[ff02::1]", true, "IPv6 组播"],
  ["[::ffff:7f00:1]", true, "A-103 首评绕过向量 [::ffff:7f00:1]"],
  ["::ffff:7f00:1", true, "::ffff:7f00:1 无方括号"],
  ["[::ffff:7F00:0001]", true, "大写/补零十六进制对"],
  ["[::ffff:127.0.0.1]", true, "::ffff 点分 IPv4"],
  ["[::FFFF:127.0.0.1]", true, "大写前缀点分 IPv4"],
  ["::ffff:10.0.0.1", true, "::ffff:10.0.0.1"],
  ["::ffff:a00:1", true, "10.0.0.1 十六进制对 a00:1"],
  ["[::ffff:0:7f00:1]", true, "IPv4-translated ::ffff:0:7f00:1"],
  ["[::ffff:169.254.169.254]", true, "IPv4-mapped 元数据地址"],
  ["[::ffff:808:808]", false, "::ffff:8.8.8.8 公网映射不误伤"],
  ["::7f00:1", true, "IPv4-compatible ::7f00:1"],
  ["::127.0.0.1", true, "IPv4-compatible 点分尾"],
  ["::808:808", false, "IPv4-compatible 公网 ::8.8.8.8 不误伤"],
  ["[64:ff9b::7f00:1]", true, "NAT64 内嵌 127.0.0.1"],
  ["[64:ff9b::c0a8:101]", true, "NAT64 内嵌 192.168.1.1"],
  ["[64:ff9b::808:808]", false, "NAT64 内嵌 8.8.8.8 不误伤"],
  ["[2002:7f00:1::]", true, "6to4 内嵌 127.0.0.1"],
  ["[2002:808:808::]", false, "6to4 内嵌公网不误伤"],
  ["[2001:4860:4860::8888]", false, "Google 公网 IPv6"],
  ["[2606:4700:4700::1111]", false, "Cloudflare 公网 IPv6"],
  ["[fe80::1%25eth0]", true, "带 zone id 的链路本地"],
];

test("isPrivateHost 覆盖 90+ 私网/回环/保留与公网对照向量", () => {
  assert.ok(HOST_VECTORS.length >= 90, `向量数量 ${HOST_VECTORS.length} 应 ≥90`);
  for (const [input, expected, label] of HOST_VECTORS) {
    assert.equal(isPrivateHost(input), expected, `${label}: isPrivateHost(${JSON.stringify(input)}) 期望 ${expected}`);
  }
});

test("WHATWG new URL() 规范化后的 hostname 全部拦截首评绕过形态", () => {
  const urls = [
    "http://localhost.:23310/canary",
    "http://LOCALHOST.:23310/",
    "http://[::ffff:127.0.0.1]:23310/canary",
    "http://[::ffff:7f00:1]:23310/",
    "http://2130706433:23310/",
    "http://0x7f000001:23310/",
    "http://0177.0.0.1:23310/",
    "http://127.1:23310/",
    "http://0:23310/",
    "http://0.0.0.0:23310/",
    "http://[::1]:23310/",
    "http://[::]:23310/",
  ];
  for (const u of urls) {
    const parsed = new URL(u);
    assert.equal(isPrivateHost(parsed.hostname), true, `${u} -> hostname=${parsed.hostname} 应判内网`);
  }
});

test("isPrivateIp 供 socket DNS lookup 钩子使用：全记录非公开即拒、公网放行、非法失败关闭", () => {
  const cases = [
    ["127.0.0.1", true], ["10.1.2.3", true], ["169.254.169.254", true], ["192.168.1.5", true],
    ["100.65.1.1", true], ["0.0.0.0", true], ["8.8.8.8", false], ["93.184.216.34", false],
    ["::1", true], ["::", true], ["fe80::dead:beef", true], ["fd12::1", true], ["ff02::1", true],
    ["::ffff:127.0.0.1", true], ["::ffff:7f00:1", true], ["::ffff:8.8.8.8", false],
    ["2001:4860:4860::8888", false], ["2606:4700:4700::1111", false],
    ["", true], ["not-an-ip", true], ["[::1]", true],
  ];
  for (const [ip, want] of cases) assert.equal(isPrivateIp(ip), want, `isPrivateIp(${ip})`);
});

test("单源结构：client-core 纯 ESM 零 Node/DOM 依赖，js/ai.js 与 extract.ts 共同 import，U-110 超时文案对齐", () => {
  const coreSrc = fs.readFileSync(path.join(REPO, "client-core", "private-host.js"), "utf8");
  assert.ok(!/from\s+["']node:|require\s*\(|chrome\.|window\.|document\./.test(coreSrc), "private-host.js 不得依赖 node:/chrome/DOM API");

  const aiSrc = fs.readFileSync(path.join(REPO, "js", "ai.js"), "utf8");
  assert.ok(aiSrc.includes("from '../client-core/private-host.js'"), "js/ai.js 必须 import 单源模块");
  assert.ok(!/^function isPrivateHost\(/m.test(aiSrc), "js/ai.js 不得再保留本地 isPrivateHost 副本");
  assert.ok(aiSrc.includes("redirect: 'manual'"), "js/ai.js 抓取必须 redirect:'manual'");

  const exSrc = fs.readFileSync(path.join(REPO, "server", "src", "services", "extract.ts"), "utf8");
  assert.ok(exSrc.includes('from "../../../client-core/private-host.js"'), "extract.ts 必须 import 单源模块");
  assert.ok(!/^  let h = String\(hostname.*toLowerCase/m.test(exSrc), "extract.ts 不得保留旧本地正则副本");
  assert.ok(exSrc.includes("safeFetch("), "extract.ts 必须使用连接期安全 safeFetch");

  assert.ok(aiSrc.includes("errMsg('err.ai.readTimeout', FETCH_TIMEOUT_MS / 1000)"), "U-110 readTimeout 文案必须跟随 FETCH_TIMEOUT_MS/1000");
  assert.ok(!aiSrc.includes("errMsg('err.ai.readTimeout', 12)"), "U-110 不得残留写死 12 秒文案");
});
