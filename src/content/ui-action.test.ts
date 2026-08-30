// @vitest-environment jsdom
// ============================================================================
// ui-action.test.ts —— D6 页面操作执行层单测（jsdom）
// ============================================================================
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { snapshotClickableElements, clickByText, hoverByText, dismissQuotaPopup } from './ui-action';
// 用于断言「更多」下拉分区项走 el.click() 而非完整 Pointer 序列
import * as eventUtils from './event-utils';

function setupBody(html: string): void {
  document.body.innerHTML = html;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('snapshotClickableElements', () => {
  it('收集可见短文本叶子元素并去重', () => {
    setupBody(`
      <div class="filter-bar">
        <button>求职类型</button>
        <span>工作城市</span>
        <li>北京</li>
        <li>北京</li>  <!-- 重复文本只留一个 -->
        <div>这是很长很长的文本内容超过二十四字限制的元素会被过滤掉所以不出现</div>
      </div>
    `);
    const items = snapshotClickableElements(60);
    const texts = items.map((i) => i.text);
    expect(texts).toContain('求职类型');
    expect(texts).toContain('工作城市');
    expect(texts).toContain('北京');
    // 重复的"北京"只出现一次
    expect(texts.filter((t) => t === '北京').length).toBe(1);
    // 超长文本被过滤
    expect(texts.some((t) => t.includes('很长很长'))).toBe(false);
  });

  it('隐藏元素不进入快照', () => {
    setupBody(`
      <button style="display:none">隐藏按钮</button>
      <button>可见按钮</button>
    `);
    const items = snapshotClickableElements(60);
    expect(items.map((i) => i.text)).toEqual(['可见按钮']);
  });

  it('标记选中态元素', () => {
    setupBody(`
      <li class="selected">北京</li>
      <li>上海</li>
    `);
    const items = snapshotClickableElements(60);
    const bj = items.find((i) => i.text === '北京');
    const sh = items.find((i) => i.text === '上海');
    expect(bj?.selected).toBe(true);
    expect(sh?.selected).toBe(false);
  });

  it('选中态识别：cur/choose/is-active token 算选中，unselected 不算', () => {
    setupBody(`
      <li class="filter-btn-cur">北京</li>
      <li class="unselected">上海</li>
      <li class="is-active">广州</li>
      <li class="choose-item">深圳</li>
    `);
    const items = snapshotClickableElements(60);
    expect(items.find((i) => i.text === '北京')?.selected).toBe(true);
    expect(items.find((i) => i.text === '上海')?.selected).toBe(false);
    expect(items.find((i) => i.text === '广州')?.selected).toBe(true);
    expect(items.find((i) => i.text === '深圳')?.selected).toBe(true);
  });

  it('弹窗内同名选项与页面入口共存，不会被误去重', () => {
    setupBody(`
      <div class="filter-bar">
        <span>北京</span>
      </div>
      <div class="city-sel-pop">
        <li>北京</li>
        <li>上海</li>
      </div>
    `);
    const items = snapshotClickableElements(60);
    const beijings = items.filter((i) => i.text === '北京');
    expect(beijings.length).toBe(2);
    expect(beijings.some((i) => i.inPopup)).toBe(true);
    expect(beijings.some((i) => !i.inPopup)).toBe(true);
    // 弹窗内元素应排在前面，方便 LLM 在弹窗打开时看到选项
    const firstBeijingIdx = items.findIndex((i) => i.text === '北京' && i.inPopup);
    const pageBeijingIdx = items.findIndex((i) => i.text === '北京' && !i.inPopup);
    expect(firstBeijingIdx).toBeLessThan(pageBeijingIdx);
  });
});

describe('clickByText', () => {
  it('精确匹配并点击，返回 ok', () => {
    setupBody(`<button>确定</button>`);
    const clickSpy = vi.fn();
    const btn = document.querySelector('button')!;
    btn.addEventListener('click', clickSpy);
    const r = clickByText('确定');
    expect(r.ok).toBe(true);
    expect(clickSpy).toHaveBeenCalled();
  });

  it('包含匹配：目标文本是元素的子串', () => {
    setupBody(`<li>北京·朝阳区</li>`);
    const r = clickByText('北京');
    expect(r.ok).toBe(true);
  });

  it('找不到目标 → ok:false + detail', () => {
    setupBody(`<button>确定</button>`);
    const r = clickByText('不存在的选项');
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('未找到');
  });

  it('目标为空 → 直接失败', () => {
    setupBody(`<button>确定</button>`);
    const r = clickByText('');
    expect(r.ok).toBe(false);
  });

  it('弹窗打开时优先选择弹窗内的同名元素', () => {
    setupBody(`
      <div class="filter-bar"><button id="page-bj">北京</button></div>
      <div class="city-sel-pop"><button id="popup-bj">北京</button></div>
    `);
    const r = clickByText('北京');
    expect(r.ok).toBe(true);
    // 命中了弹窗内的元素（由 detail 与 isInPopup 一致性体现）
    expect(r.detail).toContain('弹窗内');
  });

  it('「更多」下拉分区项走 el.click()（程序触发，不派发完整 Pointer 序列）', () => {
    // 真实 BOSS：「更多」下拉里的 li.expect-item 被多层高层容器遮挡，真实鼠标坐标
    // 点不到；真机实测 BOSS 对该 li 不校验 isTrusted，故直接用 el.click() 绕开坐标命中。
    // 这条用例锁定"下拉项必须走 el.click() 而非 clickWithPointerEvents"。
    setupBody(`
      <ul class="dropdown-expect-list">
        <li class="expect-item" id="drop-item">机器学习（北京）</li>
      </ul>
    `);
    const li = document.getElementById('drop-item')!;
    const clickSpy = vi.fn();
    li.addEventListener('click', clickSpy);

    const pointerSpy = vi.spyOn(eventUtils, 'clickWithPointerEvents');
    const hoverSpy = vi.spyOn(eventUtils, 'hoverWithPointerEvents');

    const r = clickByText('机器学习（北京）');

    expect(r.ok).toBe(true);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    // 关键：下拉分区项不使用真实鼠标 Pointer 序列，而是直接 el.click() 绕开遮挡
    expect(pointerSpy).not.toHaveBeenCalled();
    expect(hoverSpy).not.toHaveBeenCalled();
    // detail 必须带"更多"标识，证明进入了下拉分支
    expect(r.detail).toContain('更多');
  });

  it('「更多」下拉折叠时先点 current-text 展开再点目标分区项', () => {
    // 下拉未展开时 li 不可见：clickByText 应先用程序点击「更多」(.current-text) 展开，
    // 再重新定位并 el.click() 目标项。锁定"自动展开"行为，避免漏切这两区。
    setupBody(`
      <div class="expect-select-filter has-dropdown">
        <span class="current-text" id="more">更多</span>
      </div>
      <ul class="dropdown-expect-list" id="drop" style="display:none">
        <li class="expect-item" id="drop-item">新媒体运营（北京）</li>
      </ul>
    `);
    const more = document.getElementById('more')!;
    const moreSpy = vi.fn();
    more.addEventListener('click', moreSpy);
    const li = document.getElementById('drop-item')!;
    const liClickSpy = vi.fn();
    li.addEventListener('click', liClickSpy);
    // 模拟 BOSS：点击「更多」后下拉才可见
    more.addEventListener('click', () => {
      document.getElementById('drop')!.style.display = '';
    });

    const r = clickByText('新媒体运营（北京）');

    expect(moreSpy).toHaveBeenCalledTimes(1); // 先展开
    expect(liClickSpy).toHaveBeenCalledTimes(1); // 再点目标分区项
    expect(r.ok).toBe(true);
    expect(r.detail).toContain('更多');
  });
});

describe('hoverByText', () => {
  it('悬停目标元素并派发 mouseover/mouseenter 序列，返回 ok', () => {
    setupBody(`<button id="type-btn">求职类型</button>`);
    const overSpy = vi.fn();
    const enterSpy = vi.fn();
    const moveSpy = vi.fn();
    const btn = document.getElementById('type-btn')!;
    btn.addEventListener('mouseover', overSpy);
    btn.addEventListener('mouseenter', enterSpy);
    btn.addEventListener('mousemove', moveSpy);
    const r = hoverByText('求职类型');
    expect(r.ok).toBe(true);
    expect(r.detail).toContain('已悬停');
    expect(overSpy).toHaveBeenCalledTimes(1);
    expect(enterSpy).toHaveBeenCalledTimes(1);
    expect(moveSpy).toHaveBeenCalledTimes(1);
    // hover 不应触发 click
    const clickSpy = vi.fn();
    btn.addEventListener('click', clickSpy);
    hoverByText('求职类型');
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it('找不到目标 → ok:false + detail', () => {
    setupBody(`<button>求职类型</button>`);
    const r = hoverByText('不存在的入口');
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('未找到');
  });

  it('目标为空 → 直接失败', () => {
    setupBody(`<button>求职类型</button>`);
    const r = hoverByText('');
    expect(r.ok).toBe(false);
  });

  it('clickByText 点击前会先派发悬停序列（模拟真实鼠标移上去再点）', () => {
    setupBody(`<button id="t">确定</button>`);
    const overSpy = vi.fn();
    document.getElementById('t')!.addEventListener('mouseover', overSpy);
    const r = clickByText('确定');
    expect(r.ok).toBe(true);
    expect(overSpy).toHaveBeenCalledTimes(1);
  });
});

describe('dismissQuotaPopup', () => {
  it('检测到「沟通机会」配额提醒弹窗并点击「好」关闭', () => {
    setupBody(`
      <div class="boss-dialog">
        <div class="boss-dialog-title">温馨提示</div>
        <div class="boss-dialog-content">您今天已与120位BOSS沟通，还剩30次沟通机会哦</div>
        <button id="ok-btn">好</button>
      </div>
    `);
    const okBtn = document.getElementById('ok-btn')!;
    const clickSpy = vi.fn();
    okBtn.addEventListener('click', clickSpy);
    const r = dismissQuotaPopup();
    expect(r).toBe(true);
    expect(clickSpy).toHaveBeenCalled();
  });

  it('页面无「沟通机会」文案 → 返回 false 不动作', () => {
    setupBody(`<div class="boss-dialog"><button>好</button></div>`);
    const r = dismissQuotaPopup();
    expect(r).toBe(false);
  });

  it('其他弹窗（无「沟通机会」文案，如登录失效）→ 不误关', () => {
    setupBody(`
      <div class="boss-dialog">
        <div class="boss-dialog-content">登录已失效，请重新登录</div>
        <button id="login-btn">去登录</button>
      </div>
    `);
    const loginBtn = document.getElementById('login-btn')!;
    const clickSpy = vi.fn();
    loginBtn.addEventListener('click', clickSpy);
    const r = dismissQuotaPopup();
    expect(r).toBe(false);
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it('弹窗正文含「沟通机会」但没有关闭按钮 → 返回 false 不动作', () => {
    setupBody(`
      <div class="boss-dialog">
        <div class="boss-dialog-content">还剩30次沟通机会哦</div>
      </div>
    `);
    const r = dismissQuotaPopup();
    expect(r).toBe(false);
  });

  it('正文整句（含"沟通机会"）不会被误当成关闭按钮', () => {
    setupBody(`
      <div class="boss-dialog">
        <div class="boss-dialog-content">还剩30次沟通机会哦</div>
        <button id="ok-btn">确定</button>
      </div>
    `);
    const okBtn = document.getElementById('ok-btn')!;
    const clickSpy = vi.fn();
    okBtn.addEventListener('click', clickSpy);
    const r = dismissQuotaPopup();
    expect(r).toBe(true);
    // 只点了「确定」，正文 div 没被点
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });
});
