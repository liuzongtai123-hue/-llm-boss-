// ============================================================================
// 列表发现进度保护（save / restore）
//
// 背景：发送必须点「立即沟通」，而这是 BOSS 自己触发的**整页跳转**到聊天页，
// 旧列表 DOM 随上下文一起销毁。返回列表也只能是一次整页加载，
// 于是 BOSS 的懒加载列表回到第一屏 —— 滚动位置与已加载的岗位卡片全部丢失。
// 后果有两个：
//   ① 发现进度清零：下一批 N3 又从列表顶部重扫一遍已处理过的岗位；
//   ② 上一批候选岗位的卡片不在 DOM 里，点不到目标卡片（会发错岗或直接失败）。
//
// 方案：离开列表页前把「滚动位置 + 已加载卡片数 + 列表 URL」写入 sessionStorage，
// 返回后按此重新滚动，把懒加载内容补回来并复位滚动条，让发现进度延续。
//
// 职责边界（铁律 A1）：本模块只做机械的「读状态 / 滚动 / 复位滚动条」，
// 一行业务判断都没有；是否要恢复、什么时候恢复由编排器（SW）决定。
// ============================================================================
import { SEL, SEL_EXT } from './selectors';
import { queryAll, queryOne, scrollOnce } from './dom-utils';
import { sleep } from '../shared/utils';

const STORAGE_KEY = 'boss_list_progress_v1';

/**
 * 参与「是否同一个筛选页」判断的查询参数。
 * 只比对筛选相关参数，忽略 BOSS 自带的埋点参数（sid/_t 之类），
 * 避免因无关参数变化而误判为不同页面、白白丢掉进度。
 */
const FILTER_KEYS = [
  'city',
  'jobType',
  'degree',
  'query',
  'salary',
  'experience',
  'position',
  'industry',
  'scale',
  'stage',
] as const;

export interface ListProgressState {
  /** 保存时的列表页 URL（含筛选参数），用于校验恢复是否适用于当前页面 */
  url: string;
  /** 保存时的滚动位置 */
  scrollY: number;
  /** 保存时已加载的岗位卡片数 */
  cardCount: number;
  /** 保存时间戳（毫秒），过期状态不再使用 */
  savedAt: number;
}

export type RestoreReason =
  | 'ok' // 正常恢复到目标卡片数
  | 'already' // 当前已达目标卡片数，只复位滚动条
  | 'no_state' // 没有保存过进度
  | 'stale' // 保存的进度已过期
  | 'url_mismatch' // 当前页面与保存时不是同一个筛选页
  | 'not_list_page' // 当前不在列表页
  | 'no_growth' // 连续滚动无新增（推荐流已到底）
  | 'budget'; // 滚动次数/时间预算用尽

export interface RestoreListResult {
  restored: boolean;
  reason: RestoreReason;
  scrolls: number;
  cardCountBefore: number;
  cardCount: number;
  targetCardCount: number;
  scrollY: number;
  targetScrollY: number;
}

export interface RestoreListOptions {
  /** 显式指定目标状态；缺省则读 sessionStorage。传 null 表示「无状态」 */
  state?: ListProgressState | null;
  /** 最多滚动次数，默认 40（与发现器同量级） */
  maxScrolls?: number;
  /** 连续无新增达到该次数即停，默认 4 */
  maxNoGrowth?: number;
  /** 总时间预算（毫秒），默认 20000 */
  budgetMs?: number;
  /** 每次滚动前的随机间隔下限，默认 120ms */
  minDelayMs?: number;
  /** 每次滚动前的随机间隔上限，默认 320ms */
  maxDelayMs?: number;
  /** 保存的进度超过此时长即视为过期，默认 15 分钟 */
  ttlMs?: number;
  /** 恢复后是否清除保存的状态，默认 true */
  clearAfter?: boolean;
}

/* ---------------------------------------------------------------------------
 * 内部工具
 * ------------------------------------------------------------------------- */

function docHeight(): number {
  const de = document.documentElement;
  return Math.max(de?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0);
}

function currentScrollY(): number {
  return window.scrollY ?? document.documentElement?.scrollTop ?? 0;
}

function isListPage(): boolean {
  return queryOne(SEL_EXT.jobListContainer) !== null;
}

/** sessionStorage 在隐私模式/受限上下文可能抛错，统一兜底 */
function session(): Storage | null {
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** 复位滚动条（这是滚动位置，不是任何输入内容，符合铁律 B1） */
function setScrollY(y: number): void {
  const maxY = Math.max(0, docHeight() - (window.innerHeight || 0));
  const target = Math.max(0, Math.min(y, maxY));
  try {
    if (typeof window.scrollTo === 'function') {
      window.scrollTo({ top: target, left: 0, behavior: 'auto' });
      return;
    }
  } catch {
    /* 少数环境 scrollTo 不可用，回退到 scrollTop */
  }
  const de = document.documentElement;
  if (de) de.scrollTop = target;
}

/* ---------------------------------------------------------------------------
 * 对外 API
 * ------------------------------------------------------------------------- */

/**
 * 判断保存进度时的 URL 与当前 URL 是否指向「同一个筛选页」。
 * 只比对 pathname 与筛选参数，忽略埋点等无关参数。
 */
export function sameListTarget(savedUrl: string, currentUrl: string): boolean {
  try {
    const a = new URL(savedUrl, currentUrl);
    const b = new URL(currentUrl);
    if (a.pathname !== b.pathname) return false;
    for (const k of FILTER_KEYS) {
      if ((a.searchParams.get(k) ?? '') !== (b.searchParams.get(k) ?? '')) return false;
    }
    return true;
  } catch {
    return savedUrl === currentUrl;
  }
}

/**
 * 保存当前列表页的发现进度。
 * 调用时机：**离开列表页之前**（点「立即沟通」前），此时 DOM 还完整。
 * 不在列表页则不保存并返回 null。
 */
export function saveListProgress(): ListProgressState | null {
  if (!isListPage()) return null;
  const s = session();
  if (!s) return null;

  const st: ListProgressState = {
    url: location.href,
    scrollY: currentScrollY(),
    cardCount: queryAll(SEL.jobCard).length,
    savedAt: Date.now(),
  };
  try {
    s.setItem(STORAGE_KEY, JSON.stringify(st));
  } catch {
    return null;
  }
  return st;
}

export function readListProgress(): ListProgressState | null {
  const s = session();
  if (!s) return null;
  try {
    const raw = s.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ListProgressState>;
    if (typeof parsed?.url !== 'string') return null;
    return {
      url: parsed.url,
      scrollY: Number(parsed.scrollY) || 0,
      cardCount: Number(parsed.cardCount) || 0,
      savedAt: Number(parsed.savedAt) || 0,
    };
  } catch {
    return null;
  }
}

export function clearListProgress(): void {
  const s = session();
  if (!s) return;
  try {
    s.removeItem(STORAGE_KEY);
  } catch {
    /* 忽略 */
  }
}

/**
 * 按保存的进度重新滚动列表，把懒加载出的卡片补回来并复位滚动条。
 * 只返回客观数据，不做任何「该不该继续」的业务判断。
 */
export async function restoreListProgress(
  opts: RestoreListOptions = {},
): Promise<RestoreListResult> {
  const state = opts.state !== undefined ? opts.state : readListProgress();
  const cardCountBefore = queryAll(SEL.jobCard).length;

  const base = {
    scrolls: 0,
    cardCountBefore,
    cardCount: cardCountBefore,
    targetCardCount: state?.cardCount ?? 0,
    scrollY: currentScrollY(),
    targetScrollY: state?.scrollY ?? 0,
  };

  if (!state) return { restored: false, reason: 'no_state', ...base };
  if (!isListPage()) return { restored: false, reason: 'not_list_page', ...base };

  const ttlMs = opts.ttlMs ?? 15 * 60 * 1000;
  if (state.savedAt > 0 && Date.now() - state.savedAt > ttlMs) {
    clearListProgress();
    return { restored: false, reason: 'stale', ...base };
  }
  if (!sameListTarget(state.url, location.href)) {
    clearListProgress();
    return { restored: false, reason: 'url_mismatch', ...base };
  }

  const maxScrolls = opts.maxScrolls ?? 40;
  const maxNoGrowth = opts.maxNoGrowth ?? 4;
  const budgetMs = opts.budgetMs ?? 20000;
  const minDelay = opts.minDelayMs ?? 120;
  const maxDelay = opts.maxDelayMs ?? 320;
  const startedAt = Date.now();

  let scrolls = 0;
  let noGrowth = 0;
  let cardCount = cardCountBefore;
  let reason: RestoreReason = cardCount >= state.cardCount ? 'already' : 'ok';

  while (cardCount < state.cardCount && scrolls < maxScrolls) {
    if (Date.now() - startedAt > budgetMs) {
      reason = 'budget';
      break;
    }
    await sleep(minDelay + Math.random() * (maxDelay - minDelay));

    const r = await scrollOnce({
      cardSelector: SEL.jobCard,
      containerSelector: SEL_EXT.jobListContainer,
      maxWaitMs: 800,
    });
    scrolls += 1;
    cardCount = r.cardsAfter;

    if (r.grew) {
      noGrowth = 0;
    } else if (r.atBottom) {
      // 仅在已触底且仍无新增时才算无增长（BOSS 中段滚动不会触发懒加载，不算干屏）
      noGrowth += 1;
      if (noGrowth >= maxNoGrowth) {
        reason = 'no_growth';
        break;
      }
    }
  }

  if (reason === 'ok' && cardCount < state.cardCount && scrolls >= maxScrolls) {
    reason = 'budget';
  }

  // 无论是否补齐卡片，都把滚动条复位到离开前的位置，
  // 这样下一轮 N3 的相对滚动（scrollBy）能接着往下扫，而不是从顶部重扫。
  setScrollY(state.scrollY);
  if (opts.clearAfter !== false) clearListProgress();

  return {
    restored: true,
    reason,
    scrolls,
    cardCountBefore,
    cardCount,
    targetCardCount: state.cardCount,
    scrollY: currentScrollY(),
    targetScrollY: state.scrollY,
  };
}
