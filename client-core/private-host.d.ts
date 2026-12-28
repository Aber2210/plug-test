/**
 * 判断 hostname（new URL().hostname 或直接字符串）是否属于内网/私有/回环/链路本地/CGNAT/保留段。
 */
export function isPrivateHost(hostname: unknown): boolean;

/**
 * 判断 DNS 解析得到的 IP 字符串是否非公开（供 socket lookup 钩子使用）。
 */
export function isPrivateIp(address: unknown): boolean;
