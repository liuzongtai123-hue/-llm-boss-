// @vitest-environment jsdom
// ============================================================================
// 校准器单测（v2）：以「已验证命中」的锚点为依据
//   A_LIST  = SEL_EXT.jobListContainer (.job-list-container)  —— 真实报告命中 2
//   A_NAME  = SEL_EXT.jobName          (.job-name)            —— 真实报告命中 16
// 在 jsdom 搭出真实 class 的伪 DOM，验证 calibrate() 能正确分类页面（list /
// chat / detail）并基于锚点/文本/结构实时反推出候选 class；同时验证反推不依赖
// 任何写在源文件里的选择器字面量（铁律·约束 3）。
//
// 关键约定：测试 DOM 里用真实锚点类（.job-list-container / .job-name）保证页面
// 分类正确；其余待校准项用「伪类名」（real-*）以便触发反推器而非直接命中。
// ============================================================================
import { describe, it, expect, beforeEach } from 'vitest';
import { calibrate, dumpStructure, dumpSectionNav } from './calibration';

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('calibrate · 列表页反推（锚点 .job-list-container + .job-name）', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div class="job-list-container">
        <div class="real-card">
          <a class="job-name">Java 工程师</a>
          <div class="real-area">北京·朝阳</div>
          <div class="real-salary">20-30K</div>
          <div class="real-company">某科技公司</div>
          <button class="real-startchat">立即沟通</button>
          <div class="real-active">刚刚活跃</div>
        </div>
        <div class="real-card">
          <a class="job-name">前端工程师</a>
          <div class="real-active">今日活跃</div>
        </div>
      </div>`;
  });

  it('页面被分类为 list（锚点 .job-list-container 命中）', () => {
    expect(calibrate().pageType).toBe('list');
  });

  it('jobCard 反推出卡片容器 class', () => {
    const c = calibrate().rows.find((r) => r.key === 'jobCard');
    expect(c?.candidate).toBe('.real-card');
  });

  it('jobArea / jobSalary / companyName / startChatBtn / bossActive 各自反推命中', () => {
    const rows = calibrate().rows;
    expect(rows.find((r) => r.key === 'jobArea')?.candidate).toBe('.real-area');
    expect(rows.find((r) => r.key === 'jobSalary')?.candidate).toBe('.real-salary');
    expect(rows.find((r) => r.key === 'companyName')?.candidate).toBe('.real-company');
    expect(rows.find((r) => r.key === 'startChatBtn')?.candidate).toBe('.real-startchat');
    expect(rows.find((r) => r.key === 'bossActive')?.candidate).toBe('.real-active');
  });

  it('jobListContainer 锚点本身已命中（无需反推）', () => {
    const c = calibrate().rows.find((r) => r.key === 'jobListContainer');
    expect(c?.status).toBe('ok');
    expect(c?.candidate).toContain('.job-list-container');
  });

  it('列表页不校准聊天/详情选择器（页面分类隔离）', () => {
    const rows = calibrate().rows;
    expect(rows.find((r) => r.key === 'chatMessageList')).toBeUndefined();
    expect(rows.find((r) => r.key === 'jdText')).toBeUndefined();
  });
});

describe('calibrate · 聊天页反推（锚点 button.btn-send）', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div class="real-chat-list">
        <div class="bubble-other"><div class="text">你好</div></div>
        <div class="bubble-self"><div class="text">在吗</div></div>
        <div class="bubble-self"><div class="text">我是来应聘的</div></div>
        <div class="bubble-other"><div class="text">收到</div></div>
        <div class="chat-footer"><button class="btn-send"></button></div>
      </div>`;
  });

  it('页面被分类为 chat（.btn-send 命中）', () => {
    expect(calibrate().pageType).toBe('chat');
  });

  it('chatMessageList 从 sendButton 上溯到消息列表容器', () => {
    const c = calibrate().rows.find((r) => r.key === 'chatMessageList');
    expect(c?.candidate).toBe('.real-chat-list');
  });

  it('chatMyMessage 靠 self 语义词反推（不依赖现有选择器命中）', () => {
    const c = calibrate().rows.find((r) => r.key === 'chatMyMessage');
    expect(c?.candidate).toBe('.bubble-self');
  });

  it('聊天页不校准列表选择器', () => {
    const rows = calibrate().rows;
    expect(rows.find((r) => r.key === 'jobCard')).toBeUndefined();
    expect(rows.find((r) => r.key === 'jobListContainer')).toBeUndefined();
  });
});

describe('calibrate · 动态 class 改写为通配选择器', () => {
  it('带 hash 后缀的 class 输出 [class*="前缀"] 且 stable=maybe', () => {
    document.body.innerHTML = `
      <div class="real-list-container_abc123">
        <div class="real-card_x9f2">
          <a class="job-name">测试</a>
        </div>
      </div>`;
    const card = calibrate().rows.find((r) => r.key === 'jobCard');
    expect(card?.candidate).toBe('[class*="real-card"]');
    expect(card?.stable).toBe('maybe');
  });
});

describe('dumpStructure · 输出真实卡片 HTML', () => {
  it('列表页列出首张卡片 outerHTML（截断）', () => {
    document.body.innerHTML = `
      <div class="job-list-container">
        <div class="real-card"><a class="job-name">测试岗位</a><span class="real-area">上海</span></div>
      </div>`;
    const s = dumpStructure();
    expect(s).toContain('首张卡片 outerHTML');
    expect(s).toContain('real-card');
    expect(s).toContain('job-name');
  });

  it('聊天页无条件深挖 .chat-container 内部结构（不再依赖 send 上溯）', () => {
    document.body.innerHTML = `
      <div class="chat-container page-container">
        <div class="chat-list">
          <div class="chat-item"><span class="name">HR 小王</span></div>
        </div>
        <div class="chat-dialog">
          <div class="message-list">
            <div class="message-item"><div class="message-text">你好</div></div>
          </div>
          <div class="chat-input-area">
            <textarea class="input-box">hello</textarea>
            <button class="send-btn">发送</button>
          </div>
        </div>
      </div>`;
    const s = dumpStructure();
    expect(s).toContain('未找到岗位卡片');
    expect(s).toContain('.chat-container 内部结构');
    expect(s).toContain('chat-dialog');
    expect(s).toContain('input-box');
    expect(s).toContain('send-btn');
  });
});

describe('dumpSectionNav · 分区导航结构导出', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div class="nav-bar">
        <button class="tab active">推荐职位</button>
        <button class="tab">期望职位</button>
      </div>
      <div class="job-list-container">
        <a class="job-name">资深后端开发工程师（5年以上经验优先）</a>
      </div>`;
  });

  it('列出列表上方的分区标签并标记选中态', () => {
    const s = dumpSectionNav();
    expect(s).toContain('推荐职位');
    expect(s).toContain('期望职位');
    // 选中态用 ●选中 标记，且出现在推荐职位那一行
    expect(s).toMatch(/推荐职位[^\n]*●选中/);
  });

  it('剔除筛选关键词（城市/学历/经验等）', () => {
    document.body.innerHTML = `
      <div class="filter-bar">
        <span>城市</span><span>学历要求</span><span>工作经验</span>
      </div>
      <div class="job-list-container"><a class="job-name">资深后端开发工程师（5年以上经验优先）</a></div>`;
    const s = dumpSectionNav();
    expect(s).not.toContain('城市');
    expect(s).not.toContain('学历要求');
    expect(s).not.toContain('工作经验');
  });

  it('兜底扫描能捕获含"期望/推荐"关键词的分区入口', () => {
    document.body.innerHTML = `
      <div class="some-other-region" style="top:9999px">
        <a class="entry">期望职位推荐</a>
      </div>
      <div class="job-list-container"><a class="job-name">资深后端开发工程师（5年以上经验优先）</a></div>`;
    const s = dumpSectionNav();
    expect(s).toContain('期望职位推荐');
  });
});
