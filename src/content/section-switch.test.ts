// ============================================================================
// 回归测试：推荐流耗尽后切换到其它求职意向分区（2026-08-15 修复）
// @vitest-environment jsdom
// ============================================================================
//
// 真实 BOSS 页面上**不存在**名为「期望职位」的固定按钮。所谓"期望职位"是一排
// 用户自己配置的求职意向名称（渲染在 .expect-position-list 里，如「大模型算法」
// 「AI产品经理」「数据挖掘」）。因此分区切换必须依赖页面上真实可点的 tab 文字，
// 而不是任何写死的分区名。本文件用"贴近真机的 DOM 形态"回归以下三个历史 Bug：
//   1) listJobSectionTabs 把 div 容器的整条 tab 条误拼成一个假 tab（含 \n）；
//   2) 岗位卡片 li 的文字被误当成分区 tab；
//   3) 颗粒度选中态漏识别 → 当前分区返回子分类文字而非主分区。
import { describe, it, expect, beforeEach } from 'vitest';
import { __test__ } from './boss-filter';

const { listJobSectionTabs, switchJobSection, findSectionTab } = __test__;

describe('listJobSectionTabs · 只返回真实可点的 tab 文字', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div class="job-recommend-main">
        <div class="expect-position-list">
          <a class="expect-item active">大模型算法</a>
          <a class="expect-item">AI产品经理</a>
          <a class="expect-item">数据挖掘</a>
        </div>
        <div class="recommend-job-btn-box">
          <span class="rec-btn active">推荐</span>
          <span class="rec-btn">最新</span>
        </div>
        <div class="recommend-result-job clearfix">
          <div class="job-list-container">
            <ul class="rec-job-list">
              <li class="job-card-box"><div class="job-info">算法工程师</div></li>
            </ul>
          </div>
          <div class="job-detail-container"></div>
        </div>
      </div>`;
  });

  it('扫描到的是平级的真实 tab，无容器拼接噪声、无岗位卡片文字', () => {
    const res = listJobSectionTabs();
    expect(res.sections).toEqual(
      expect.arrayContaining(['大模型算法', 'AI产品经理', '数据挖掘', '推荐', '最新']),
    );
    // 关键：不能出现把整条 tab 条拼起来的假 tab
    expect(res.sections.some((s) => s.includes('\n'))).toBe(false);
    // 关键：岗位卡片里的「算法工程师」不是分区 tab
    expect(res.sections).not.toContain('算法工程师');
  });

  it('current 识别为当前激活的求职意向 tab', () => {
    expect(listJobSectionTabs().current).toBe('大模型算法');
  });

  it('「期望职位」这种页面上不存在的名字定位不到（不会白点）', async () => {
    expect(findSectionTab('期望职位')).toBeNull();
    expect(await switchJobSection('期望职位')).toBe(false);
  });

  it('切换到具体求职意向 tab 能点成功', async () => {
    // 模拟 BOSS 自己的 JS：点击后把 active 挪到目标 tab
    const items = Array.from(document.querySelectorAll<HTMLElement>('.expect-item'));
    for (const el of items) {
      el.addEventListener('click', () => {
        items.forEach((i) => i.classList.remove('active'));
        el.classList.add('active');
      });
    }

    expect(await switchJobSection('AI产品经理')).toBe(true);
    expect(listJobSectionTabs().current).toBe('AI产品经理');
  });
});

describe('listJobSectionTabs · 含主分区文案的页面也不丢「推荐职位/期望职位」', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div class="nav-tabs">
        <a id="rec" class="nav-item active">推荐职位</a>
        <a id="exp" class="nav-item">期望职位</a>
      </div>
      <div class="sub-tabs">
        <span class="sub cur-active">推荐</span>
        <span class="sub">互联网产品</span>
      </div>
      <div class="job-list-container">
        <ul class="rec-job-list"><li class="job-card-box">岗位</li></ul>
      </div>`;
  });

  it('主分区 tab 不被 isFilterKeyword 吃掉', () => {
    const res = listJobSectionTabs();
    // 之前的 Bug：isFilterKeyword 含裸「职位」，把「推荐职位/期望职位」吞掉
    expect(res.sections).toContain('推荐职位');
    expect(res.sections).toContain('期望职位');
    expect(res.sections).toContain('互联网产品');
  });
});
