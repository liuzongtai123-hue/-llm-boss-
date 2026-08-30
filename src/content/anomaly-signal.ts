// ============================================================================
// 异常信号预检（TECH_STACK 8.4 / 铁律 A1、B9）
//
// 这个模块**只报告疑似，不下结论**：
//   - 函数名是 precheck*（预检），不是 detect*（检测出了）
//   - 返回值前两类是 suspected_*（疑似），最后一类 daily_limit_reached
//     是页面白纸黑字写出来的事实文案，但它同样**不决定**要不要停——
//     停不停由 D4 + 编排器决定。
//   - 任何地方都不写 isBlocked / isRisk 这类断言式命名。
//
// 铁律 B9：页面底部常驻的 H3「安全提示」和 omnibus-slider 轮播**不是**风控。
//   本模块用两道防线避免误触发：
//     防线一：关键词只认「请按住滑块 / 拖动滑块 / 安全验证」，「安全提示」不在其中
//     防线二：匹配前先把噪声区块（底部提示、轮播、页脚）的文本从整页文本里剔除
// ============================================================================
import { SEL_EXT, NOISE_HEADING_RE, NOISE_HEADING_TAGS } from './selectors';
import { queryAll, readText, readPageText, isVisible } from './dom-utils';
import type { AnomalySignal } from '../shared/types';

/** 预检只会产出这三种疑似信号，或 null（类型定义在 shared/types.ts） */
export type { AnomalySignal };

/** 关键词表（B9：真风控只认这三类滑块文案） */
export const ANOMALY_PATTERNS: Array<{ signal: AnomalySignal; re: RegExp }> = [
  { signal: 'suspected_login_expired', re: /重新登录|登录已过期|登录状态已失效|请先登录/ },
  { signal: 'suspected_captcha', re: /请按住滑块|拖动滑块|安全验证/ },
  // 2026-08-30 修复：BOSS 真实弹窗文案是「您已达到沟通上限」+「您今天已与150位BOSS沟通，
  // 休息一下，明天再来吧~」——旧正则只认「今日沟通次数…」系列，一个都不命中，导致
  // 达到上限后任务继续跑。补上真实文案的特征词（"已达到沟通上限"/"明天再来"）。
  {
    signal: 'daily_limit_reached',
    re: /今日沟通次数已用完|今日沟通次数已达上限|今日沟通已达上限|已达到沟通上限|已到沟通上限|明天再来|明日再来/,
  },
];

export interface AnomalyPrecheckDetail {
  /** 疑似信号，正常页面为 null */
  signal: AnomalySignal | null;
  /** 命中的原文片段（前后各留一点上下文），供日志与 D4 文本模式取证 */
  matchedText: string | null;
  /** 命中的正则来源描述 */
  matchedBy: string | null;
  /** 本次被剔除的噪声区块数量（B9 防线二的可观测指标） */
  excludedRegions: number;
  /** 剔除噪声后参与匹配的文本长度 */
  scannedLength: number;
  checkedAt: number;
}

/* ---------------------------------------------------------------------------
 * 防线二：剔除噪声区块文本
 * ------------------------------------------------------------------------- */

/** 收集页面上应被忽略的噪声元素：底部安全提示、轮播、页脚 */
export function collectNoiseElements(): Element[] {
  const found = new Set<Element>();

  for (const el of queryAll(SEL_EXT.noiseRegions)) found.add(el);

  // 以「安全提示 / 防骗提示」这类标题为锚，把它所在的整个区块一起排除
  for (const heading of queryAll(NOISE_HEADING_TAGS)) {
    const t = readText(heading);
    if (t && NOISE_HEADING_RE.test(t)) {
      found.add(heading);
      const block = heading.parentElement;
      if (block && block !== document.body) found.add(block);
    }
  }

  return Array.from(found);
}

/** 从整页文本中剔除噪声区块的文本，返回参与匹配的「干净文本」 */
export function stripNoise(pageText: string, noiseElements: Element[]): string {
  const noiseTexts = noiseElements.map(readText).filter((t) => t.length >= 2);
  if (noiseTexts.length === 0) return pageText;

  // 先按行剔除（innerText 环境下最精确）
  const noiseLines = new Set<string>();
  for (const t of noiseTexts) {
    for (const line of t.split('\n')) {
      const s = line.trim();
      if (s.length >= 2) noiseLines.add(s);
    }
  }
  let cleaned = pageText
    .split('\n')
    .filter((line) => !noiseLines.has(line.trim()))
    .join('\n');

  // 再按子串剔除（textContent 环境下没有换行，靠这一步兜底）
  for (const t of noiseTexts) {
    const s = t.trim();
    if (s.length >= 4 && cleaned.includes(s)) cleaned = cleaned.split(s).join(' ');
  }

  return cleaned;
}

/* ---------------------------------------------------------------------------
 * 预检主体
 * ------------------------------------------------------------------------- */

function excerpt(text: string, index: number, len: number, pad = 20): string {
  const start = Math.max(0, index - pad);
  const end = Math.min(text.length, index + len + pad);
  return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

/** 是否存在**可见且有尺寸**的风控滑块容器（元素存在但隐藏不算） */
export function hasVisibleRiskSlider(): boolean {
  return queryAll(SEL_EXT.riskSlider).some((el) => isVisible(el, { requireBox: true }));
}

/**
 * 预检当前页面是否有疑似异常。
 * 正常页面（包括底部常驻「安全提示」、首页轮播）返回 null。
 */
export function precheckAnomaly(): AnomalySignal | null {
  return precheckAnomalyDetail().signal;
}

/** 带取证信息的预检，供侧边栏日志与 D4 文本模式使用 */
export function precheckAnomalyDetail(): AnomalyPrecheckDetail {
  const checkedAt = Date.now();
  const noiseElements = collectNoiseElements();
  const cleaned = stripNoise(readPageText(), noiseElements);

  for (const { signal, re } of ANOMALY_PATTERNS) {
    const m = re.exec(cleaned);
    if (m) {
      return {
        signal,
        matchedText: excerpt(cleaned, m.index, m[0].length),
        matchedBy: `text:${m[0]}`,
        excludedRegions: noiseElements.length,
        scannedLength: cleaned.length,
        checkedAt,
      };
    }
  }

  // 文案没命中，但页面上摆着一个可见的滑块容器 —— 仍然只是「疑似」
  if (hasVisibleRiskSlider()) {
    return {
      signal: 'suspected_captcha',
      matchedText: null,
      matchedBy: 'dom:riskSlider(visible)',
      excludedRegions: noiseElements.length,
      scannedLength: cleaned.length,
      checkedAt,
    };
  }

  return {
    signal: null,
    matchedText: null,
    matchedBy: null,
    excludedRegions: noiseElements.length,
    scannedLength: cleaned.length,
    checkedAt,
  };
}
