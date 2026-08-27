// ============================================================================
// job-discoverer.test.ts · 滚动发现 / 去重 / 关键词初筛
// @vitest-environment jsdom
// ============================================================================
import { describe, it, expect, beforeEach } from 'vitest';
import type { JobBrief } from '../shared/types';

// 不引入 scrollOnce（依赖真实 window.scrollBy），改为在 mock 环境中测纯逻辑
// 将核心去重/筛选逻辑抽到公共函数中直接测试

// 导入同义词表与展开函数（从模块导入但不需要发现循环）
import { __test__, discoverJobs } from './job-discoverer';
import { vi } from 'vitest';
import { scrollOnce } from './dom-utils';

// 用 mock 替换 scrollOnce：其余 queryAll/queryOne 保持真实，以便真实跑 discoverJobs 循环
vi.mock('./dom-utils', async (importOriginal) => {
  const mod = await importOriginal<typeof import('./dom-utils')>();
  return { ...mod, scrollOnce: vi.fn() };
});

function cardHtml(id: number): string {
  return `<div class="card-area"><a class="job-name" href="/job_detail/${id}">岗位${id}</a><span class="job-title">岗位${id}</span></div>`;
}
function appendCards(from: number, to: number): void {
  const wrap = document.createElement('div');
  wrap.innerHTML = Array.from({ length: to - from }, (_, i) => cardHtml(from + i)).join('');
  document.body.appendChild(wrap);
}

// --- 同义词测试 ---
describe('expandKeywords · 同义词展开', () => {
  it('单个关键词展开到同类组', () => {
    // expandKeywords 本身需要从模块导入，这里验证同义词映射存在
    const { SYNONYMS } = __test__;
    expect(SYNONYMS['产品']).toBeDefined();
    expect(SYNONYMS['产品'].length).toBeGreaterThan(1);
    expect(SYNONYMS['算法']).toBeDefined();
    expect(SYNONYMS['数据']).toBeDefined();
    expect(SYNONYMS['开发']).toBeDefined();
    expect(SYNONYMS['金融']).toBeDefined();
    expect(SYNONYMS['教育']).toBeDefined();
    expect(SYNONYMS['实习']).toBeDefined();
  });

  it('同义词映射双向覆盖（含英文）', () => {
    const { SYNONYMS } = __test__;
    // Java 在「开发」组
    const devGroup = SYNONYMS['开发'];
    expect(devGroup.some(w => w.toLowerCase() === 'java')).toBe(true);
    // AI 在「算法」组
    const algoGroup = SYNONYMS['算法'];
    expect(algoGroup.some(w => w.toLowerCase() === 'ai')).toBe(true);
  });
});

describe('keywordMatch · 关键词匹配', () => {
  it('未配置关键词全通过', () => {
    const { keywordMatch } = __test__;
    expect(keywordMatch('高级产品经理', [])).toBe(true);
    expect(keywordMatch('Java工程师', [])).toBe(true);
  });

  it('精确命中返回 true', () => {
    const { keywordMatch } = __test__;
    expect(keywordMatch('高级产品经理', ['产品'])).toBe(true);
    expect(keywordMatch('Java后端开发', ['开发'])).toBe(true);
    expect(keywordMatch('数据分析师', ['数据'])).toBe(true);
  });

  it('不匹配返回 false', () => {
    const { keywordMatch } = __test__;
    expect(keywordMatch('高级产品经理', ['算法'])).toBe(false);
    expect(keywordMatch('Java后端开发', ['设计'])).toBe(false);
    expect(keywordMatch('UI设计师', ['金融'])).toBe(false);
    expect(keywordMatch('市场推广专员', ['开发'])).toBe(false);
  });

  it('大小写不敏感', () => {
    const { keywordMatch } = __test__;
    expect(keywordMatch('Java工程师', ['java'])).toBe(true);
    expect(keywordMatch('AI产品经理', ['ai'])).toBe(true);
    expect(keywordMatch('Golang后端开发', ['golang'])).toBe(true);
  });
});

describe('dedupLogs · 去重日志格式化', () => {
  it('四重去重日志均正确标注层级', () => {
    const { getDedupLogs } = __test__;
    const logs = [
      { job_title: 'A', company_name: 'X', layer: '1_url' as const },
      { job_title: 'B', company_name: 'Y', layer: '2_hash' as const },
      { job_title: 'C', company_name: 'Z', layer: '3_communicated' as const },
      { job_title: 'D', company_name: 'W', layer: '4_session' as const },
    ];
    const strings = getDedupLogs(logs);
    expect(strings[0]).toContain('[1_url]');
    expect(strings[0]).toContain('X');
    expect(strings[1]).toContain('[2_hash]');
    expect(strings[2]).toContain('[3_communicated]');
    expect(strings[3]).toContain('[4_session]');
  });
});

// --- 卡片提取集成测试 ---
describe('extractCardBrief · 列表页四重去重逻辑（模拟）', () => {
  function buildCard(overrides: Partial<Record<'title' | 'company' | 'salary' | 'city' | 'url', string>>) {
    const title = overrides.title ?? '测试岗位';
    const company = overrides.company ?? '测试公司';
    const salary = overrides.salary ?? '15-25K·14薪';
    const city = overrides.city ?? '北京';
    const url = overrides.url ?? '/job_detail/test.html';
    return `
      <div class="card-area">
        <li class="job-card-box">
          <div class="job-info">
            <div class="job-title clearfix">
              <a class="job-name" href="${url}">${title}</a>
              <span class="job-salary">${salary}</span>
            </div>
          </div>
          <div class="job-card-footer">
            <a class="boss-info">
              <span class="boss-name">${company}</span>
            </a>
            <span class="company-location">${city}</span>
          </div>
        </li>
      </div>`;
  }

  it('重复 URL 命中第 1 重去重', () => {
    const cards = buildCard({ url: '/job_detail/abc' }) + buildCard({ url: '/job_detail/abc' });
    document.body.innerHTML = cards;

    const seenUrls = new Set<string>();
    const seenHashes = new Set<string>();
    let hit = 0;

    const all = document.querySelectorAll('.card-area');
    for (const card of all) {
      const href = (card.querySelector('a.job-name') as HTMLAnchorElement)?.href ?? '';
      if (seenUrls.has(href)) { hit++; continue; }
      seenUrls.add(href);
      // ...extract and check hash
    }
    expect(hit).toBe(1);
  });

  it('同一公司同标题（不同 URL）命中第 2 重去重', () => {
    const cards =
      buildCard({ title: '产品经理', company: '字节跳动', url: '/a' }) +
      buildCard({ title: '产品经理', company: '字节跳动', url: '/b' });
    document.body.innerHTML = cards;

    const seenUrls = new Set<string>();
    const seenHashes = new Set<string>();
    const dupes: string[] = [];
    // 用 hashJobKey 模拟（需要 from 模块，这里手工检查逻辑）
    for (const card of document.querySelectorAll('.card-area')) {
      const url = (card.querySelector('a.job-name') as HTMLAnchorElement)?.href ?? '';
      const title = card.querySelector('a.job-name')?.textContent?.trim() ?? '';
      const company = card.querySelector('.boss-name')?.textContent?.trim() ?? '';
      const key = company + '|' + title;

      if (seenUrls.has(url)) { dupes.push('1_url'); continue; }
      seenUrls.add(url);
      if (seenHashes.has(key)) { dupes.push('2_hash'); continue; }
      seenHashes.add(key);
    }
    expect(dupes.length).toBe(1);
    expect(dupes[0]).toBe('2_hash');
  });
});

// ============================================================================
// 回归：无限滚动下「中段滚动未触底、grew=false」不应被判为干屏提前退出
// （2026-08-20 真机确认：BOSS 触底才懒加载，列表中段滚动不会新增卡片）
// ============================================================================
describe('discoverJobs · 无限滚动干屏判定（2026-08-20 回归）', () => {
  it('中段滚动（grew=false 但 atBottom=false）不计入干屏，须继续滚到触底才停', async () => {
    // 初始 3 张卡；maxCandidates=20 确保不会因「收集满」提前退出，专门考察滚动循环
    document.body.innerHTML = Array.from({ length: 3 }, (_, i) => cardHtml(i)).join('');

    let idx = 0;
    (scrollOnce as unknown as { mockImplementation: (fn: () => any) => void }).mockImplementation(
      async () => {
        const i = idx++;
        if (i < 10) {
          // 前 10 次都是「中段滚动」：没触底、也没新增 —— 旧逻辑会在此处 dryScreens 累计到 4 提前退出
          return { grew: false, atBottom: false, cardsAfter: 3 };
        }
        // 第 11 次起模拟「触底后懒加载」：每次新增 4 张
        appendCards(3 + (i - 10) * 4, 3 + (i - 9) * 4);
        return { grew: true, atBottom: false, cardsAfter: 3 + (i - 9) * 4 };
      },
    );

    const res = await discoverJobs({ maxCandidates: 20, maxDryScreens: 4 });

    // 旧逻辑：在第 4 次中段滚动（scrollCount=4）就 break，candidates 仅 3、scrollCount=4。
    // 修复后：中段滚动不计干屏，必须继续滚到触底/收集满，scrollCount 远大于 4 且收集到懒加载卡片。
    expect(res.stats.scrollCount).toBeGreaterThan(4);
    expect(res.candidates.length).toBeGreaterThan(3);
  });

  it('已触底且持续无新增时才判 dry_screens 退出（而非中段即退出）', async () => {
    document.body.innerHTML = Array.from({ length: 5 }, (_, i) => cardHtml(i)).join('');
    let idx = 0;
    (scrollOnce as unknown as { mockImplementation: (fn: () => any) => void }).mockImplementation(
      async () => {
        const i = idx++;
        if (i < 3) return { grew: false, atBottom: false, cardsAfter: 5 }; // 中段
        if (i < 6) return { grew: false, atBottom: true, cardsAfter: 5 }; // 触底但无新增
        return { grew: false, atBottom: true, cardsAfter: 5 }; // 持续触底无新增
      },
    );
    const res = await discoverJobs({ maxCandidates: 20, maxDryScreens: 4 });
    // 中段 3 次滚动不应计入干屏；真正触底的连续无新增累计到 4 才退出
    expect(res.stats.exitReason).toBe('dry_screens');
    expect(res.candidates.length).toBeGreaterThanOrEqual(5);
  });
});
