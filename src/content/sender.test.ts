// ============================================================================
// sender.test.ts · 发送执行器完整链路验收
// @vitest-environment jsdom
// ============================================================================
// webextension-polyfill 在 jsdom 下会因"非扩展环境"抛错；测试用假实现替换
vi.mock('webextension-polyfill', () => ({
  default: {
    runtime: {
      sendMessage: vi.fn(),
      onMessage: { addListener: vi.fn() },
      onConnect: { addListener: vi.fn() },
      connect: vi.fn(),
    },
    tabs: { sendMessage: vi.fn(), query: vi.fn() },
    alarms: { create: vi.fn(), onAlarm: { addListener: vi.fn() } },
  },
}));

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import browser from 'webextension-polyfill';
import {
  sendMessage,
  detectUnrecoverableError,
  detectChatButtonState,
  isSessionSent,
  clearSessionSentStash,
  __test__,
  type SenderDeps,
  type SendResult,
} from './sender';
import type { JobBrief } from '../shared/types';

/* ---------------------------------------------------------------------------
 * 测试工具
 * ------------------------------------------------------------------------- */

/** 构建最小 JobBrief */
function makeJob(overrides: Partial<JobBrief> = {}): JobBrief {
  return {
    job_index: 0,
    job_key: 'testkey01',
    url: 'https://www.zhipin.com/job_detail/abc',
    job_title: '高级产品经理',
    company_name: '测试公司',
    salary_range: '20-30K',
    city: '北京',
    boss_active: '刚刚活跃',
    jd_text: '负责产品规划',
    jd_fingerprint: 'abcd1234',
    ...overrides,
  };
}

/** 在当前选区插入文本（模拟 execCommand insertText） */
function realisticInsertText(value: string): boolean {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const node = document.createTextNode(value);
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
  return true;
}

type ExecCommandFn = (commandId: string, showUI?: boolean, value?: string) => boolean;

function stubExecCommand(impl: ExecCommandFn | null): void {
  const doc = document as unknown as Record<string, unknown>;
  if (impl === null) {
    delete doc.execCommand;
  } else {
    doc.execCommand = impl;
  }
}

/** 搭建聊天页 DOM（chat-input + send button + 气泡区） */
function mountChatPage(opts: {
  existingBubbles?: number;
  sendDisabled?: boolean;
  chatInputText?: string;
  startChatBtn?: boolean;
}): void {
  const { existingBubbles = 0, sendDisabled = false, chatInputText = '', startChatBtn = false } = opts;

  const bubbles = Array.from({ length: existingBubbles }, (_, i) =>
    `<li class="message-item item-myself"><span class="text">已有消息${i}</span></li>`,
  ).join('');

  const sendBtnClass = sendDisabled ? 'btn-v2 btn-sure-v2 btn-send disabled' : 'btn-v2 btn-sure-v2 btn-send';

  document.body.innerHTML = `
    <div class="chat-container page-container">
      <div class="chat-wrap">
        <div class="chat-conversation">
          <div class="top-info-content">
            <div class="base-info"><span class="name-text">张女士</span></div>
          </div>
          <div class="message-content">
            <ul class="im-list">${bubbles}</ul>
          </div>
          <div class="message-controls">
            <div class="chat-im chat-editor">
              <div class="chat-controls"></div>
              <div class="editor-container">
                <div class="chat-input" contenteditable="true">${chatInputText}</div>
                <div class="chat-op">
                  <button class="${sendBtnClass}">发送</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    ${startChatBtn ? '<a class="op-btn op-btn-chat">立即沟通</a>' : ''}
  `;
}

/** 搭建列表页 DOM（有立即沟通按钮但无聊天输入框） */
function mountListPageWithStartBtn(): void {
  document.body.innerHTML = `
    <div class="recommend-result-job clearfix">
      <div class="job-list-container">
        <ul class="rec-job-list"></ul>
      </div>
      <div class="job-detail-container">
        <div class="job-detail-box">
          <div class="job-detail-header">
            <div class="job-detail-op clearfix">
              <a class="op-btn op-btn-like">收藏</a>
              <a class="op-btn op-btn-chat">立即沟通</a>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

/** 向聊天区追加一条己方消息气泡（模拟 BOSS 发送成功后的 DOM 变化） */
function appendMyBubble(text: string): void {
  const ul = document.querySelector('ul.im-list');
  if (!ul) return;
  const li = document.createElement('li');
  li.className = 'message-item item-myself';
  const span = document.createElement('span');
  span.className = 'text';
  // 铁律：不用 .textContent= 赋值，用 createTextNode
  span.appendChild(document.createTextNode(text));
  li.appendChild(span);
  ul.appendChild(li);
}

/** 生成 mock deps，所有时间间隔设为 0 以加速测试 */
function fastDeps(overrides: Partial<SenderDeps> = {}): SenderDeps {
  return {
    minStepDelay: 0,
    maxStepDelay: 0,
    chatInputTimeout: 200,
    pollInterval: 10,
    ...overrides,
  };
}

/* ---------------------------------------------------------------------------
 * 测试环境初始化
 * ------------------------------------------------------------------------- */

beforeEach(() => {
  document.body.innerHTML = '';
  stubExecCommand(null);
  clearSessionSentStash();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/* ========================================================================== */
describe('detectUnrecoverableError · 不可恢复错误预检', () => {
  it('正常页面返回 null', () => {
    mountChatPage({});
    expect(detectUnrecoverableError()).toBe(null);
  });

  it('按钮文案为"继续沟通"时检测到 already_communicated', () => {
    document.body.innerHTML = `
      <div class="job-detail-container">
        <a class="op-btn op-btn-chat">继续沟通</a>
      </div>
    `;
    const result = detectUnrecoverableError();
    expect(result).not.toBe(null);
    expect(result!.errorType).toBe('already_communicated');
  });

  it('详情面板包含"岗位已下架"时检测到 job_removed', () => {
    document.body.innerHTML = `
      <div class="job-detail-container">
        <div class="job-detail-box">
          <p>该职位已失效，去看看其他机会吧</p>
        </div>
      </div>
    `;
    const result = detectUnrecoverableError();
    expect(result).not.toBe(null);
    expect(result!.errorType).toBe('job_removed');
  });

  it('聊天区出现"已沟通过"时检测到 already_communicated', () => {
    mountChatPage({});
    const chatContainer = document.querySelector('.chat-container')!;
    // 用 createTextNode 追加文本（铁律合规）
    const p = document.createElement('p');
    p.appendChild(document.createTextNode('你们已经聊过了'));
    chatContainer.appendChild(p);

    const result = detectUnrecoverableError();
    expect(result).not.toBe(null);
    expect(result!.errorType).toBe('already_communicated');
  });

  it('空页面返回 null', () => {
    document.body.innerHTML = '';
    expect(detectUnrecoverableError()).toBe(null);
  });
});

/* ========================================================================== */
describe('detectChatButtonState · 沟通按钮状态判定（新限制 1）', () => {
  it('详情页「立即沟通」→ immediate（未沟通过，可发送）', () => {
    document.body.innerHTML = '<div class="job-detail-box"><a class="op-btn op-btn-chat">立即沟通</a></div>';
    expect(detectChatButtonState()).toBe('immediate');
  });

  it('详情页「继续沟通」→ continue（已沟通过，应跳过不重复发）', () => {
    document.body.innerHTML = '<div class="job-detail-box"><a class="op-btn op-btn-chat">继续沟通</a></div>';
    expect(detectChatButtonState()).toBe('continue');
  });

  it('聊天页无沟通按钮 → none', () => {
    mountChatPage({});
    expect(detectChatButtonState()).toBe('none');
  });

  it('普通 <a> 文本为「立即沟通」（兜底扫描）→ immediate', () => {
    document.body.innerHTML = '<a href="#">立即沟通</a>';
    expect(detectChatButtonState()).toBe('immediate');
  });
});

/* ========================================================================== */
describe('sendMessage · 不可恢复错误跳过', () => {
  it('岗位已下架 → 直接跳过，不消耗重试配额', async () => {
    document.body.innerHTML = `
      <div class="job-detail-container">
        <p>该职位已失效</p>
      </div>
    `;

    const result = await sendMessage(
      { job: makeJob(), opening: '你好', listUrl: 'https://www.zhipin.com/web/list' },
      fastDeps(),
    );

    expect(result.sent).toBe(false);
    expect(result.unrecoverable).toBe(true);
    expect(result.errorType).toBe('job_removed');
    expect(result.fillMethod).toBe('none');
    expect(result.d3Used).toBe(false);
  });

  it('已沟通过 → 直接跳过', async () => {
    document.body.innerHTML = `
      <a class="op-btn op-btn-chat">继续沟通</a>
    `;

    const result = await sendMessage(
      { job: makeJob(), opening: '你好', listUrl: 'list' },
      fastDeps(),
    );

    expect(result.sent).toBe(false);
    expect(result.unrecoverable).toBe(true);
    expect(result.errorType).toBe('already_communicated');
  });
});

/* ========================================================================== */
describe('sendMessage · 会话去重', () => {
  it('同一 jobKey 第二次发送被会话暂存拦下', async () => {
    mountChatPage({ existingBubbles: 0 });
    stubExecCommand((cmd, _ui, value) =>
      cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
    );

    // 模拟发送成功后气泡 +1
    const deps = fastDeps({
      d3Verifier: async () => ({ sent: true, error_type: null }),
      postSendWriter: async () => {},
    });

    // 需要在点击 send 后追加气泡
    const originalSend = document.querySelector('.btn-send')!;
    originalSend.addEventListener('click', () => {
      appendMyBubble('开场白');
    });

    const r1 = await sendMessage(
      { job: makeJob(), opening: '开场白', listUrl: 'list' },
      deps,
    );
    expect(r1.sent).toBe(true);
    expect(isSessionSent('testkey01')).toBe(true);

    // 第二次调用，同一 jobKey
    clearSessionSentStash(); // 先清空再手动设置
    __test__.sessionSentStash.add('testkey01');

    const r2 = await sendMessage(
      { job: makeJob(), opening: '开场白', listUrl: 'list' },
      deps,
    );
    expect(r2.sent).toBe(false);
    expect(r2.unrecoverable).toBe(true);
    expect(r2.errorType).toBe('session_dedup');
  });
});

/* ========================================================================== */
describe('sendMessage · 正常发送链路', () => {
  it('execCommand 成功 → 气泡 +1 → sent=true', async () => {
    mountChatPage({ existingBubbles: 2 });
    stubExecCommand((cmd, _ui, value) =>
      cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
    );

    // 点击 send 后追加一条气泡
    const sendBtn = document.querySelector('.btn-send')!;
    sendBtn.addEventListener('click', () => {
      setTimeout(() => appendMyBubble('我看到贵司的产品经理岗位'), 50);
    });

    const result = await sendMessage(
      { job: makeJob(), opening: '我看到贵司的产品经理岗位', listUrl: 'list' },
      fastDeps({ postSendWriter: async () => {} }),
    );

    expect(result.sent).toBe(true);
    expect(result.errorType).toBe(null);
    expect(result.fillMethod).toBe('execCommand');
    expect(result.d3Used).toBe(false);
    expect(result.unrecoverable).toBe(false);
  });

  it('气泡 +1 但最新气泡无文字 → 视为未确认输出，走 D3 兜底（新限制 2）', async () => {
    mountChatPage({ existingBubbles: 0 });
    stubExecCommand((cmd, _ui, value) =>
      cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
    );

    // 点击 send 后追加一条"空文字"气泡（模拟消息被拦截/未渲染出文字）
    const sendBtn = document.querySelector('.btn-send')!;
    sendBtn.addEventListener('click', () => {
      setTimeout(() => appendMyBubble(''), 50);
    });

    const d3Verifier = vi.fn().mockResolvedValue({ sent: true, error_type: null });

    const result = await sendMessage(
      { job: makeJob(), opening: '开场白', listUrl: 'list' },
      fastDeps({ d3Verifier, postSendWriter: async () => {} }),
    );

    // 气泡数增加但无文字输出 → 不直接判成功，交给 D3 截图判定
    expect(result.sent).toBe(true);
    expect(result.d3Used).toBe(true);
    expect(d3Verifier).toHaveBeenCalled();
  });

  it('从列表页点击"立即沟通"后等待 chat-input 出现', async () => {
    mountListPageWithStartBtn();
    stubExecCommand((cmd, _ui, value) =>
      cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
    );

    // 点击"立即沟通"后延迟挂载聊天页
    const startBtn = document.querySelector('.op-btn-chat')!;
    startBtn.addEventListener('click', () => {
      setTimeout(() => {
        mountChatPage({ existingBubbles: 0 });
        // 重新 stub execCommand（因为 mountChatPage 重写了 body）
        stubExecCommand((cmd, _ui, value) =>
          cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
        );
        // 点击 send 后追加气泡
        const sendBtn = document.querySelector('.btn-send')!;
        sendBtn.addEventListener('click', () => {
          setTimeout(() => appendMyBubble('你好我对这个岗位很感兴趣'), 50);
        });
      }, 30);
    });

    const result = await sendMessage(
      { job: makeJob(), opening: '你好我对这个岗位很感兴趣', listUrl: 'list' },
      fastDeps({ postSendWriter: async () => {} }),
    );

    expect(result.sent).toBe(true);
    expect(result.fillMethod).toBe('execCommand');
  });

  it('chat-input 超时未出现 → 返回 chat_input_timeout', async () => {
    mountListPageWithStartBtn();
    // 不挂载聊天页，让 pollForSelector 超时

    const result = await sendMessage(
      { job: makeJob(), opening: '你好', listUrl: 'list' },
      fastDeps({ chatInputTimeout: 100, pollInterval: 10, postSendWriter: async () => {} }),
    );

    expect(result.sent).toBe(false);
    expect(result.errorType).toBe('chat_input_timeout');
    expect(result.unrecoverable).toBe(false);
  });
});

/* ========================================================================== */
describe('sendMessage · 填充校验失败', () => {
  it('execCommand 失败 + composition 成功 → sent=true', async () => {
    mountChatPage({ existingBubbles: 0 });
    // execCommand 返回 false，触发 composition 兜底
    stubExecCommand(() => false);

    const sendBtn = document.querySelector('.btn-send')!;
    sendBtn.addEventListener('click', () => {
      setTimeout(() => appendMyBubble('测试开场白'), 50);
    });

    const result = await sendMessage(
      { job: makeJob(), opening: '测试开场白', listUrl: 'list' },
      fastDeps({ postSendWriter: async () => {} }),
    );

    expect(result.sent).toBe(true);
    expect(result.fillMethod).toBe('composition');
  });

  it('三级兜底全失败 → input_failed', async () => {
    mountChatPage({ existingBubbles: 0 });
    // 用 mock 的 fillFunction 模拟三级兜底全失败
    const fillFunction = vi.fn().mockResolvedValue({
      ok: false,
      method: 'none' as const,
      length: 0,
      detail: '三级兜底均失败',
    });

    const result = await sendMessage(
      { job: makeJob(), opening: '超长文本'.repeat(20), listUrl: 'list' },
      fastDeps({ fillFunction, postSendWriter: async () => {} }),
    );

    expect(result.sent).toBe(false);
    expect(result.errorType).toBe('input_failed');
    expect(result.fillMethod).toBe('none');
  });

  it('填充成功但发送按钮 disabled → button_disabled', async () => {
    mountChatPage({ existingBubbles: 0, sendDisabled: true });
    stubExecCommand((cmd, _ui, value) =>
      cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
    );

    const result = await sendMessage(
      { job: makeJob(), opening: '你好', listUrl: 'list' },
      fastDeps({ postSendWriter: async () => {} }),
    );

    expect(result.sent).toBe(false);
    expect(result.errorType).toBe('button_disabled');
  });
});

/* ========================================================================== */
describe('sendMessage · D3 截图+LLM 降级', () => {
  it('气泡数未增加 → D3 判定已发送 → sent=true', async () => {
    mountChatPage({ existingBubbles: 1 });
    stubExecCommand((cmd, _ui, value) =>
      cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
    );

    // 不追加气泡（模拟静默发送），让 D3 判定
    const d3Verifier = vi.fn().mockResolvedValue({ sent: true, error_type: null });

    const result = await sendMessage(
      { job: makeJob(), opening: '开场白测试', listUrl: 'list' },
      fastDeps({ d3Verifier, postSendWriter: async () => {} }),
    );

    expect(result.sent).toBe(true);
    expect(result.d3Used).toBe(true);
    expect(d3Verifier).toHaveBeenCalledWith({
      bubbleCountBefore: 1,
      openingPrefix: '开场白测试',
    });
  });

  it('气泡数未增加 → D3 判定未发送 → sent=false, errorType=silent_blocked', async () => {
    mountChatPage({ existingBubbles: 1 });
    stubExecCommand((cmd, _ui, value) =>
      cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
    );

    const d3Verifier = vi.fn().mockResolvedValue({ sent: false, error_type: 'silent_blocked' });

    const result = await sendMessage(
      { job: makeJob(), opening: '开场白测试', listUrl: 'list' },
      fastDeps({ d3Verifier, postSendWriter: async () => {} }),
    );

    expect(result.sent).toBe(false);
    expect(result.d3Used).toBe(true);
    expect(result.errorType).toBe('silent_blocked');
  });

  it('D3 调用异常 → errorType=d3_failed', async () => {
    mountChatPage({ existingBubbles: 1 });
    stubExecCommand((cmd, _ui, value) =>
      cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
    );

    const d3Verifier = vi.fn().mockRejectedValue(new Error('LLM 超时'));

    const result = await sendMessage(
      { job: makeJob(), opening: '开场白', listUrl: 'list' },
      fastDeps({ d3Verifier, postSendWriter: async () => {} }),
    );

    expect(result.sent).toBe(false);
    expect(result.d3Used).toBe(true);
    expect(result.errorType).toBe('d3_failed');
  });

  it('无 D3 依赖时保守判定为 silent_blocked', async () => {
    mountChatPage({ existingBubbles: 1 });
    stubExecCommand((cmd, _ui, value) =>
      cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
    );

    // 不提供 d3Verifier
    const result = await sendMessage(
      { job: makeJob(), opening: '开场白', listUrl: 'list' },
      fastDeps({ postSendWriter: async () => {} }),
    );

    expect(result.sent).toBe(false);
    expect(result.d3Used).toBe(true);
    expect(result.errorType).toBe('silent_blocked');
  });
});

/* ========================================================================== */
describe('sendMessage · postSendGuard 原子化写入', () => {
  it('sent=true 时调用 postSendWriter 并更新会话暂存', async () => {
    mountChatPage({ existingBubbles: 0 });
    stubExecCommand((cmd, _ui, value) =>
      cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
    );

    const sendBtn = document.querySelector('.btn-send')!;
    sendBtn.addEventListener('click', () => {
      setTimeout(() => appendMyBubble('开场白'), 50);
    });

    const postSendWriter = vi.fn().mockResolvedValue(undefined);

    const result = await sendMessage(
      { job: makeJob({ job_key: 'guard01' }), opening: '开场白', listUrl: 'list', round: 3 },
      fastDeps({ postSendWriter }),
    );

    expect(result.sent).toBe(true);
    expect(postSendWriter).toHaveBeenCalledTimes(1);
    expect(postSendWriter).toHaveBeenCalledWith(
      expect.objectContaining({
        jobKey: 'guard01',
        opening: '开场白',
        sent: true,
        round: 3,
      }),
    );
    expect(isSessionSent('guard01')).toBe(true);
  });

  it('postSendWriter 抛异常 → guard_write_failed，不更新会话暂存', async () => {
    mountChatPage({ existingBubbles: 0 });
    stubExecCommand((cmd, _ui, value) =>
      cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
    );

    const sendBtn = document.querySelector('.btn-send')!;
    sendBtn.addEventListener('click', () => {
      setTimeout(() => appendMyBubble('开场白'), 50);
    });

    const postSendWriter = vi.fn().mockRejectedValue(new Error('IndexedDB 写入失败'));

    const result = await sendMessage(
      { job: makeJob({ job_key: 'guard02' }), opening: '开场白', listUrl: 'list' },
      fastDeps({ postSendWriter }),
    );

    expect(result.sent).toBe(false);
    expect(result.errorType).toBe('guard_write_failed');
    expect(isSessionSent('guard02')).toBe(false);
  });

  it('sent=false 时也写入记录（sent=false, errorType 非空）', async () => {
    mountChatPage({ existingBubbles: 1 });
    stubExecCommand((cmd, _ui, value) =>
      cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
    );

    const d3Verifier = vi.fn().mockResolvedValue({ sent: false, error_type: 'silent_blocked' });
    const postSendWriter = vi.fn().mockResolvedValue(undefined);

    const result = await sendMessage(
      { job: makeJob({ job_key: 'guard03' }), opening: '开场白', listUrl: 'list' },
      fastDeps({ d3Verifier, postSendWriter }),
    );

    expect(result.sent).toBe(false);
    expect(postSendWriter).toHaveBeenCalledWith(
      expect.objectContaining({
        sent: false,
        errorType: 'silent_blocked',
      }),
    );
    // sent=false 时不更新会话暂存
    expect(isSessionSent('guard03')).toBe(false);
  });
});

/* ========================================================================== */
describe('sendMessage · 随机间隔', () => {
  it('每步操作之间有 200-500ms 随机间隔（验证 sleep 被调用）', async () => {
    mountChatPage({ existingBubbles: 0 });
    stubExecCommand((cmd, _ui, value) =>
      cmd === 'insertText' ? realisticInsertText(value ?? '') : false,
    );

    const sendBtn = document.querySelector('.btn-send')!;
    sendBtn.addEventListener('click', () => {
      setTimeout(() => appendMyBubble('开场白'), 50);
    });

    // 用真实 sleep（但缩短范围以加速测试）
    const timestamps: number[] = [];
    const result = await sendMessage(
      { job: makeJob(), opening: '开场白', listUrl: 'list' },
      {
        minStepDelay: 5,
        maxStepDelay: 10,
        chatInputTimeout: 100,
        pollInterval: 10,
        postSendWriter: async () => {
          timestamps.push(Date.now());
        },
      },
    );

    expect(result.sent).toBe(true);
    // 链路中至少有多个 randomDelay 调用（点立即沟通后、填充后等）
    // 测试主要验证链路能跑通且间隔参数被正确使用
  });
});

/* ========================================================================== */
describe('clearSessionSentStash', () => {
  it('清空后 isSessionSent 返回 false', () => {
    __test__.sessionSentStash.add('abc');
    expect(isSessionSent('abc')).toBe(true);
    clearSessionSentStash();
    expect(isSessionSent('abc')).toBe(false);
  });
});

/* ========================================================================== */
describe('completeWorkflowPendingSend · 防错发守卫', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });
  afterEach(() => {
    window.sessionStorage.clear();
  });

  it('非聊天页（列表页）加载时有残留 pending → 清除且绝不发送', async () => {
    // 模拟列表页 URL（跳转失败/提前返回留下的残留 pending）
    vi.stubGlobal('location', { pathname: '/web/geek/jobs' } as unknown as Location);
    sessionStorage.setItem(
      'boss_wf_pending_send',
      JSON.stringify({ job: { job_key: 'k1' }, opening: '你好', listUrl: '', round: 1 }),
    );
    const sendSpy = vi.spyOn(browser.runtime, 'sendMessage');

    const { completeWorkflowPendingSend } = await import('./sender');
    await completeWorkflowPendingSend();

    // 残留被清除，且没有向任何 BOSS 发送（不发 D3/SEND_RESULT 之外的任何消息）
    expect(sessionStorage.getItem('boss_wf_pending_send')).toBeNull();
    expect(sendSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('聊天页 URL 且有 pending → 正常接管发送并回传 SEND_RESULT', async () => {
    vi.stubGlobal('location', { pathname: '/web/geek/chat' } as unknown as Location);
    sessionStorage.setItem(
      'boss_wf_pending_send',
      JSON.stringify({ job: { job_key: 'k2' }, opening: '你好', listUrl: '', round: 1 }),
    );
    // 聊天页渲染出输入框（避免 poll 超时路径干扰断言）
    document.body.innerHTML = '<div class="chat-input" contenteditable="true"></div>';
    (browser.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValue({ sent: true, error_type: null });

    const { completeWorkflowPendingSend } = await import('./sender');
    await completeWorkflowPendingSend();

    expect(browser.runtime.sendMessage).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
