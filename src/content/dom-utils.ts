// ============================================================================
// DOM 工具（只读 / 只滚动，不做任何业务判断 —— 铁律 A1）
//
// 本模块提供三类能力：
//   1. 等待元素出现：MutationObserver 事件驱动，绝不 setInterval 轮询
//   2. 读取文本：innerText 优先（尊重可见性），退化到 textContent
//   3. 滚动一屏：滚完后事件驱动等待新内容，最长 500ms 即返回
//
// 返回值全部是**客观事实**（数量、高度、是否到底），
// 「够不够」「要不要继续」这类判断一律留给编排器 / LLM。
// ============================================================================
import { SEL, SEL_EXT } from './selectors';

/* ---------------------------------------------------------------------------
 * 查询
 * ------------------------------------------------------------------------- */

export type Root = Document | Element;

export function queryOne<T extends Element = Element>(sel: string, root: Root = document): T | null {
  try {
    return root.querySelector<T>(sel);
  } catch {
    return null; // 选择器写错时不炸整个 CS
  }
}

export function queryAll<T extends Element = Element>(sel: string, root: Root = document): T[] {
  try {
    return Array.from(root.querySelectorAll<T>(sel));
  } catch {
    return [];
  }
}

/* ---------------------------------------------------------------------------
 * 可见性
 * ------------------------------------------------------------------------- */

/**
 * 元素是否「可见」。
 * 默认只看样式链（display / visibility / opacity / hidden），不看盒模型尺寸，
 * 因为很多容器靠子元素撑开，量尺寸容易误判；需要严格判定时传 requireBox。
 */
export function isVisible(el: Element | null | undefined, opts: { requireBox?: boolean } = {}): boolean {
  if (!el) return false;
  const node = el as HTMLElement;
  if (node.hidden === true) return false;

  const view = node.ownerDocument?.defaultView;
  if (view?.getComputedStyle) {
    let cur: Element | null = el;
    let depth = 0;
    while (cur && depth < 30) {
      const st = view.getComputedStyle(cur as HTMLElement);
      if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
      if (st.opacity !== '' && Number(st.opacity) === 0) return false;
      cur = cur.parentElement;
      depth += 1;
    }
  }

  if (opts.requireBox && typeof node.getBoundingClientRect === 'function') {
    const r = node.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
  }
  return true;
}

/* ---------------------------------------------------------------------------
 * 文本读取
 * ------------------------------------------------------------------------- */

/** 折叠连续空白并去首尾空格 */
export function collapseWhitespace(s: string): string {
  return s.replace(/[\t\f\v\u00a0]+/g, ' ').replace(/[ ]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 读取元素文本。
 * innerText 会尊重渲染后的可见性与换行，优先使用；
 * jsdom 等环境没有 innerText，回退到 textContent。
 */
export function readText(el: Element | null | undefined): string {
  if (!el) return '';
  const node = el as HTMLElement;
  const raw = typeof node.innerText === 'string' ? node.innerText : (node.textContent ?? '');
  return collapseWhitespace(raw);
}

/** 按选择器读取首个命中元素的文本，未命中返回空串 */
export function readTextBySelector(sel: string, root: Root = document): string {
  return readText(queryOne(sel, root));
}

/**
 * 读取 JD 正文文本，剥离 BOSS 注入的 `<style>` / `<script>` 反爬噪声。
 *
 * BOSS 在 `p.desc` 内插入 `<style>` 标签和随机 class 的 `<span>` 水印文字
 * （如「BOSS直聘」「kanzhun」），`textContent` 会把这些全部拼进来。
 * 此函数克隆节点后移除 style/script，再取文本——不修改原始 DOM。
 */
export function readJDText(el: Element | null | undefined): string {
  if (!el) return '';
  const clone = el.cloneNode(true) as Element;
  clone.querySelectorAll('style, script').forEach((n) => n.remove());
  const raw = clone.textContent ?? '';
  return collapseWhitespace(raw);
}

/** 读取整页可见文本（预检 / 文本模式取证用） */
export function readPageText(): string {
  return readText(document.body);
}

/* ---------------------------------------------------------------------------
 * 等待元素出现（MutationObserver 事件驱动）
 * ------------------------------------------------------------------------- */

export interface WaitOptions {
  /** 观察根，默认 document */
  root?: Root;
  /** 附加条件：命中元素还需满足此条件才算数（例如必须可见） */
  predicate?: (el: Element) => boolean;
}

/**
 * 等待选择器命中，超时返回 null（**不抛异常**——是否算失败由编排器判断）。
 * 事件驱动：MutationObserver + 一次立即查询，不做定时轮询。
 */
export function waitForSelector<T extends Element = Element>(
  sel: string,
  timeout = 15000,
  opts: WaitOptions = {},
): Promise<T | null> {
  const root = opts.root ?? document;
  const pass = (el: Element | null): el is T => !!el && (!opts.predicate || opts.predicate(el));

  const immediate = queryOne<T>(sel, root);
  if (pass(immediate)) return Promise.resolve(immediate);

  return new Promise<T | null>((resolve) => {
    let done = false;
    const finish = (val: T | null) => {
      if (done) return;
      done = true;
      observer.disconnect();
      clearTimeout(timer);
      resolve(val);
    };

    const observer = new MutationObserver(() => {
      const found = queryOne<T>(sel, root);
      if (pass(found)) finish(found);
    });

    const target: Node = root instanceof Document ? (root.documentElement ?? root) : root;
    observer.observe(target, { childList: true, subtree: true, attributes: true });

    const timer = setTimeout(() => finish(null), timeout);
  });
}

/** 等待选择器命中至少 minCount 个元素，超时返回当前已命中的（可能不足） */
export async function waitForSelectorAll<T extends Element = Element>(
  sel: string,
  minCount = 1,
  timeout = 15000,
  opts: WaitOptions = {},
): Promise<T[]> {
  const root = opts.root ?? document;
  const snapshot = () => queryAll<T>(sel, root).filter((el) => !opts.predicate || opts.predicate(el));

  if (snapshot().length >= minCount) return snapshot();

  return new Promise<T[]>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      observer.disconnect();
      clearTimeout(timer);
      resolve(snapshot());
    };
    const observer = new MutationObserver(() => {
      if (snapshot().length >= minCount) finish();
    });
    const target: Node = root instanceof Document ? (root.documentElement ?? root) : root;
    observer.observe(target, { childList: true, subtree: true });
    const timer = setTimeout(finish, timeout);
  });
}

/* ---------------------------------------------------------------------------
 * 事件驱动的「等一小会儿」
 * ------------------------------------------------------------------------- */

export type SettleReason = 'mutation' | 'timeout';

/**
 * 等待目标节点发生 DOM 变动，最长 maxWaitMs。
 * 首次变动后再留一个很短的批次窗口（quietMs）让同批节点插完，总时长仍受 maxWaitMs 约束。
 */
export function waitForDomChange(
  target: Node,
  maxWaitMs = 500,
  quietMs = 80,
): Promise<{ reason: SettleReason; waitedMs: number }> {
  const start = Date.now();
  return new Promise((resolve) => {
    let done = false;
    let batchTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (reason: SettleReason) => {
      if (done) return;
      done = true;
      observer.disconnect();
      clearTimeout(hardTimer);
      if (batchTimer) clearTimeout(batchTimer);
      resolve({ reason, waitedMs: Date.now() - start });
    };

    const observer = new MutationObserver(() => {
      if (batchTimer) return;
      const remaining = Math.max(0, maxWaitMs - (Date.now() - start));
      batchTimer = setTimeout(() => finish('mutation'), Math.min(quietMs, remaining));
    });

    observer.observe(target, { childList: true, subtree: true });
    const hardTimer = setTimeout(() => finish('timeout'), maxWaitMs);
  });
}

/* ---------------------------------------------------------------------------
 * 滚动一屏
 * ------------------------------------------------------------------------- */

export interface ScrollOnceResult {
  /** 滚动前后的文档总高度 */
  heightBefore: number;
  heightAfter: number;
  /** 滚动前后的岗位卡片数量 */
  cardsBefore: number;
  cardsAfter: number;
  /** 滚动前后的纵向位置 */
  scrollYBefore: number;
  scrollYAfter: number;
  /** 客观事实：卡片数或文档高度是否增加 */
  grew: boolean;
  /** 客观事实：视口是否已触底 */
  atBottom: boolean;
  /** 实际等待毫秒数与结束原因 */
  waitedMs: number;
  settledBy: SettleReason;
}

export interface ScrollOnceOptions {
  /** 单次滚动距离，默认视口高度的 80% */
  step?: number;
  /** 最长等待新内容的时间，默认 500ms */
  maxWaitMs?: number;
  /** 统计数量用的卡片选择器，默认 SEL.jobCard */
  cardSelector?: string;
  /** MutationObserver 的观察容器选择器，默认列表容器，找不到则观察 body */
  containerSelector?: string;
}

function docHeight(): number {
  const de = document.documentElement;
  return Math.max(de?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0);
}

function currentScrollY(): number {
  return window.scrollY ?? document.documentElement?.scrollTop ?? 0;
}

/**
 * 向下滚动一屏，然后**事件驱动**等待新卡片插入（最长 500ms）。
 * 只返回客观数据；「还要不要继续滚」由编排器根据退出条件决定。
 */
export async function scrollOnce(opts: ScrollOnceOptions = {}): Promise<ScrollOnceResult> {
  const cardSel = opts.cardSelector ?? SEL.jobCard;
  const maxWaitMs = opts.maxWaitMs ?? 500;
  const step = opts.step ?? Math.round((window.innerHeight || 800) * 0.8);

  const heightBefore = docHeight();
  const cardsBefore = queryAll(cardSel).length;
  const scrollYBefore = currentScrollY();

  if (typeof window.scrollBy === 'function') {
    window.scrollBy({ top: step, left: 0, behavior: 'auto' });
  } else if (document.documentElement) {
    // 极少数环境没有 scrollBy：直接改 scrollTop（这是滚动位置，不是输入内容）
    document.documentElement.scrollTop = scrollYBefore + step;
  }

  const container =
    (opts.containerSelector ? queryOne(opts.containerSelector) : queryOne(SEL_EXT.jobListContainer)) ??
    document.body ??
    document.documentElement;

  const { reason, waitedMs } = await waitForDomChange(container, maxWaitMs);

  const heightAfter = docHeight();
  const cardsAfter = queryAll(cardSel).length;
  const scrollYAfter = currentScrollY();
  const viewport = window.innerHeight || 0;

  return {
    heightBefore,
    heightAfter,
    cardsBefore,
    cardsAfter,
    scrollYBefore,
    scrollYAfter,
    grew: cardsAfter > cardsBefore || heightAfter > heightBefore,
    atBottom: scrollYAfter + viewport >= heightAfter - 2,
    waitedMs,
    settledBy: reason,
  };
}

/* ---------------------------------------------------------------------------
 * 把元素滚进视口（最小滚动）
 * ------------------------------------------------------------------------- */

export interface EnsureVisibleResult {
  /** 是否真的发生了滚动（false = 元素本来就看得见，页面一动没动） */
  scrolled: boolean;
  scrollYBefore: number;
  scrollYAfter: number;
}

/**
 * 仅在元素**确实不在视口内**时才把它滚进来，且只滚最小距离。
 *
 * ⚠ 为什么不用 scrollIntoView({ block: 'center' })：center 无条件把元素拉到屏幕正中间，
 * 对「右侧详情面板顶部的薪资元素」来说等于把整个页面拉回顶部 —— 左侧列表的
 * 发现进度（滚到第几屏）被清零，下一轮 N3 又从第一屏重扫，用户看到的表现就是
 * 「筛一个岗位页面就跳回顶部一次」（2026-08-30 修复）。
 * nearest 在元素已可见时完全不滚动，页面位置纹丝不动。
 */
export function ensureVisible(
  el: Element | null | undefined,
  block: ScrollLogicalPosition = 'nearest',
): EnsureVisibleResult {
  const before = currentScrollY();
  if (!el) return { scrolled: false, scrollYBefore: before, scrollYAfter: before };

  let rect: DOMRect;
  try {
    rect = el.getBoundingClientRect();
  } catch {
    return { scrolled: false, scrollYBefore: before, scrollYAfter: before };
  }

  const vh = window.innerHeight || 0;
  const alreadyVisible = rect.height > 0 && rect.top >= 0 && rect.bottom <= vh;
  if (alreadyVisible) {
    return { scrolled: false, scrollYBefore: before, scrollYAfter: before };
  }

  try {
    el.scrollIntoView({ block, inline: 'nearest' });
  } catch {
    // jsdom / 极少数环境没有 scrollIntoView：静默降级，不阻断主流程
    return { scrolled: false, scrollYBefore: before, scrollYAfter: currentScrollY() };
  }

  const after = currentScrollY();
  return { scrolled: after !== before, scrollYBefore: before, scrollYAfter: after };
}
