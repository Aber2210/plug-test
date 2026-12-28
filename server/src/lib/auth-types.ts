import type { betterAuth } from "better-auth";

/** better-auth 实例类型（避免在多处重复 ReturnType 推断） */
export type Auth = ReturnType<typeof betterAuth>;

/**
 * 会话用户的管理域字段（admin 插件写入 user 表；泛型 ReturnType 推断不含插件字段，
 * 业务侧用本形状做结构化窄化——role/banned 由 admin() 插件维护）。
 */
export type MooxUserFields = {
  id: string;
  email: string;
  name: string;
  /** ISO 时间字符串（better-auth user.createdAt）；业务侧用 new Date(...).getTime() 取毫秒 */
  createdAt?: string | Date;
  role?: string | null;
  banned?: boolean | null;
  banReason?: string | null;
};

