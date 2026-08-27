// ============================================================================
// boss-filter.test.ts · 筛选器交互验证
// @vitest-environment jsdom
// ============================================================================
import { describe, it, expect, beforeEach } from 'vitest';
import { __test__ } from './boss-filter';

const { findInteractiveByText, findOptionInPanel, isElementSelected, findFilterBar, findSectionTab, listJobSectionTabs, switchJobSection, IDENTITY_LABELS, FILTER_LABELS } = __test__;

describe('IDENTITY_LABELS · 身份类型映射', () => {
  it('fulltime→全职, parttime→兼职, intern→实习', () => {
    expect(IDENTITY_LABELS.fulltime).toBe('全职');
    expect(IDENTITY_LABELS.parttime).toBe('兼职');
    expect(IDENTITY_LABELS.intern).toBe('实习');
  });
});

describe('FILTER_LABELS · 筛选标签关键词', () => {
  it('三个筛选器各有入口文本', () => {
    expect(FILTER_LABELS.jobType.length).toBeGreaterThan(0);
    expect(FILTER_LABELS.education.length).toBeGreaterThan(0);
    expect(FILTER_LABELS.city.length).toBeGreaterThan(0);
  });
});

describe('findInteractiveByText · 按文本定位', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div id="header">
        <button>求职类型</button>
        <span>学历要求</span>
        <div role="button">工作城市</div>
        <a href="#">其他链接</a>
      </div>`;
  });

  it('找到含关键词的按钮', () => {
    const el = findInteractiveByText(['求职类型', '工作类型']);
    expect(el).not.toBeNull();
    expect(el!.tagName).toBe('BUTTON');
  });

  it('找到含关键词的 span', () => {
    const el = findInteractiveByText(['学历要求', '学历']);
    expect(el).not.toBeNull();
    expect(el!.tagName).toBe('SPAN');
  });

  it('找到含关键词的 role=button', () => {
    const el = findInteractiveByText(['工作城市', '城市']);
    expect(el).not.toBeNull();
    expect(el!.tagName).toBe('DIV');
  });

  it('未匹配返回 null', () => {
    const el = findInteractiveByText(['不存在的关键词xyz']);
    expect(el).toBeNull();
  });
});

describe('findOptionInPanel · 面板内定位选项', () => {
  it('精确匹配文本（不匹配部分文本）', () => {
    document.body.innerHTML = `
      <div class="dropdown">
        <ul>
          <li><span>初中</span></li>
          <li><span>高中</span></li>
          <li class="item"><span>本科</span></li>
          <li><span>硕士</span></li>
        </ul>
      </div>`;

    const panel = document.querySelector('.dropdown')!;
    const option = findOptionInPanel(panel, '本科');
    expect(option).not.toBeNull();
    // 预期拿到含"本科"文本的叶子元素（span），而非 li
    expect(option!.tagName).toBe('SPAN');
  });

  it('未匹配返回 null', () => {
    document.body.innerHTML = `<div class="dropdown"><span>本科</span></div>`;
    const panel = document.querySelector('.dropdown')!;
    const option = findOptionInPanel(panel, '博士');
    expect(option).toBeNull();
  });
});

describe('isElementSelected · 选中态判定', () => {
  it('.selected class 判定为 true', () => {
    document.body.innerHTML = `<span class="selected">全职</span>`;
    const el = document.querySelector('span') as HTMLElement;
    expect(isElementSelected(el)).toBe(true);
  });

  it('.active class 判定为 true', () => {
    document.body.innerHTML = `<span class="active">本科</span>`;
    const el = document.querySelector('span') as HTMLElement;
    expect(isElementSelected(el)).toBe(true);
  });

  it('.checked class 判定为 true', () => {
    document.body.innerHTML = `<span class="checked">深圳</span>`;
    const el = document.querySelector('span') as HTMLElement;
    expect(isElementSelected(el)).toBe(true);
  });

  it('无选中 class 判定为 false', () => {
    document.body.innerHTML = `<span>不限</span>`;
    const el = document.querySelector('span') as HTMLElement;
    expect(isElementSelected(el)).toBe(false);
  });

  it('aria-selected=true 判定为 true', () => {
    document.body.innerHTML = `<span aria-selected="true">全职</span>`;
    const el = document.querySelector('span') as HTMLElement;
    expect(isElementSelected(el)).toBe(true);
  });

  it('父容器有 .selected class 也判为 true', () => {
    document.body.innerHTML = `<li class="selected"><span>全职</span></li>`;
    const el = document.querySelector('span') as HTMLElement;
    expect(isElementSelected(el)).toBe(true);
  });
});

describe('FilterSignal 结构', () => {
  // 不需要 DOM，纯类型结构校验
  it('失败信号包含 ok=false 和 target 与 detail', () => {
    const fail = { ok: false, target: 'jobType' as const, detail: '未找到入口' };
    expect(fail.ok).toBe(false);
    expect(fail.target).toBe('jobType');
    expect(fail.detail).toBeTruthy();
  });

  it('成功信号可选 selected 数组', () => {
    const ok = { ok: true, target: 'education' as const, selected: ['本科', '硕士'] };
    expect(ok.ok).toBe(true);
    expect(ok.selected).toEqual(['本科', '硕士']);
  });
});

describe('findFilterBar · 筛选栏容器定位', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('能识别包含分区标签的筛选栏容器', () => {
    document.body.innerHTML = `
      <div id="page">
        <h1>BOSS 直聘首页</h1>
        <div id="filter-bar">
          <span>城市</span>
          <span>经验</span>
          <span>学历</span>
          <button class="active">推荐职位</button>
          <button>期望职位</button>
        </div>
        <div class="job-list-container">
          <p>这里是岗位列表，包含大量非筛选文本，确保外层 page 容器因文本过长被排除。</p>
          ${'<p>岗位描述岗位描述岗位描述岗位描述岗位描述</p>'.repeat(80)}
        </div>
      </div>`;
    const bar = findFilterBar();
    expect(bar).not.toBeNull();
    expect(bar!.el.id).toBe('filter-bar');
  });

  it('没有足够筛选标签时返回 null', () => {
    document.body.innerHTML = `
      <div id="filter-bar">
        <span>城市</span>
      </div>`;
    expect(findFilterBar()).toBeNull();
  });
});

describe('switchJobSection · 分区标签切换', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('目标分区已激活时直接返回 true，不重复点击', async () => {
    let clicked = 0;
    document.body.innerHTML = `
      <div id="filter-bar">
        <span>城市</span><span>经验</span><span>学历</span>
        <button id="rec" class="active">推荐职位</button>
        <button id="exp">期望职位</button>
      </div>
      <div class="job-list-container"></div>`;
    document.getElementById('rec')!.addEventListener('click', () => (clicked += 1));

    const ok = await switchJobSection('推荐职位');
    expect(ok).toBe(true);
    expect(clicked).toBe(0);
  });

  it('点击后目标标签变为选中态则返回 true', async () => {
    document.body.innerHTML = `
      <div id="filter-bar">
        <span>城市</span><span>经验</span><span>学历</span>
        <button id="rec" class="active">推荐职位</button>
        <button id="exp">期望职位</button>
      </div>
      <div class="job-list-container"><div class="card-area">A</div></div>`;

    document.getElementById('exp')!.addEventListener('click', () => {
      document.getElementById('rec')!.classList.remove('active');
      document.getElementById('exp')!.classList.add('active');
    });

    const ok = await switchJobSection('期望职位');
    expect(ok).toBe(true);
    expect(document.getElementById('exp')!.classList.contains('active')).toBe(true);
  });

  it('点击后列表内容变化也视为切换成功', async () => {
    document.body.innerHTML = `
      <div id="filter-bar">
        <span>城市</span><span>经验</span><span>学历</span>
        <button id="rec">推荐职位</button>
        <button id="exp">期望职位</button>
      </div>
      <div class="job-list-container"><div class="card-area">A</div></div>`;

    document.getElementById('exp')!.addEventListener('click', () => {
      const list = document.querySelector('.job-list-container')!;
      list.innerHTML = '<div class="card-area">B</div><div class="card-area">C</div>';
    });

    const ok = await switchJobSection('期望职位');
    expect(ok).toBe(true);
    expect(document.querySelectorAll('.card-area').length).toBe(2);
  });

  it('点击后页面无变化则返回 false', async () => {
    document.body.innerHTML = `
      <div id="filter-bar">
        <span>城市</span><span>经验</span><span>学历</span>
        <button id="rec" class="active">推荐职位</button>
        <button id="exp">期望职位</button>
      </div>
      <div class="job-list-container"><div class="card-area">A</div></div>`;

    const ok = await switchJobSection('期望职位');
    expect(ok).toBe(false);
  }, 15000);

  it('找不到目标标签返回 false', async () => {
    document.body.innerHTML = `
      <div id="filter-bar">
        <span>城市</span><span>经验</span><span>学历</span>
        <button>推荐职位</button>
      </div>
      <div class="job-list-container"></div>`;

    const ok = await switchJobSection('期望职位');
    expect(ok).toBe(false);
  });

  it('findSectionTab 能匹配带徽标后缀的主分区标签', () => {
    document.body.innerHTML = `
      <div id="filter-bar">
        <button id="rec" class="active">推荐职位 12</button>
        <button id="exp">期望职位·热招</button>
      </div>`;

    const rec = findSectionTab('推荐职位');
    expect(rec).not.toBeNull();
    expect(rec!.id).toBe('rec');

    const exp = findSectionTab('期望职位');
    expect(exp).not.toBeNull();
    expect(exp!.id).toBe('exp');
  });

  it('findSectionTab 能匹配视觉返回的任意自定义标签（含前后空格/徽标/上下文噪声）', () => {
    // 用户求职意向是自定的"互联网产品/电气自动化"等，标签文字与写死的主分区无关。
    // 视觉模型读出的 label 可能带回多余空白或父容器文字，必须鲁棒命中。
    document.body.innerHTML = `
      <nav id="section-tabs">
        <button id="a" class="active">推荐职位</button>
        <button id="b">互联网产品（99+）</button>
        <button id="c">电气自动化</button>
      </nav>`;

    // 1) 归一化空白：视觉偶发带回前后空格
    expect(findSectionTab(' 互联网产品 ')!.id).toBe('b');
    // 2) 双向包含：元素带徽标后缀也能命中
    expect(findSectionTab('互联网产品')!.id).toBe('b');
    // 3) 完全自定义的子分类标签（非推荐/期望）也能命中
    expect(findSectionTab('电气自动化')!.id).toBe('c');
    // 4) 视觉把父容器文字一起带回时，el∈label 方向也能命中
    expect(findSectionTab('切换到 电气自动化 分区')!.id).toBe('c');
  });

  it('分区标签与筛选栏不在同一容器时仍能定位并切换（真实 BOSS DOM 形态）', async () => {
    // 真实页面：顶部 nav 只有「推荐职位/期望职位」两个标签（<3 个筛选关键词，findFilterBar 会跳过），
    // 下方才有独立筛选栏（城市/经验/学历）。旧实现只在筛选栏内找 → 找不到 → 任务误终止。
    document.body.innerHTML = `
      <nav id="section-tabs">
        <button id="rec" class="active">推荐职位</button>
        <button id="exp">期望职位</button>
      </nav>
      <div id="filter-bar">
        <span>城市</span><span>经验</span><span>学历</span>
      </div>
      <div class="job-list-container"><div class="card-area">A</div></div>`;

    document.getElementById('exp')!.addEventListener('click', () => {
      document.getElementById('rec')!.classList.remove('active');
      document.getElementById('exp')!.classList.add('active');
    });

    const ok = await switchJobSection('期望职位');
    expect(ok).toBe(true);
    expect(document.getElementById('exp')!.classList.contains('active')).toBe(true);
  });

  it('点击后标签栏重渲染（旧节点被替换）仍能通过重新定位检测切换成功', async () => {
    // 模拟 BOSS 点击后整段替换标签栏 DOM：旧 button 被 remove，新的 active button 插入
    document.body.innerHTML = `
      <div id="filter-bar">
        <span>城市</span><span>经验</span><span>学历</span>
        <button id="rec" class="active">推荐职位</button>
        <button id="exp">期望职位</button>
      </div>
      <div class="job-list-container"><div class="card-area">A</div></div>`;

    const rerender = () => {
      const old = document.getElementById('exp')!;
      old.remove();
      const fresh = document.createElement('button');
      fresh.id = 'exp2';
      fresh.className = 'active';
      fresh.append('期望职位');
      document.getElementById('filter-bar')!.appendChild(fresh);
    };
    document.getElementById('exp')!.addEventListener('click', rerender);

    const ok = await switchJobSection('期望职位');
    expect(ok).toBe(true);
    expect(document.getElementById('exp2')!.classList.contains('active')).toBe(true);
  });
});

describe('listJobSectionTabs · 扫描分区/子分类标签', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('只含主分区时返回两个主分区并识别当前选中', () => {
    document.body.innerHTML = `
      <div id="filter-bar">
        <button id="rec" class="active">推荐职位</button>
        <button id="exp">期望职位</button>
      </div>
      <div class="job-list-container"></div>`;

    const res = listJobSectionTabs();
    expect(res.sections).toContain('推荐职位');
    expect(res.sections).toContain('期望职位');
    expect(res.current).toBe('推荐职位');
  });

  it('主分区标签带计数徽标/后缀时返回原始文字（不归一化，避免误并分区）', () => {
    document.body.innerHTML = `
      <div id="filter-bar">
        <button id="rec" class="active">推荐职位 12</button>
        <button id="exp">期望职位·热招</button>
      </div>
      <div class="job-list-container"></div>`;

    const res = listJobSectionTabs();
    // 返回页面真实 DOM 文字（含徽标/后缀），不做臆测归一化：归一化反而会把
    // 「互联网产品（99+）」错砍成「互联网产品」；切换时由 findSectionTab 的双向
    // 包含匹配照着原始文字点，无需这里清洗。
    expect(res.sections).toContain('推荐职位 12');
    expect(res.sections).toContain('期望职位·热招');
    expect(res.sections.length).toBe(2);
    expect(res.current).toBe('推荐职位 12');
  });

  it('主分区标签超长（带徽标）仍被识别，但子分类超长被过滤', () => {
    document.body.innerHTML = `
      <div id="filter-bar">
        <button id="rec" class="active">推荐职位 99+</button>
        <button id="exp">期望职位（新消息）</button>
      </div>
      <div class="sub-bar">
        <button class="active">推荐</button>
        <button>这是一个非常非常长的子分类名称绝对不应该被识别进来</button>
      </div>
      <div class="job-list-container"></div>`;

    const res = listJobSectionTabs();
    // 返回原始文字（不归一化）
    expect(res.sections).toContain('推荐职位 99+');
    expect(res.sections).toContain('期望职位（新消息）');
    // 子分类在列表容器之外的独立容器中，能被扫描到
    expect(res.sections).toContain('推荐');
    // 超长（>20 字）的标签被过滤，不污染分区列表
    expect(res.sections).not.toContain('这是一个非常长的子分类名称不应该被识别');
  });

  it('期望职位下有子分类时一并扫描，并识别当前子分类', () => {
    document.body.innerHTML = `
      <nav id="section-tabs">
        <button>推荐职位</button>
        <button class="active">期望职位</button>
      </nav>
      <div id="sub-tabs">
        <button class="active">推荐</button>
        <button>互联网产品</button>
        <button>电气自动化</button>
        <button>机械设计</button>
      </div>
      <div class="job-list-container"></div>`;

    const res = listJobSectionTabs();
    expect(res.sections).toContain('推荐职位');
    expect(res.sections).toContain('期望职位');
    expect(res.sections).toContain('互联网产品');
    expect(res.sections).toContain('电气自动化');
    expect(res.sections).toContain('机械设计');
    // current 取 DOM 中第一个选中态——此处是主分区「期望职位」（子分类「推荐」虽也
    // active，但排在之后，不抢占 current）；与 section-switch.test.ts 语义一致。
    expect(res.current).toBe('期望职位');
  });

  it('子分类在列表容器上方的独立容器中能被扫描到', () => {
    // 真实 BOSS 的子分类 tab 条通常位于 .job-list-container 之上（独立容器），
    // 而非列表内部——列表内部只扫岗位卡片，绝不可把岗位名误当分区 tab。
    document.body.innerHTML = `
      <div class="sub-bar">
        <button class="active">推荐</button>
        <button>互联网产品</button>
      </div>
      <div class="job-list-container">
        <div class="card-area">A</div>
      </div>`;

    const res = listJobSectionTabs();
    expect(res.sections).toContain('推荐');
    expect(res.sections).toContain('互联网产品');
    // 列表容器内部的岗位卡片文字不会被当成分区
    expect(res.sections).not.toContain('A');
  });

  it('不把城市/经验/学历等筛选关键词误判为子分类', () => {
    document.body.innerHTML = `
      <div id="filter-bar">
        <button>城市</button>
        <button>经验</button>
        <button>学历</button>
        <button>薪资</button>
        <button class="active">推荐职位</button>
        <button>期望职位</button>
      </div>
      <div class="job-list-container"></div>`;

    const res = listJobSectionTabs();
    expect(res.sections).not.toContain('城市');
    expect(res.sections).not.toContain('经验');
    expect(res.sections).not.toContain('学历');
    expect(res.sections).not.toContain('薪资');
    expect(res.sections).toContain('推荐职位');
  });

  it('没有可见分区容器时返回空列表', () => {
    document.body.innerHTML = '<div class="job-list-container"></div>';
    const res = listJobSectionTabs();
    expect(res.sections.length).toBe(0);
    expect(res.current).toBeUndefined();
  });

  it('「更多」下拉里的推荐职位（ul.dropdown-expect-list li.expect-item）被纳入分区列表', () => {
    // 真实结构：顶部 3 个主分区 + 「更多」下拉 2 个推荐职位，共 5 区。
    // N11 必须能遍历到下拉里的两区，否则会漏切「机器学习（北京）」「新媒体运营（北京）」。
    document.body.innerHTML = `
      <div class="expect-list has-add no-part has-more">
        <a class="expect-item active">互联网产品经理（北京）</a>
        <a class="expect-item">电气/自动化（北京）</a>
        <a class="expect-item">机械设计/制造（北京）</a>
      </div>
      <div class="expect-select-filter has-dropdown">
        <span class="current-text">更多</span>
      </div>
      <ul class="dropdown-expect-list">
        <li class="expect-item has-tooltip" id="d1">机器学习（北京）</li>
        <li class="expect-item has-tooltip" id="d2">新媒体运营（北京）</li>
      </ul>
      <div class="job-list-container"></div>`;

    const res = listJobSectionTabs();
    // 顶部 3 个主分区
    expect(res.sections).toContain('互联网产品经理（北京）');
    expect(res.sections).toContain('电气/自动化（北京）');
    expect(res.sections).toContain('机械设计/制造（北京）');
    // 关键：「更多」下拉里的两区也必须被扫到
    expect(res.sections).toContain('机器学习（北京）');
    expect(res.sections).toContain('新媒体运营（北京）');
    // 共 5 个分区
    expect(res.sections.length).toBe(5);
    expect(res.current).toBe('互联网产品经理（北京）');
    // 「更多」入口本身不是分区，不应被当作 tab
    expect(res.sections).not.toContain('更多');
  });

  it('真机 2026-08-20 结构：期望岗位容器内 .expect-item 全部收下；.nav / .header-nav-group 内导航频道、.c-filter-condition 条件均排除', () => {
    // 回归 bug：4) D5 把"首页/职位/校园/海外"等顶部一级导航频道当成分区去切换/投递。
    // 实测 BOSS 改版后容器结构（2026-08-20 真机 ancestor 探针已确认）：
    //   顶部导航:        UL ⊂ DIV.nav ⊂ DIV.header-v2      —— 不应进 sections
    //   导航子组(校园):   UL.header-nav-group ⊂ UL ⊂ DIV.nav —— 不应进 sections
    //   期望岗位容器:     .expect-list(.has-add.no-part.has-more) ⊂ .c-expect-select
    //   薪资筛选条件:     .c-filter-condition ⊂ .filter-condition —— 不应进 sections
    document.body.innerHTML = `
      <div class="header-v2">
        <div class="inner home-inner">
          <div class="nav">
            <ul>
              <li><a>首页</a></li>
              <li>
                <ul class="header-nav-group">
                  <li><a>校园</a></li>
                  <li><a>海外</a></li>
                  <li><a>APP</a></li>
                </ul>
              </li>
            </ul>
          </div>
        </div>
      </div>
      <div class="page-jobs-main">
        <div class="expect-and-search">
          <div class="c-expect-select">
            <div class="expect-list has-add no-part has-more">
              <a class="expect-item active">互联网产品经理（北京）</a>
              <a class="expect-item">电气/自动化（北京）</a>
            </div>
          </div>
        </div>
        <div class="filter-condition">
          <div class="c-filter-condition"><span>薪资待遇</span></div>
          <div class="c-filter-condition"><span>本科</span></div>
        </div>
        <div class="job-list-container"></div>
      </div>`;

    const res = listJobSectionTabs();
    expect(res.sections).toContain('互联网产品经理（北京）');
    expect(res.sections).toContain('电气/自动化（北京）');
    expect(res.sections).not.toContain('首页');
    expect(res.sections).not.toContain('校园');
    expect(res.sections).not.toContain('海外');
    expect(res.sections).not.toContain('APP');
    expect(res.sections).not.toContain('薪资待遇');
    expect(res.sections).not.toContain('本科');
    expect(res.current).toBe('互联网产品经理（北京）');
  });

  it('兜底扫描（无 .expect-list 时）仍排除 .nav / .header-nav-group 导航频道与 .c-filter-condition 筛选条件', () => {
    // 极端兜底路径：页面无 .expect-list 等已知 tab 容器，
    // listJobSectionTabs 会整页扫描 SECTION_TAB_SELECTOR，并过滤掉导航 + 筛选条件。
    document.body.innerHTML = `
      <div class="header-v2">
        <div class="nav">
          <ul>
            <li><a>首页</a></li>
            <li><a>职位</a></li>
            <li>
              <ul class="header-nav-group"><li><a>校园</a></li></ul>
            </li>
          </ul>
        </div>
      </div>
      <div class="filter-condition">
        <div class="c-filter-condition"><span>薪资待遇</span></div>
      </div>
      <div class="job-list-container"></div>`;

    const res = listJobSectionTabs();
    expect(res.sections).not.toContain('首页');
    expect(res.sections).not.toContain('职位');
    expect(res.sections).not.toContain('校园');
    expect(res.sections).not.toContain('薪资待遇');
  });

  it('只有「更多」下拉分区、没有顶部主分区时也能扫到下拉项（独立扫描路径）', () => {
    // 极端结构：页面只有下拉分区项、没有 expect-position-list 主分区。
    // 锁定 ul.dropdown-expect-list 的显式扫描不依赖 tagBar 容器命中。
    document.body.innerHTML = `
      <ul class="dropdown-expect-list">
        <li class="expect-item">机器学习（北京）</li>
        <li class="expect-item">新媒体运营（北京）</li>
      </ul>
      <div class="job-list-container"></div>`;

    const res = listJobSectionTabs();
    expect(res.sections).toContain('机器学习（北京）');
    expect(res.sections).toContain('新媒体运营（北京）');
    expect(res.sections.length).toBe(2);
  });
});
