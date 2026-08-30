// ============================================================================
// list-state.test.ts · 离开列表页前保存 / 返回后恢复发现进度的验收
// @vitest-environment jsdom
//
// 核心防护：点「立即沟通」是 BOSS 触发的整页跳转，返回列表只能整页加载，
// 懒加载列表回到第一屏 —— 滚动位置与已加载卡片全部丢失。
// 本模块在离开前把进度写入 sessionStorage，返回后重新滚动补齐并复位滚动条。
// ============================================================================
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { SEL, SEL_EXT } from './selectors';
import {
  saveListProgress,
  readListProgress,
  clearListProgress,
  restoreListProgress,
  sameListTarget,
  type ListProgressState,
} from './list-state';

/* ---------------------------------------------------------------------------
 * 用真实 DOM + 真实 queryAll/queryOne，只把 scrollOnce 做成可编排的 mock
 * ------------------------------------------------------------------------- */
vi.mock('./dom-utils', async () => {
  const actual = await vi.importActual<typeof import('./dom-utils')>('./dom-utils');
  return {
    ...actual,
    scrollOnce: vi.fn(),
  };
});

import { scrollOnce } from './dom-utils';
const scrollOnceMock = scrollOnce as unknown as ReturnType<typeof vi.fn>;

/* 让 jsdom 的 window.scrollY 可写、scrollTo 可追踪，便于断言滚动复位。
 * 同时把 document 高度撑大，避免 setScrollY 的 maxY 被 clamp 到 0。
 *
 * ⚠️ 2026-08-30 加固：原来这里用 try/catch 静默吞掉 defineProperty 的失败。
 * 一旦覆盖 scrollHeight 失败，docHeight() 就返回 0 → setScrollY 把 maxY 算成 0
 * → 滚动条复位到 0 → 断言挂掉，而且报错只显示「expected 100, received 0」，
 * 完全看不出是测试夹具没装好。机器满载并发跑批时偶发失败就是这么来的。
 * 现在：装不上直接抛错点名根因；并且 documentElement 和 body 一并撑高
 * （docHeight() 取两者最大值，只撑一个不稳）。 */
function installScrollMock() {
  Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true });
  // innerHeight 也必须钉死：setScrollY 用 docHeight() - innerHeight 算 maxY，
  // 若沿用 jsdom 的环境默认值，换个 jsdom 版本就会算出完全不同的 maxY。
  Object.defineProperty(window, 'innerHeight', { value: 768, configurable: true, writable: true });

  const TALL = 100000;
  for (const el of [document.documentElement, document.body]) {
    const label = el === document.body ? 'document.body' : 'document.documentElement';
    try {
      Object.defineProperty(el, 'scrollHeight', {
        value: TALL,
        configurable: true,
        writable: true,
      });
    } catch (e) {
      throw new Error(
        `测试夹具安装失败：无法覆盖 ${label}.scrollHeight（${(e as Error)?.message ?? e}）。` +
          `文档高度撑不起来，setScrollY 会把 maxY 算成 0，滚动复位断言必然失败。`,
      );
    }
    if (el.scrollHeight !== TALL) {
      throw new Error(
        `测试夹具安装失败：${label}.scrollHeight 期望 ${TALL}，实际 ${el.scrollHeight}。` +
          `文档高度没撑起来，滚动复位断言不可信。`,
      );
    }
  }

  let scrolledTo = 0;
  Object.defineProperty(window, 'scrollTo', {
    value: (arg: { top?: number }) => {
      scrolledTo = arg?.top ?? 0;
      (window as any).scrollY = scrolledTo;
    },
    configurable: true,
    writable: true,
  });
  return {
    get: () => scrolledTo,
  };
}

function makeListPage(cardCount: number): void {
  document.body.innerHTML = `<div class="${SEL_EXT.jobListContainer.replace('.', '')}"></div>`;
  const container = document.querySelector(SEL_EXT.jobListContainer)!;
  for (let i = 0; i < cardCount; i++) {
    const card = document.createElement('div');
    card.className = SEL.jobCard.replace('.', '');
    container.appendChild(card);
  }
  // docHeight 需要文档比视口高，否则 setScrollY 会被 clamp 到 0
  document.documentElement.style.height = `${cardCount * 200}px`;
}

beforeEach(() => {
  window.sessionStorage.clear();
  scrollOnceMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sameListTarget · 同筛选页判定', () => {
  it('同 pathname + 同筛选参数 → true', () => {
    const a = 'https://www.zhipin.com/web/geek/jobs?city=101010100&jobType=1902&degree=203';
    const b = 'https://www.zhipin.com/web/geek/jobs?city=101010100&jobType=1902&degree=203';
    expect(sameListTarget(a, b)).toBe(true);
  });

  it('city 不同 → false', () => {
    const a = 'https://www.zhipin.com/web/geek/jobs?city=101010100';
    const b = 'https://www.zhipin.com/web/geek/jobs?city=101280100';
    expect(sameListTarget(a, b)).toBe(false);
  });

  it('忽略埋点参数（sid/_t）差异 → true', () => {
    const a = 'https://www.zhipin.com/web/geek/jobs?city=101010100&sid=abc';
    const b = 'https://www.zhipin.com/web/geek/jobs?city=101010100&_t=123';
    expect(sameListTarget(a, b)).toBe(true);
  });

  it('pathname 不同 → false', () => {
    const a = 'https://www.zhipin.com/web/geek/jobs?city=101010100';
    const b = 'https://www.zhipin.com/web/geek/job?city=101010100';
    expect(sameListTarget(a, b)).toBe(false);
  });

  it('非法 URL → 退化为字符串相等', () => {
    expect(sameListTarget('not-a-url', 'not-a-url')).toBe(true);
    expect(sameListTarget('foo', 'bar')).toBe(false);
  });
});

describe('saveListProgress / readListProgress / clearListProgress', () => {
  it('在列表页保存：写入 sessionStorage，字段齐全', () => {
    makeListPage(7);
    (window as any).scrollY = 350;

    const st = saveListProgress();
    expect(st).not.toBeNull();
    expect(st!.cardCount).toBe(7);
    expect(st!.scrollY).toBe(350);
    expect(st!.url).toBe(location.href);
    expect(st!.savedAt).toBeGreaterThan(0);

    const read = readListProgress();
    expect(read).not.toBeNull();
    expect(read!.cardCount).toBe(7);
    expect(read!.scrollY).toBe(350);
  });

  it('不在列表页（无列表容器）→ 不保存，返回 null', () => {
    document.body.innerHTML = `<div class="other">not a list</div>`;
    expect(saveListProgress()).toBeNull();
    expect(readListProgress()).toBeNull();
  });

  it('clearListProgress 清除状态', () => {
    makeListPage(3);
    saveListProgress();
    expect(readListProgress()).not.toBeNull();
    clearListProgress();
    expect(readListProgress()).toBeNull();
  });
});

describe('restoreListProgress · 离开前保存、返回后恢复', () => {
  let scrollTracker: { get: () => number };
  beforeEach(() => {
    scrollTracker = installScrollMock();
  });

  it('无保存状态 → 不恢复，reason=no_state', async () => {
    makeListPage(2);
    const r = await restoreListProgress({ maxScrolls: 1, budgetMs: 1 });
    expect(r.restored).toBe(false);
    expect(r.reason).toBe('no_state');
  });

  it('当前不在列表页 → 不恢复，reason=not_list_page', async () => {
    document.body.innerHTML = `<div class="other"></div>`;
    const state: ListProgressState = {
      url: location.href,
      scrollY: 100,
      cardCount: 5,
      savedAt: Date.now(),
    };
    const r = await restoreListProgress({ state, maxScrolls: 1, budgetMs: 1 });
    expect(r.restored).toBe(false);
    expect(r.reason).toBe('not_list_page');
  });

  it('保存的进度过期（stale）→ 不恢复且清除', async () => {
    makeListPage(2);
    const state: ListProgressState = {
      url: location.href,
      scrollY: 100,
      cardCount: 5,
      savedAt: Date.now() - 30 * 60 * 1000, // 30 分钟前
    };
    const r = await restoreListProgress({ state, ttlMs: 15 * 60 * 1000, maxScrolls: 1, budgetMs: 1 });
    expect(r.restored).toBe(false);
    expect(r.reason).toBe('stale');
    // 返回后 sessionStorage 应被清掉，避免下次误用
    expect(readListProgress()).toBeNull();
  });

  it('URL 不匹配（不是同一个筛选页）→ 不恢复且清除', async () => {
    makeListPage(2);
    const state: ListProgressState = {
      url: 'https://www.zhipin.com/web/geek/jobs?city=999999999', // 与当前 city 不同
      scrollY: 100,
      cardCount: 5,
      savedAt: Date.now(),
    };
    const r = await restoreListProgress({ state, maxScrolls: 1, budgetMs: 1 });
    expect(r.restored).toBe(false);
    expect(r.reason).toBe('url_mismatch');
    expect(readListProgress()).toBeNull();
  });

  it('当前卡片数已达目标（含余量）→ reason=already，只复位滚动条', async () => {
    makeListPage(20); // 已有 20 张 ≥ 保存 5 + 余量 15，无需再滚
    (window as any).scrollY = 0;
    const state: ListProgressState = {
      url: location.href,
      scrollY: 100,
      cardCount: 5,
      savedAt: Date.now(),
    };
    const r = await restoreListProgress({ state, minDelayMs: 0, maxDelayMs: 0 });
    expect(r.restored).toBe(true);
    expect(r.reason).toBe('already');
    expect(r.cardCount).toBe(20);
    expect(r.targetCardCount).toBe(5);
    // 滚动条应被复位到离开前的 100px
    expect(scrollTracker.get()).toBe(100);
  });

  it('需要滚动补齐：scrollOnce 每次新增卡片，直到「保存数+余量」→ reason=ok', async () => {
    makeListPage(2); // 当前只有 2 张
    (window as any).scrollY = 0;
    const state: ListProgressState = {
      url: location.href,
      scrollY: 800,
      cardCount: 5, // 保存时 5 张
      savedAt: Date.now(),
    };

    // mock：每次滚动真实往 DOM 追加一张 .card-area，让 queryAll 看到增长
    scrollOnceMock.mockImplementation(async () => {
      const c = document.createElement('div');
      c.className = SEL.jobCard.replace('.', '');
      document.querySelector(SEL_EXT.jobListContainer)!.appendChild(c);
      return {
        cardsBefore: 0,
        cardsAfter: document.querySelectorAll(SEL.jobCard).length,
        grew: true,
        atBottom: false,
        heightBefore: 0,
        heightAfter: 0,
        scrollYBefore: 0,
        scrollYAfter: 0,
        waitedMs: 0,
        settledBy: 'timeout' as const,
      };
    });

    const r = await restoreListProgress({ state, minDelayMs: 0, maxDelayMs: 0, maxScrolls: 20 });
    expect(r.restored).toBe(true);
    expect(r.reason).toBe('ok');
    // 新契约：不止补到保存的 5 张，而是补到 5+15=20（含可滚动余量），
    // 保证下一轮 N3 的 scrollBy 在保存位置下方仍有空间可移动、能触发懒加载。
    expect(r.cardCount).toBe(20);
    expect(r.targetCardCount).toBe(5);
    expect(r.scrolls).toBe(18); // 2 → 3 → ... → 20，共滚动 18 次
    expect(scrollTracker.get()).toBe(800); // 滚动条精确复位到离开前的位置（余量保证不被钳制在底部）
    // 恢复完成后应清除 sessionStorage
    expect(readListProgress()).toBeNull();
  });

  it('连续无新增（推荐流到底）→ reason=no_growth，最多滚 maxNoGrowth 次', async () => {
    makeListPage(2);
    (window as any).scrollY = 0;
    const state: ListProgressState = {
      url: location.href,
      scrollY: 100,
      cardCount: 20, // 目标 20，但永远滚不出新卡片
      savedAt: Date.now(),
    };
    scrollOnceMock.mockResolvedValue({
      cardsBefore: 2,
      cardsAfter: 2,
      grew: false,
      atBottom: true,
      heightBefore: 0,
      heightAfter: 0,
      scrollYBefore: 0,
      scrollYAfter: 0,
      waitedMs: 0,
      settledBy: 'timeout' as const,
    });

    const r = await restoreListProgress({
      state,
      minDelayMs: 0,
      maxDelayMs: 0,
      maxScrolls: 50,
      maxNoGrowth: 4,
    });
    expect(r.restored).toBe(true); // 仍视为"尝试过恢复"
    expect(r.reason).toBe('no_growth');
    expect(r.cardCount).toBe(2);
    expect(r.targetCardCount).toBe(20);
    expect(r.scrolls).toBe(4); // 连续 4 次无增长即停
    expect(readListProgress()).toBeNull();
  });

  it('时间预算用尽（budget）→ reason=budget', async () => {
    makeListPage(2);
    (window as any).scrollY = 0;
    const state: ListProgressState = {
      url: location.href,
      scrollY: 100,
      cardCount: 20,
      savedAt: Date.now(),
    };
    scrollOnceMock.mockImplementation(async () => {
      const c = document.createElement('div');
      c.className = SEL.jobCard.replace('.', '');
      document.querySelector(SEL_EXT.jobListContainer)!.appendChild(c);
      return {
        cardsBefore: 0,
        cardsAfter: document.querySelectorAll(SEL.jobCard).length,
        grew: true,
        atBottom: false,
        heightBefore: 0,
        heightAfter: 0,
        scrollYBefore: 0,
        scrollYAfter: 0,
        waitedMs: 0,
        settledBy: 'timeout' as const,
      };
    });

    const r = await restoreListProgress({
      state,
      minDelayMs: 0,
      maxDelayMs: 0,
      budgetMs: 1, // 极短预算
      maxScrolls: 100,
    });
    expect(r.restored).toBe(true);
    expect(r.reason).toBe('budget');
    expect(r.cardCount).toBeLessThan(20);
  });
});
