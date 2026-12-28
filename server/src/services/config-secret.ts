import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

/**
 * N-118 app_config 敏感字段（aiUpstream.key / smtp.pass）落盘加密：
 * - 密钥：有效会话密钥（initConfigSecret 注入 config.authSecret，或缺省回退 process.env.MOOX_AUTH_SECRET）
 *   经 scryptSync(secret, 'moox-app-config-v1', 32) 派生；dev 空 secret 使用非空开发兜底密钥，绝不落明文；
 * - AES-256-GCM 信封格式：enc-cfg:v1:<ivB64>.<tagB64>.<ctB64>；
 * - 读取遇到信封前缀自动解密；解密失败打 error 日志并保留原字符串不崩；
 * - 只在 #upsert 落库边界加密、在 #loadFromDb 解析后解密，内存 overlay 恒为明文，杜绝二次加密。
 */

const PREFIX = "enc-cfg:v1:";
const SALT = "moox-app-config-v1";

const DEV_FALLBACK_SECRET = "insecure-dev-secret-do-not-use-in-production";
let activeAuthSecret = "";

/** 服务装配时注入有效 authSecret（config.authSecret，开发非空兜底、生产已强校验 ≥32 位） */
export function initConfigSecret(secret: string): void {
  activeAuthSecret = String(secret || "");
}

function deriveKey(): Buffer {
  const secret = activeAuthSecret || process.env.MOOX_AUTH_SECRET || DEV_FALLBACK_SECRET;
  return scryptSync(secret, SALT, 32);
}

export function encryptConfigSecret(plain: string): string {
  if (!plain || plain.startsWith(PREFIX)) return plain;
  const key = deriveKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64")}.${tag.toString("base64")}.${ct.toString("base64")}`;
}

export function decryptConfigSecret(value: string): string {
  if (!value.startsWith(PREFIX)) return value;
  const key = deriveKey();
  try {
    const parts = value.slice(PREFIX.length).split(".");
    const [ivB64, tagB64, ctB64] = parts;
    if (parts.length !== 3 || !ivB64 || !tagB64 || ctB64 === undefined) throw new Error("invalid envelope shape");
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    const pt = Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]);
    return pt.toString("utf8");
  } catch (err) {
    console.error("[config-secret] app_config 敏感值解密失败，保留原字符串：", err instanceof Error ? err.message : String(err));
    return value;
  }
}

/** #loadFromDb 后调用：将内存 overlay 中 aiUpstream.key / smtp.pass 信封解密为明文（浅拷贝不改调用方原对象） */
export function decryptOverlaySecrets(key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const field = key === "aiUpstream" ? "key" : key === "smtp" ? "pass" : null;
  if (!field) return value;
  const obj = value as Record<string, unknown>;
  const v = obj[field];
  if (typeof v !== "string" || !v.startsWith(PREFIX)) return value;
  return { ...obj, [field]: decryptConfigSecret(v) };
}

/** #upsert 落库前调用：仅加密非空敏感字段（返回浅拷贝，内存值保持不变） */
export function encryptOverlaySecrets(key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const field = key === "aiUpstream" ? "key" : key === "smtp" ? "pass" : null;
  if (!field) return value;
  const obj = value as Record<string, unknown>;
  const v = obj[field];
  if (typeof v !== "string" || !v) return value;
  return { ...obj, [field]: encryptConfigSecret(v) };
}
