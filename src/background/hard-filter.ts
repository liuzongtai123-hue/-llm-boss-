// ============================================================================
// hard-filter.ts —— 本地确定性硬校验（发送前最后一道防线）
//
// 背景：D1 大模型筛岗是概率性的，可能漏判/误判，导致发送的岗位不符合
// 用户配置（城市/学历/类型/关键词）。这里用**确定性规则**在发送前拦截
// 明显不符合配置的岗位——规则拦截不了的维度（技能契合、薪资面议等）才交给
// D1 软判断。
//
// 职责边界（铁律对齐）：
//  - 本模块是纯函数、无 DOM 依赖，只在 Service Worker 侧调用。
//  - 只做「客观事实比对」：城市包含关系、学历门槛比较、类型关键词、标题关键词。
//  - 所有判断都有明确依据并返回原因字符串，绝不静默。
//
// PRD 合规说明（5.3 容错 + 9.4 架构合规）：
//  - 城市/学历/类型的第一判断责任在「BOSS 页面筛选器（N2/D6）+ D1 LLM」，
//    D1 提示词已含城市/学历/身份硬约束（PRD 5.3 容错条款：筛选器定位失败时
//    "把学历/城市判断并入 D1 由 LLM 承担"）。
//  - 本模块是页面筛选失败、或 LLM 漏判时的**确定性兜底安全网**：它不是"用规则
//    替代 D1 决策节点"（D1 照常调用、照常输出决策日志），而是在 D1 之后追加
//    一层防漏网，保证发出岗位符合用户配置这一硬性要求。
//
// 已知限制：
//  - 薪资：BOSS 用 @font-face PUA 编码薪资数字，textContent 读到的是乱码，
//    无法做确定性的本地薪资解析，薪资维度仍由 D1 参考（软判断）。
// ============================================================================
import type { ConfigRecord, JobBrief, IdentityType } from '../shared/types';

export interface HardFilterResult {
  ok: boolean;
  /** 未通过时列出未通过的原因（可读中文，供日志/报告） */
  reasons: string[];
}

/** 学历等级表（数值越大要求越高） */
const EDU_RANK: Record<string, number> = { 不限: 0, 大专: 1, 本科: 2, 硕士: 3, 博士: 4 };

const IDENTITY_LABEL: Record<IdentityType, string> = {
  fulltime: '全职',
  parttime: '兼职',
  intern: '实习',
};

/** 用户学历等级：education 配置数组中的最高等级；空配置或含"不限"返回 null（不限） */
export function userEduRank(education: string[] | undefined): number | null {
  if (!education || education.length === 0) return null;
  if (education.includes('不限')) return null;
  let rank = -1;
  for (const e of education) {
    const r = EDU_RANK[e];
    if (r != null && r > rank) rank = r;
  }
  return rank >= 0 ? rank : null;
}

/**
 * 从标题+JD 文本提取岗位学历门槛（取最严格要求）。
 * 如"大专及以上学历，本科优先"→ 本科(2)。"学历不限"→ 0（任何学历可投）。
 * 未提及学历 → null（不拦截）。
 */
export function extractEduRequirement(text: string): number | null {
  if (/学历不限|不限学历|专业不限|本科及以上均可/i.test(text)) return 0;
  const ordered: Array<[number, RegExp]> = [
    [4, /博士/],
    [3, /硕士/],
    [2, /本科/],
    [1, /大专/],
  ];
  for (const [rank, re] of ordered) {
    if (re.test(text)) return rank;
  }
  return null;
}

/**
 * 从标题+JD 文本推断岗位类型。
 * 只认明确的「实习/兼职」关键词；未明确返回 null（不拦截，默认按全职处理）。
 */
export function inferJobType(text: string): IdentityType | null {
  if (/实习|intern|实习岗|实习生/i.test(text)) return 'intern';
  if (/兼职/i.test(text)) return 'parttime';
  return null;
}

/** 城市包含匹配：岗位城市与任一配置城市互相包含即通过 */
export function cityMatches(jobCity: string, cities: string[] | undefined): boolean {
  if (!cities || cities.length === 0) return true;
  const c = (jobCity || '').trim();
  if (!c) return true; // 城市未知不拦截（交给 D1）
  return cities.some((x) => {
    const want = (x || '').trim();
    if (!want) return false;
    return c.includes(want) || want.includes(c);
  });
}

/** 标题关键词匹配：标题包含任一配置关键词（子串、大小写不敏感） */
export function keywordMatches(title: string, keywords: string[] | undefined): boolean {
  if (!keywords || keywords.length === 0) return true;
  const t = (title || '').toLowerCase();
  return keywords.some((k) => k && k.trim() && t.includes(k.trim().toLowerCase()));
}

/** 黑名单关键词命中：标题包含任一黑名单词（子串、大小写不敏感）→ 命中即拒投 */
export function blockedKeywordHit(title: string, blocked: string[] | undefined): boolean {
  if (!blocked || blocked.length === 0) return false;
  const t = (title || '').toLowerCase();
  return blocked.some((k) => k && k.trim() && t.includes(k.trim().toLowerCase()));
}

/* ---------------------------------------------------------------------------
 * 薪资硬校验兜底（确定性规则，不依赖 LLM）。
 * BOSS 多数情况下用 @font-face 编码薪资数字，textContent 为乱码 → parse 失败 →
 * 不拦截，交给 D1 视觉判定。但当薪资文本可读时（如"30-50K"、"300-400元/天"），
 * 用确定性规则再卡一次上下限，防止 D1 偶尔漏判高薪岗。
 * ------------------------------------------------------------------------- */

export interface ParsedSalary {
  min: number;
  max: number;
  unit: 'monthly' | 'daily' | 'hourly';
}

/**
 * 从可读薪资文本解析数值范围。
 * 支持的格式示例：
 *   月薪：15-25K、25K以上、25K、25k
 *   日薪：200-300元/天、300元/天
 *   时薪：50-80元/时、80元/小时
 *   年薪：20-30万/年、30万/年（除以 12 转月薪）
 * 无法解析（含乱码/面议）→ 返回 null，不拦截。
 */
export function parseSalaryRange(text: string): ParsedSalary | null {
  // 2026-08-23：归一化补全角破折号/波浪号/连字符（— ～ － – −），
  // 避免「150—200元/天」这类全角符号文本被单值正则误读成 {min:200,max:200}。
  const t = (text || '').replace(/\s+/g, '').replace(/，/g, ',').replace(/[~～—–－−]/g, '-');
  if (!t || /面议|薪资面议|negotiable/i.test(t)) return null;

  // 年薪：xx-xx万/年
  const yearly = /(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)万\/?年?/.exec(t) || /(\d+(?:\.\d+)?)万\/?年/.exec(t);
  if (yearly) {
    const min = Math.round(parseFloat(yearly[1]) * 10000 / 12);
    const max = yearly[2] ? Math.round(parseFloat(yearly[2]) * 10000 / 12) : min;
    return { min: Math.min(min, max), max: Math.max(min, max), unit: 'monthly' };
  }

  // 日薪：xx-xx元/天
  const daily = /(\d+)-(\d+)元\/天/.exec(t) || /(\d+)元\/天/.exec(t);
  if (daily) {
    const min = parseInt(daily[1], 10);
    const max = daily[2] ? parseInt(daily[2], 10) : min;
    return { min: Math.min(min, max), max: Math.max(min, max), unit: 'daily' };
  }

  // 时薪
  const hourly = /(\d+)-(\d+)元\/(?:小时|时)/.exec(t) || /(\d+)元\/(?:小时|时)/.exec(t);
  if (hourly) {
    const min = parseInt(hourly[1], 10);
    const max = hourly[2] ? parseInt(hourly[2], 10) : min;
    return { min: Math.min(min, max), max: Math.max(min, max), unit: 'hourly' };
  }

  // 月薪（阿拉伯数字，无 K 缩写）：25000-30000元/月、25000元/月
  // 2026-08-23 补充：BOSS 部分岗位/详情页展示阿拉伯数字月薪，原实现只认 K 后缀
  // → 解析失败返回 null → 绕过确定性拦截，此类岗位薪资全靠 LLM 判断（不可靠）。
  const monthlyYuan = /(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)元\/月/.exec(t) || /(\d+(?:\.\d+)?)元\/月/.exec(t);
  if (monthlyYuan) {
    const min = parseFloat(monthlyYuan[1]);
    const max = monthlyYuan[2] ? parseFloat(monthlyYuan[2]) : min;
    return { min: Math.min(min, max), max: Math.max(min, max), unit: 'monthly' };
  }

  // 年薪（阿拉伯数字）：200000-300000元/年 → 除以 12 转月薪
  const yearlyYuan = /(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)元\/年/.exec(t) || /(\d+(?:\.\d+)?)元\/年/.exec(t);
  if (yearlyYuan) {
    const min = Math.round(parseFloat(yearlyYuan[1]) / 12);
    const max = yearlyYuan[2] ? Math.round(parseFloat(yearlyYuan[2]) / 12) : min;
    return { min: Math.min(min, max), max: Math.max(min, max), unit: 'monthly' };
  }

  // 月薪：xx-xxK、xxK、xx-xxk
  const monthly = /(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)[kKＫ]/.exec(t) || /(\d+(?:\.\d+)?)[kKＫ]/.exec(t);
  if (monthly) {
    const min = Math.round(parseFloat(monthly[1]) * 1000);
    const max = monthly[2] ? Math.round(parseFloat(monthly[2]) * 1000) : min;
    return { min: Math.min(min, max), max: Math.max(min, max), unit: 'monthly' };
  }

  return null;
}

function salaryUnitLabel(unit: ParsedSalary['unit']): string {
  return { monthly: '元/月', daily: '元/天', hourly: '元/时' }[unit];
}

function formatMoney(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
}

/**
 * 硬校验主入口：城市 / 类型 / 学历 / 关键词 / 薪资（可读时） 五维确定性比对。
 * 任一不符即返回 ok:false + 原因；全部通过返回 ok:true。
 */
export function matchesHardConstraints(job: JobBrief, config: ConfigRecord): HardFilterResult {
  const reasons: string[] = [];

  // 1. 城市（硬约束）
  if (!cityMatches(job.city || '', config.cities)) {
    reasons.push(
      `城市不符（岗位：${job.city || '未知'}，配置：${(config.cities || []).join('/') || '不限'})`,
    );
  }

  // 2. 类型（硬约束：仅当岗位明确标注实习/兼职且与配置矛盾时拦截）
  const textForType = `${job.job_title} ${job.jd_text}`;
  const jobType = inferJobType(textForType);
  if (config.identity_type && jobType && jobType !== config.identity_type) {
    reasons.push(
      `类型不符（岗位为${IDENTITY_LABEL[jobType]}，配置为${IDENTITY_LABEL[config.identity_type]}）`,
    );
  }

  // 3. 学历（硬约束：岗位门槛 ≤ 用户学历）
  const req = extractEduRequirement(textForType);
  const myRank = userEduRank(config.education);
  if (req != null && myRank != null && req > myRank) {
    reasons.push(`学历不符（岗位要求不低于「${rankLabel(req)}」，用户学历为「${(config.education || []).join('/')}」）`);
  }

  // 4. 关键词（硬约束：标题必须包含任一配置关键词）
  if (!keywordMatches(job.job_title, config.job_keywords)) {
    reasons.push(`关键词不符（标题「${job.job_title || '未知'}」不含配置关键词 ${(config.job_keywords || []).join('/')}）`);
  }

  // 4.5 关键词黑名单（硬性排除：标题包含任一黑名单词 → 一律拒投，优先级最高，2026-08-21 新增）
  if (blockedKeywordHit(job.job_title, config.blocked_keywords)) {
    reasons.push(
      `黑名单命中（标题「${job.job_title || '未知'}」包含黑名单词 ${(config.blocked_keywords || []).join('/')}，一律拒投）`,
    );
  }

  // 5. 薪资（硬约束兜底：仅当文本可读、能解析出真实数字时生效）
  const parsed = parseSalaryRange(job.salary_range);
  const salaryCfg = parsed ? config.salary_ranges?.[parsed.unit] : undefined;
  if (parsed && salaryCfg) {
    const unit = salaryUnitLabel(parsed.unit);
    const rangeText = `${formatMoney(parsed.min)}-${formatMoney(parsed.max)}${unit}`;
    // PRD：岗位薪资区间必须「完全落在」用户区间内，任一越界即拦截。
    // 先查上限（岗位区间最高值 > 用户上限 → 高于上限），再查下限
    // （岗位区间最低值 < 用户下限 → 低于下限）。if-else 顺序与原实现一致。
    if (salaryCfg.max > 0 && parsed.max > salaryCfg.max) {
      reasons.push(
        `薪资高于上限（岗位 ${rangeText}，用户期望上限 ${formatMoney(salaryCfg.max)}${unit}）`,
      );
    } else if (salaryCfg.min > 0 && parsed.min < salaryCfg.min) {
      reasons.push(
        `薪资低于下限（岗位 ${rangeText}，用户期望下限 ${formatMoney(salaryCfg.min)}${unit}）`,
      );
    }
  }

  return { ok: reasons.length === 0, reasons };
}

/** 学历等级 → 中文标签（供原因文案） */
function rankLabel(rank: number): string {
  const hit = Object.entries(EDU_RANK).find(([, v]) => v === rank);
  return hit ? hit[0] : String(rank);
}

/* ---------- 测试导出 ---------- */
export const __test__ = { EDU_RANK, IDENTITY_LABEL, parseSalaryRange };
