//client-core: Moox 平台无关客户端内核（Phase 2 抽取，2026-11-11）。
//本文件由 js/common.js 抽取而来，扩展端经 js/common.js re-export 消费；
//真实消费：扩展端经 js/common.js 同源 import 并 re-export（页面/SW/auth/sync 自 js/common.js 引入）；Web 端当前未直接 import 本目录文件（后续若需消费请直接 import 源，vendor 生成物不入库）。
//零依赖：仅 Web 标准API（fetch/crypto/TextEncoder），不含任何 chrome.* 或 IndexedDB。
'use strict';
import { b64 } from './util.js';

// ---------- 导出文件口令加密（整包 AES-GCM；格式 moox-enc:v1:<saltB64>.<ivB64>.<ctB64>） ----------
export const ENC_EXPORT_PREFIX = 'moox-enc:v1:';
export const isEncryptedExport = (v) => typeof v === 'string' && v.startsWith(ENC_EXPORT_PREFIX);

async function deriveFileKey(passphrase, salt) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 150000 },
    key, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function encryptExport(obj, passphrase) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveFileKey(passphrase, salt);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj)));
  return ENC_EXPORT_PREFIX + b64.enc(salt.buffer) + '.' + b64.enc(iv.buffer) + '.' + b64.enc(ct);
}

export async function decryptExport(text, passphrase) {
  const parts = String(text).trim().slice(ENC_EXPORT_PREFIX.length).split('.');
  if (parts.length !== 3) throw new Error('bad envelope');
  const key = await deriveFileKey(passphrase, b64.dec(parts[0]));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64.dec(parts[1]) }, key, b64.dec(parts[2]));
  return JSON.parse(new TextDecoder().decode(plain));
}

// ---------- 加密（口令派生工具；账号域 v5 起不再引用） ----------
// hashPassword 仅保留给导出口令加密一类非账号用途（00 裁决 #1：本机账号域已移除，
// 账号凭据完全交由服务端 better-auth 处理，客户端不再做任何口令哈希）。
const enc = new TextEncoder();
const toHex = (buf) =>
  Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');

export const randomSalt = (bytes = 16) =>
  toHex(crypto.getRandomValues(new Uint8Array(bytes)));

export const hashPassword = async (password, salt, iterations = 100000) => {
  if (!crypto.subtle) throw new Error('WebCrypto unavailable');
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations },
    key, 256);
  return toHex(bits);
};
