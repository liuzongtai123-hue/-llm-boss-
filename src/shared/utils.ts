// 通用工具：睡眠、随机等待、中文文本归一化、岗位键哈希、JD 指纹。
// 这三个 hash 函数由阶段 1 的 Vitest 单测覆盖（src/shared/utils.test.ts）。

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 把未知异常转成可读字符串（全项目统一错误信息提取口径）。
 * 等价于旧的 `e instanceof Error ? e.message : String(e)` 三连重复（曾散落 60+ 处）。
 */
export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** B8：每步操作后随机等待 200-500ms，避免行为特征太机械 */
export const randomDelay = (min = 200, max = 500): Promise<void> =>
  sleep(min + Math.random() * (max - min));

/**
 * 中文文本归一化：
 *  - 去除括号内的内容（含括号）—— 全角（）与半角()都处理
 *    例："腾讯（深圳）有限公司" -> "腾讯有限公司"，"阿里(北京)" -> "阿里"
 *    这是去重稳健性的关键：同一家公司不同页面写法（带/不带城市括号）应当归一
 *  - 去所有空白（含全角空格）
 *  - 全角字符（！-～）转半角
 *  - 转小写、去首尾空白
 */
export function normalize(s: string): string {
  return s
    .replace(/（[^）]*）/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+/g, '')
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/　/g, '')
    .toLowerCase()
    .trim();
}

/** FNV-1a 32 位哈希，返回 8 位十六进制 */
function hashStr(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * 岗位唯一键：同公司同岗位不同 URL 结果相同（阶段 1 验收项）。
 * 注意：仅用 company + title，故意不含 URL，保证跨 URL 去重。
 */
export function hashJobKey(company: string, title: string): string {
  return hashStr(normalize(company) + '|' + normalize(title));
}

/** JD 指纹：取归一化后前 500 字做哈希，用于缓存键与关联校验（C2） */
export function jdFingerprint(jdText: string): string {
  return hashStr(normalize(jdText).slice(0, 500));
}

/**
 * 本地时区日期（YYYY-MM-DD）。
 * 统一「今日已沟通」去重 / daily_communicated_jobs 主键 / 跨天归零的日期口径：
 * 必须与 task-state.ts 的 todayStr() 一致（本地时区），禁止用 UTC 的 toISOString——
 * GMT+8 凌晨 0~8 点 UTC 日期还是昨天，会导致跨天归零与表主键错乱、重复投递。
 */
export function todayLocalStr(): string {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}
