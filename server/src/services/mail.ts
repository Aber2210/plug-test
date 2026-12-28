import { chmodSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyBaseLogger } from "fastify";
import nodemailer from "nodemailer";
import type { AppConfig } from "../config.js";
import type { SmtpConfig } from "./runtime-config.js";

/**
 * MailProvider（01 §5.1 / ADR-2）：邮件驱动抽象。同一驱动同时服务验证码、支付回执与通知。
 * - 沙箱驱动（非 prod 默认，或 prod 显式设 MOOX_ALLOW_OUTBOX_MAIL=1）：pino 日志只记 email 与 otpType
 *   （不记 OTP 明文），OTP 明文只落盘到 data/outbox/YYYYMMDD.json（JSON 数组）供联调取码；
 *   落盘文件权限 0o600，并顺手清理超过 7 天的旧 outbox 文件。
 * - SMTP 驱动（R9 接线）：nodemailer 真实发信；配置读取顺序 = app_config ← env（RuntimeConfig.smtpConfig）。
 * - 生产 fail-closed（N-107）：NODE_ENV==='production' 且 MOOX_ALLOW_OUTBOX_MAIL!=='1' 且最终落到
 *   沙箱驱动时，抛 code='SMTP_NOT_CONFIGURED'、statusCode=503 的错误，绝不写 outbox、绝不返回成功。
 *   （注意：better-auth runInBackgroundOrAwait 会吞回调异常，OTP 发码端点的非 2xx 由 auth.ts hooks.before 预检保证。）
 *
 * R9 热更新语义：createMailProvider 返回 RuntimeMailProvider——每次发信按当前运行时配置选择
 * 驱动（管理台保存 SMTP 后即时生效，无需重启）；未配置 host 时回落沙箱落盘驱动。
 * 安全红线：SMTP pass 只在服务端内存出现，任何响应/日志绝不回显。
 */

export type OtpType = "sign-in" | "email-verification" | "forget-password" | "change-email";

export interface MailProvider {
  /** better-auth emailOTP 插件的发码回调（签名与官方一致） */
  sendVerificationOTP(params: { email: string; otp: string; type: OtpType }): Promise<void>;
  /** 通用发信接口（支付回执/通知使用；沙箱驱动同样落 outbox 便于联调） */
  sendMail(params: { to: string; subject: string; text: string }): Promise<void>;
}

/** R9：SMTP 发送测试（未配置时抛 MailNotConfiguredError → 路由层映射 400） */
export interface MailTester {
  sendTestMail(to: string): Promise<void>;
}

/** SMTP 未配置（沙箱驱动下请求真实发信）——管理台 mail/test 映射 400 SMTP_NOT_CONFIGURED */
export class MailNotConfiguredError extends Error {
  constructor() {
    super("SMTP 未配置");
  }
}

/** N-107 沙箱落盘生产门：NODE_ENV==='production' 且 MOOX_ALLOW_OUTBOX_MAIL!=='1' 时拒绝写盘并抛 SMTP_NOT_CONFIGURED/503 */
function assertSandboxMailAllowed(): void {
  if (process.env.NODE_ENV === "production" && process.env.MOOX_ALLOW_OUTBOX_MAIL !== "1") {
    const err = new Error("SMTP 未配置，生产环境禁止沙箱邮件落盘（显式设置 MOOX_ALLOW_OUTBOX_MAIL=1 才允许）") as Error & {
      code: string;
      statusCode: number;
      status: string;
    };
    err.code = "SMTP_NOT_CONFIGURED";
    err.statusCode = 503;
    err.status = "SERVICE_UNAVAILABLE";
    throw err;
  }
}

const TYPE_LABEL: Record<OtpType, string> = {
  "sign-in": "登录验证码",
  "email-verification": "邮箱验证码",
  "forget-password": "密码重置验证码",
  "change-email": "换绑邮箱验证码",
};

/** 沙箱驱动：写日志 + 落盘。outbox 文件为 JSON 数组，按天分文件（YYYYMMDD.json）。 */
export class SandboxMailProvider implements MailProvider {
  #outboxDir: string;
  #logger: FastifyBaseLogger;
  /** 进程内串行化落盘（read-modify-write 不可并发） */
  #chain: Promise<void> = Promise.resolve();

  constructor(outboxDir: string, logger: FastifyBaseLogger) {
    this.#outboxDir = outboxDir;
    this.#logger = logger;
    mkdirSync(outboxDir, { recursive: true });
  }

  async sendVerificationOTP(params: { email: string; otp: string; type: OtpType }): Promise<void> {
    assertSandboxMailAllowed();
    const label = TYPE_LABEL[params.type];
    // 安全基线（N-107 事实注释）：pino 日志只记 email 与 otpType（不记 OTP 明文）；OTP 明文只落 outbox JSON 文件
    this.#logger.info({ email: params.email, otpType: params.type }, `[沙箱邮件] ${label}已生成`);
    await this.#append({
      at: new Date().toISOString(),
      email: params.email,
      otp: params.otp,
      type: params.type,
    });
  }

  async sendMail(params: { to: string; subject: string; text: string }): Promise<void> {
    assertSandboxMailAllowed();
    this.#logger.info({ to: params.to, subject: params.subject }, "[沙箱邮件] 已生成");
    await this.#append({ at: new Date().toISOString(), email: params.to, subject: params.subject, text: params.text });
  }

  async #append(entry: Record<string, string>): Promise<void> {
    assertSandboxMailAllowed();
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const file = join(this.#outboxDir, `${day}.json`);
    const run = () => {
      let arr: unknown[] = [];
      try {
        arr = JSON.parse(readFileSync(file, "utf8")) as unknown[];
        if (!Array.isArray(arr)) arr = [];
      } catch {
        /* 首条 */
      }
      arr.push(entry);
      // 保持 JSON 数组格式（smoke/xcheck 按数组读取）；0600 权限 + 容错 chmod（Windows 忽略失败）
      writeFileSync(file, JSON.stringify(arr, null, 2), { encoding: "utf8", mode: 0o600 });
      try { chmodSync(file, 0o600); } catch { /* Windows 或不支持权限位时忽略 */ }
      // N-107 保留清理：按文件名 YYYYMMDD 日期删除超过 7 天的旧 outbox 文件（失败不阻塞本次发信）
      const cutoffDay = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");
      try {
        for (const name of readdirSync(this.#outboxDir)) {
          if (!/^\d{8}\.json$/.test(name)) continue;
          if (name.slice(0, 8) < cutoffDay) {
            try { unlinkSync(join(this.#outboxDir, name)); } catch { /* 单文件清理失败忽略 */ }
          }
        }
      } catch { /* 目录枚举失败忽略 */ }
    };
    // 单封失败只 reject 本次调用方，内部链吞错恢复 resolved，后续邮件不被一次失败永久毒化
    const next = this.#chain.then(run, run);
    this.#chain = next.catch(() => {});
    return next;
  }
}

/** SMTP 驱动（R9 落地：nodemailer 真实发信；验证码与通用通知同一通道） */
export class SmtpMailProvider implements MailProvider {
  #transport: ReturnType<typeof nodemailer.createTransport>;
  #from: string;
  #logger: FastifyBaseLogger;

  constructor(cfg: SmtpConfig, logger: FastifyBaseLogger) {
    this.#logger = logger;
    this.#from = cfg.from || cfg.user;
    // pass 仅从内存配置传入 transport，不落日志（nodemailer 自身也不打印 auth）
    // A-107 ③：显式超时（连接 10s / 握手 10s / 套接字 20s），避免慢 SMTP 拖死发码与后台任务（默认可达 120s/600s）
    this.#transport = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port || 587,
      secure: cfg.secure,
      auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
  }

  async sendVerificationOTP(params: { email: string; otp: string; type: OtpType }): Promise<void> {
    const label = TYPE_LABEL[params.type];
    await this.#send({
      to: params.email,
      subject: `Moox ${label}`,
      // 验证码只进邮件正文，不进日志
      text: `您的 Moox ${label}：${params.otp}\n\n10 分钟内有效。若非本人操作请忽略本邮件。`,
    });
    this.#logger.info({ email: params.email, otpType: params.type }, `[SMTP] ${label}已发送`);
  }

  async sendMail(params: { to: string; subject: string; text: string }): Promise<void> {
    await this.#send(params);
    this.#logger.info({ to: params.to, subject: params.subject }, "[SMTP] 已发送");
  }

  async #send(params: { to: string; subject: string; text: string }): Promise<void> {
    await this.#transport.sendMail({
      from: this.#from,
      to: params.to,
      subject: params.subject,
      text: params.text,
    });
  }
}

/**
 * 运行时驱动选择器（R9）：每次发信读 RuntimeConfig.smtpConfig——
 * host 已配置 → SMTP 驱动（transport 按配置签名缓存，配置变更即重建）；未配置 → 沙箱落盘驱动。
 * 管理台保存 SMTP 即时生效（无需重启）；驱动状态横幅（05 §2.6A）读同一口径（smtpConfigured）。
 */
export class RuntimeMailProvider implements MailProvider, MailTester {
  #sandbox: SandboxMailProvider;
  #logger: FastifyBaseLogger;
  /** SMTP 配置读取器（index.ts 注入 runtime.smtpConfig 绑定；CLI 场景可为 null=恒沙箱） */
  #readConfig: (() => SmtpConfig) | null;
  #smtp: SmtpMailProvider | null = null;
  #smtpSig = "";

  constructor(cfg: AppConfig, logger: FastifyBaseLogger, readConfig: (() => SmtpConfig) | null = null) {
    this.#sandbox = new SandboxMailProvider(cfg.outboxDir, logger);
    this.#logger = logger;
    this.#readConfig = readConfig;
  }

  /** 当前生效驱动（smtpConfigured=false → 沙箱） */
  #current(): { provider: MailProvider; smtpCfg: SmtpConfig | null } {
    const cfg = this.#readConfig?.() ?? null;
    if (cfg && cfg.host.trim()) {
      const sig = JSON.stringify(cfg);
      if (!this.#smtp || sig !== this.#smtpSig) {
        this.#smtp = new SmtpMailProvider(cfg, this.#logger);
        this.#smtpSig = sig;
      }
      return { provider: this.#smtp, smtpCfg: cfg };
    }
    return { provider: this.#sandbox, smtpCfg: null };
  }

  async sendVerificationOTP(params: { email: string; otp: string; type: OtpType }): Promise<void> {
    await this.#current().provider.sendVerificationOTP(params);
  }

  async sendMail(params: { to: string; subject: string; text: string }): Promise<void> {
    await this.#current().provider.sendMail(params);
  }

  /** R9 发送测试：未配置 SMTP → MailNotConfiguredError（路由映射 400）；连接/认证失败原样抛出（映射 502） */
  async sendTestMail(to: string): Promise<void> {
    const { provider, smtpCfg } = this.#current();
    if (!smtpCfg) throw new MailNotConfiguredError();
    if (!(provider instanceof SmtpMailProvider)) throw new MailNotConfiguredError();
    const host = smtpCfg.host;
    await provider.sendMail({
      to,
      subject: "Moox SMTP 测试邮件 / Test mail",
      text: `这是一封来自 Moox 控制台的测试邮件（SMTP ${host}）。\n收到即表示 SMTP 配置可用。\n\nThis is a test mail from the Moox console. If you received it, SMTP works.`,
    });
  }
}

/** 工厂（S1 兼容签名；index.ts 传 runtime 绑定后支持热更新驱动选择） */
export function createMailProvider(
  config: AppConfig,
  logger: FastifyBaseLogger,
  readConfig: (() => SmtpConfig) | null = null,
): RuntimeMailProvider {
  if (config.smtp.host && !readConfig) {
    logger.info("SMTP 已配置（env）——当前无运行时绑定，仍使用沙箱驱动");
  }
  return new RuntimeMailProvider(config, logger, readConfig);
}
