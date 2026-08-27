// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  collapseWhitespace,
  isVisible,
  queryAll,
  queryOne,
  readText,
  readTextBySelector,
  scrollOnce,
  waitForDomChange,
  waitForSelector,
  waitForSelectorAll,
} from './dom-utils';

beforeEach(() => {
  document.body.innerHTML = '';
});

/* ========================================================================== */
describe('queryOne / queryAll', () => {
  it('选择器写错时返回空值而不是抛异常', () => {
    expect(queryOne('::::bad')).toBeNull();
    expect(queryAll('::::bad')).toEqual([]);
  });
});

/* ========================================================================== */
describe('readText', () => {
  it('折叠连续空白并去首尾', () => {
    expect(collapseWhitespace('  前端   工程师  ')).toBe('前端 工程师');
  });

  it('元素为空时返回空串', () => {
    expect(readText(null)).toBe('');
    expect(readText(undefined)).toBe('');
  });

  it('按选择器读取文本', () => {
    document.body.innerHTML = '<div class="job-area">深圳·南山区</div>';
    expect(readTextBySelector('.job-area')).toBe('深圳·南山区');
  });
});

/* ========================================================================== */
describe('isVisible', () => {
  it('display:none 判为不可见', () => {
    document.body.innerHTML = '<div id="a" style="display:none">x</div>';
    expect(isVisible(document.getElementById('a'))).toBe(false);
  });

  it('父级 display:none 时子元素也不可见', () => {
    document.body.innerHTML = '<div style="display:none"><span id="b">x</span></div>';
    expect(isVisible(document.getElementById('b'))).toBe(false);
  });

  it('visibility:hidden 判为不可见', () => {
    document.body.innerHTML = '<div id="c" style="visibility:hidden">x</div>';
    expect(isVisible(document.getElementById('c'))).toBe(false);
  });

  it('普通元素判为可见', () => {
    document.body.innerHTML = '<div id="d">x</div>';
    expect(isVisible(document.getElementById('d'))).toBe(true);
  });

  it('requireBox 时零尺寸元素判为不可见', () => {
    document.body.innerHTML = '<div id="e">x</div>';
    expect(isVisible(document.getElementById('e'), { requireBox: true })).toBe(false);
  });
});

/* ========================================================================== */
describe('waitForSelector（MutationObserver 事件驱动）', () => {
  it('元素已存在时立即返回', async () => {
    document.body.innerHTML = '<div class="card-area"></div>';
    const el = await waitForSelector('.card-area', 100);
    expect(el).not.toBeNull();
  });

  it('元素稍后插入也能等到', async () => {
    setTimeout(() => {
      const d = document.createElement('div');
      d.className = 'late';
      document.body.appendChild(d);
    }, 20);

    const el = await waitForSelector('.late', 1000);
    expect(el).not.toBeNull();
  });

  it('超时返回 null 而不是抛异常（是否算失败由编排器判断）', async () => {
    const el = await waitForSelector('.never-exists', 60);
    expect(el).toBeNull();
  });

  it('predicate 不满足时继续等待', async () => {
    document.body.innerHTML = '<div class="p" style="display:none"></div>';
    const el = await waitForSelector('.p', 60, { predicate: (e) => isVisible(e) });
    expect(el).toBeNull();
  });

  it('waitForSelectorAll 等够数量后返回', async () => {
    document.body.innerHTML = '<div class="card"></div>';
    setTimeout(() => {
      const d = document.createElement('div');
      d.className = 'card';
      document.body.appendChild(d);
    }, 20);

    const els = await waitForSelectorAll('.card', 2, 1000);
    expect(els.length).toBeGreaterThanOrEqual(2);
  });
});

/* ========================================================================== */
describe('waitForDomChange（最长 500ms 的事件驱动等待）', () => {
  it('有变动时提前返回，原因是 mutation', async () => {
    setTimeout(() => document.body.appendChild(document.createElement('i')), 10);
    const r = await waitForDomChange(document.body, 500);
    expect(r.reason).toBe('mutation');
    expect(r.waitedMs).toBeLessThan(500);
  });

  it('无变动时到点即止，不超过上限太多', async () => {
    const r = await waitForDomChange(document.body, 120);
    expect(r.reason).toBe('timeout');
    expect(r.waitedMs).toBeGreaterThanOrEqual(100);
    expect(r.waitedMs).toBeLessThan(400);
  });
});

/* ========================================================================== */
describe('scrollOnce', () => {
  it('滚动后有新卡片时 grew=true，且等待被 mutation 提前结束', async () => {
    const scrollBy = vi.fn();
    Object.defineProperty(window, 'scrollBy', { value: scrollBy, writable: true });
    document.body.innerHTML = '<div class="job-list-container"><div class="card-area"></div></div>';

    setTimeout(() => {
      const list = document.querySelector('.job-list-container');
      const d = document.createElement('div');
      d.className = 'card-area';
      list?.appendChild(d);
    }, 15);

    const r = await scrollOnce();

    expect(scrollBy).toHaveBeenCalledTimes(1);
    expect(r.cardsBefore).toBe(1);
    expect(r.cardsAfter).toBe(2);
    expect(r.grew).toBe(true);
    expect(r.settledBy).toBe('mutation');
    expect(r.waitedMs).toBeLessThanOrEqual(500);
  });

  it('没有新内容时 grew=false，等待不超过 500ms 上限', async () => {
    Object.defineProperty(window, 'scrollBy', { value: vi.fn(), writable: true });
    document.body.innerHTML = '<div class="job-list-container"></div>';

    const t0 = Date.now();
    const r = await scrollOnce({ maxWaitMs: 200 });
    const elapsed = Date.now() - t0;

    expect(r.grew).toBe(false);
    expect(r.settledBy).toBe('timeout');
    expect(elapsed).toBeLessThan(600);
  });
});
