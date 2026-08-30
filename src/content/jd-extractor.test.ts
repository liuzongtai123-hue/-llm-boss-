// ============================================================================
// jd-extractor.test.ts · 7 字段只读提取验收（右侧详情面板）
// @vitest-environment jsdom
// ============================================================================
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  extractJobBrief,
  extractJobBriefAsync,
  extractCardBrief,
  extractDetailUrlFromPanel,
  looksLikeDetailPage,
  openJobDetailByUrl,
} from './jd-extractor';

describe('extractCardBrief · 列表页卡片', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div class="card-area">
        <li class="job-card-box">
          <div class="job-info">
            <div class="job-title clearfix">
              <a class="job-name" href="/job_detail/abc.html">高级产品经理</a>
              <span class="job-salary">28-38K·14薪</span>
            </div>
            <ul class="tag-list"><li>5-10年</li><li>本科</li></ul>
          </div>
          <div class="job-card-footer">
            <a class="boss-info">
              <div class="boss-logo"><img><span class="boss-online-icon"></span></div>
              <span class="boss-name">北京字节跳动科技有限公司</span>
            </a>
            <span class="company-location"> 深圳 </span>
          </div>
        </li>
      </div>`;
  });

  it('7 字段全部提取', () => {
    const card = document.querySelector('.card-area')!;
    const brief = extractCardBrief(card, 0);

    expect(brief.job_index).toBe(0);
    expect(brief.job_title).toBe('高级产品经理');
    expect(brief.company_name).toBe('北京字节跳动科技有限公司');
    expect(brief.salary_range).toBe('28-38K·14薪');
    expect(brief.city).toBe('深圳');
    expect(brief.url).toContain('/job_detail/abc');
    expect(brief.boss_active).toBe('');
  });

  it('薪资保留原文（不parse、不拆解）', () => {
    const card = document.querySelector('.card-area')!;
    const brief = extractCardBrief(card, 0);

    // 验收：薪资必须保留原文，不做正则拆解
    expect(brief.salary_range).toBe('28-38K·14薪');
    // 确保不是被拆解过的数字
    expect(brief.salary_range).not.toBe('28000');
  });

  it('城市来自 company-location 而非公司名', () => {
    const card = document.querySelector('.card-area')!;
    const brief = extractCardBrief(card, 0);

    // 验收：公司名包含"北京"，但城市字段来自 .company-location = 深圳
    expect(brief.city).toBe('深圳');
    expect(brief.city).not.toBe('北京');
  });

  it('job_key 同公司同标题值相同', () => {
    const card = document.querySelector('.card-area')!;
    const a = extractCardBrief(card, 0);
    const b = extractCardBrief(card, 1);
    expect(a.job_key).toBe(b.job_key);
  });
});

// ============================================================================
// 右侧详情面板测试（基于 2026-08-12 真机 dump 结构）
// ============================================================================
describe('extractJobBrief · 右侧详情面板', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <!-- 左侧列表（简化） -->
      <div class="job-list-container">
        <ul class="rec-job-list">
          <div class="card-area is-seen">
            <div class="job-card-wrap active">
              <li class="job-card-box">
                <div class="job-info">
                  <div class="job-title clearfix">
                    <a class="job-name" href="/job_detail/abc.html">agent产品实习生</a>
                    <span class="job-salary">200-300元/天</span>
                  </div>
                  <ul class="tag-list"><li>4天/周</li><li>5个月</li><li>本科</li></ul>
                </div>
                <div class="job-card-footer">
                  <a class="boss-info">
                    <span class="boss-name">上海自由量级智能科技</span>
                  </a>
                  <span class="company-location"> 上海 </span>
                </div>
              </li>
            </div>
          </div>
        </ul>
      </div>
      <!-- 右侧详情面板 -->
      <div class="job-detail-container">
        <div class="job-detail-box">
          <div class="job-detail-header">
            <div class="job-header-info">
              <div class="job-detail-info">
                <span class="job-name">agent产品实习生</span>
                <span class="job-salary">200-300元/天</span>
              </div>
              <ul class="tag-list">
                <li><a>北京</a></li>
                <li><span>4天/周 5个月</span></li>
                <li><span>本科</span></li>
              </ul>
            </div>
            <div class="job-detail-op clearfix">
              <a class="op-btn op-btn-like">收藏</a>
              <a class="op-btn op-btn-chat">立即沟通</a>
            </div>
          </div>
          <div class="job-detail-body">
            <h3 class="title">职位描述</h3>
            <ul class="job-label-list"><li>AI产品</li></ul>
            <p class="desc">
              <style>.xrBWcApBRCn{display:inline-block}</style>
              <span class="nGWerHiT">BOSS直聘</span>
              <span class="nyXdwSZdXGF">直聘</span>
              负责AI产品的需求分析与产品设计，参与产品全生命周期管理。
              要求对AI行业有深入理解，具备良好的数据分析能力。
            </p>
            <div class="job-boss-info">
              <div class="detail-figure"><img></div>
              <div>
                <h2 class="name">张女士<i class="icon-vip"></i><span class="boss-active-time">刚刚活跃</span></h2>
                <div class="boss-info-attr">上海自由量级智能科技 · 产品VP</div>
              </div>
            </div>
            <div class="job-address">
              <span class="job-address-title">工作地址</span>
              <p class="job-address-desc">北京朝阳区浦项中心浦项</p>
            </div>
          </div>
        </div>
      </div>`;
  });

  it('7 字段提取全部非空', () => {
    const brief = extractJobBrief('https://zhipin.com/job_detail/abc', 0);

    expect(brief.job_title).toBe('agent产品实习生');
    expect(brief.company_name).toBe('上海自由量级智能科技');
    expect(brief.salary_range).toBe('200-300元/天');
    expect(brief.city).toBe('北京');
    expect(brief.boss_active).toBe('刚刚活跃');
    expect(brief.jd_text).toContain('AI产品');
    expect(brief.jd_text).toContain('需求分析');
    expect(brief.jd_fingerprint).toBeTruthy();
  });

  it('JD 正文剥离 style 反爬噪声', () => {
    const brief = extractJobBrief('url', 0);

    // style 标签内容不应出现在 JD 正文中
    expect(brief.jd_text).not.toContain('display:inline-block');
    expect(brief.jd_text).not.toContain('.xrBWcApBRCn');
  });

  it('JD 正文包含水印文字（BOSS反爬，LLM 可过滤）', () => {
    const brief = extractJobBrief('url', 0);

    // 水印 span 文字仍在（只有 style 被剥离），LLM 可自行过滤
    expect(brief.jd_text).toContain('BOSS直聘');
    // 但实际 JD 内容也在
    expect(brief.jd_text).toContain('全生命周期管理');
  });

  it('公司名从 boss-info-attr 解析（不包含 Boss 头衔）', () => {
    const brief = extractJobBrief('url', 0);

    expect(brief.company_name).toBe('上海自由量级智能科技');
    expect(brief.company_name).not.toContain('产品VP');
    expect(brief.company_name).not.toContain('·');
  });

  it('城市读的是详情面板 tag-list 而非公司名', () => {
    const brief = extractJobBrief('url', 0);

    // 公司名含"上海"，但城市来自详情面板 tag-list = 北京
    expect(brief.city).toBe('北京');
    expect(brief.city).not.toBe('上海');
  });

  it('薪资保留原文不拆解', () => {
    const brief = extractJobBrief('url', 0);

    expect(brief.salary_range).toBe('200-300元/天');
    expect(brief.salary_range).not.toBe('200');
  });

  it('jd_fingerprint 长度非空且固定', () => {
    const a = extractJobBrief('url1', 0);
    const b = extractJobBrief('url2', 0);
    expect(a.jd_fingerprint).toBe(b.jd_fingerprint);
    expect(a.jd_fingerprint.length).toBe(8);
  });

  it('job_key 基于公司名+岗位名', () => {
    const brief = extractJobBrief('url', 0);
    expect(brief.job_key).toBeTruthy();
    expect(brief.job_key.length).toBeGreaterThan(0);
  });
});

describe('looksLikeDetailPage', () => {
  it('有 job-detail-container 时返回 true', () => {
    document.body.innerHTML = `<div class="job-detail-container"><div class="job-detail-box"></div></div>`;
    expect(looksLikeDetailPage()).toBe(true);
  });

  it('纯列表页（无 detail-container）返回 false', () => {
    document.body.innerHTML = `<div class="card-area"><a class="job-name">Something</a></div>`;
    expect(looksLikeDetailPage()).toBe(false);
  });
});

describe('extractJobBriefAsync · 点击左侧卡片打开详情面板', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div class="job-list-container">
        <ul class="rec-job-list">
          <div class="card-area">
            <div class="job-card-wrap" id="card-abc">
              <li class="job-card-box">
                <div class="job-info">
                  <div class="job-title clearfix">
                    <a class="job-name" href="/job_detail/abc.html">岗位A</a>
                  </div>
                </div>
              </li>
            </div>
          </div>
          <div class="card-area">
            <div class="job-card-wrap" id="card-def">
              <li class="job-card-box">
                <div class="job-info">
                  <div class="job-title clearfix">
                    <a class="job-name" href="/job_detail/def.html">岗位B</a>
                  </div>
                </div>
              </li>
            </div>
          </div>
        </ul>
      </div>
      <div class="job-detail-container">
        <div class="job-detail-box">
          <div class="job-detail-header">
            <div class="job-detail-info">
              <span class="job-name">岗位A</span>
              <span class="job-salary">15-25K</span>
            </div>
            <div class="job-detail-op"><a class="op-btn-chat">立即沟通</a></div>
          </div>
          <div class="job-detail-body">
            <p class="desc">岗位A的JD</p>
            <div class="job-boss-info"><div class="boss-info-attr">公司A · HR</div></div>
            <a class="more-job-btn" href="/job_detail/abc.html?securityId=ABC123&ka=company_more_job_abc">查看更多信息</a>
          </div>
        </div>
      </div>`;

    // 模拟 BOSS 点击卡片后右侧面板切换（用 replaceChildren 避免触发 textContent 静默写入扫描）
    const cardB = document.querySelector('#card-def .job-card-box')!;
    cardB.addEventListener('click', () => {
      const name = document.querySelector('.job-detail-info .job-name')!;
      name.replaceChildren(document.createTextNode('岗位B'));
      const desc = document.querySelector('.job-detail-body p.desc')!;
      desc.replaceChildren(document.createTextNode('岗位B的JD'));
      const attr = document.querySelector('.boss-info-attr')!;
      attr.replaceChildren(document.createTextNode('公司B · 经理'));
      const more = document.querySelector('.more-job-btn')!;
      more.setAttribute('href', '/job_detail/def.html?securityId=DEF123&ka=company_more_job_def');
    });
  });

  it('点击目标卡片后提取对应岗位信息', async () => {
    // 调试：先确认原生 click 能触发监听器（jsdom 中 clickWithPointerEvents 的事件序列可能不被识别）
    const cardB = document.querySelector('#card-def .job-card-box')!;
    (cardB as HTMLElement).click();
    expect(document.querySelector('.job-detail-info .job-name')?.textContent).toBe('岗位B');

    // 重置后再测 async 链路
    document.querySelector('.job-detail-info .job-name')!.replaceChildren(document.createTextNode('岗位A'));
    document.querySelector('.job-detail-body p.desc')!.replaceChildren(document.createTextNode('岗位A的JD'));
    document.querySelector('.boss-info-attr')!.replaceChildren(document.createTextNode('公司A · HR'));

    const brief = await extractJobBriefAsync('/job_detail/def.html', 0);

    expect(brief.job_title).toBe('岗位B');
    expect(brief.company_name).toBe('公司B');
    expect(brief.jd_text).toContain('岗位B的JD');
  });

  it('目标 URL 未找到卡片 → 仍返回当前面板信息（兜底）', async () => {
    const brief = await extractJobBriefAsync('/job_detail/notfound.html', 0);

    expect(brief.job_title).toBe('岗位A');
  });

  it('openJobDetailByUrl：面板标题未切换到目标岗位时不会立即返回（防薪资截图截到旧岗位）', async () => {
    vi.useFakeTimers();
    try {
      // 去掉 beforeEach 给 #card-def 加的"同步切换标题"监听器（cloneNode 会丢弃事件监听器），
      // 模拟真实场景：点击卡片后面板还停在上一个岗位（标题=岗位A），目标却是岗位B。
      const cardB = document.querySelector('#card-def .job-card-box')!;
      const clone = cardB.cloneNode(true) as HTMLElement;
      cardB.parentElement!.replaceChild(clone, cardB);

      const p = openJobDetailByUrl('/job_detail/def.html');
      // 快进 600ms（sleep 120ms + 多轮 150ms 轮询）：标题仍是岗位A —— 旧代码这里早就 resolve true 了
      await vi.advanceTimersByTimeAsync(600);
      expect(document.querySelector('.job-detail-info .job-name')?.textContent).toBe('岗位A');
      // 继续快进超过 3s 超时：必须返回 false，绝不带"旧岗位已就绪"的假信号
      await vi.advanceTimersByTimeAsync(4000);
      await expect(p).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('openJobDetailByUrl：面板标题已匹配目标岗位 → 正常返回 true', async () => {
    // 卡片 abc 没有切换监听器，点击后面板标题保持"岗位A"，与卡片标题（岗位A）一致 → 立即匹配
    const ok = await openJobDetailByUrl('/job_detail/abc.html');
    expect(ok).toBe(true);
  });

  it('薪资元素滚动到视口后记录 salary_rect（供 D1 视觉判定）', async () => {
    // 模拟真实 getBoundingClientRect（jsdom 默认全 0）
    const salaryEl = document.querySelector('.job-detail-info .job-salary') as HTMLElement | null;
    if (salaryEl) {
      Object.defineProperty(salaryEl, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ left: 100, top: 50, width: 200, height: 30, right: 300, bottom: 80, x: 100, y: 50, toJSON: () => ({}) }),
      });
    }
    // 先手动点开目标卡片（复用 beforeEach 里的监听器）
    const cardB = document.querySelector('#card-def .job-card-box')!;
    (cardB as HTMLElement).click();

    const brief = await extractJobBriefAsync('/job_detail/def.html', 0);
    expect(brief.salary_rect).toBeTruthy();
    expect(brief.salary_rect).toMatchObject({ x: 100, y: 50, width: 200, height: 30 });
    expect(brief.salary_rect!.vw).toBeGreaterThan(0);
  });

  it('提取 JD 同时缓存 detail_url（含 securityId，供 N7 新标签页投递使用）', async () => {
    const cardB = document.querySelector('#card-def .job-card-box')!;
    (cardB as HTMLElement).click();

    const brief = await extractJobBriefAsync('/job_detail/def.html', 0);
    expect(brief.detail_url).toContain('/job_detail/def.html');
    expect(brief.detail_url).toContain('securityId=DEF123');
    expect(brief.detail_url).toContain('ka=company_more_job_def');
  });
});

describe('extractDetailUrlFromPanel · 右侧面板详情 URL', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('从 .job-detail-container a.more-job-btn 提取含 securityId 的绝对 URL', () => {
    document.body.innerHTML = `
      <div class="job-detail-container">
        <div class="job-detail-box">
          <a class="more-job-btn" href="/job_detail/abc.html?securityId=xyz123&ka=company_more_job_abc">查看更多信息</a>
        </div>
      </div>`;
    const url = extractDetailUrlFromPanel();
    expect(url).toContain('/job_detail/abc.html');
    expect(url).toContain('securityId=xyz123');
    expect(url).toContain('ka=company_more_job_abc');
  });

  it('按钮 href 不含 securityId 时返回 null（避免用无效 URL 开新标签页）', () => {
    document.body.innerHTML = `
      <div class="job-detail-container">
        <a class="more-job-btn" href="/job_detail/abc.html">查看更多信息</a>
      </div>`;
    expect(extractDetailUrlFromPanel()).toBeNull();
  });

  it('右侧面板未加载时返回 null', () => {
    document.body.innerHTML = '<div class="job-list-container"></div>';
    expect(extractDetailUrlFromPanel()).toBeNull();
  });
});
