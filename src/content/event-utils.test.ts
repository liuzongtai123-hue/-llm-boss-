// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  CLICK_EVENT_SEQUENCE,
  MAX_KEYBOARD_CHARS,
  clickWithPointerEvents,
  fillChatInput,
  fillWithComposition,
  fillWithKeyboard,
  fillChatInputWithFallback,
  isSendButtonEnabled,
  readEditableText,
} from './event-utils';

/** 在当前选区插入文本，用来模拟浏览器 execCommand('insertText') 的真实行为 */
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

function makeEditable(): HTMLElement {
  const el = document.createElement('div');
  el.setAttribute('contenteditable', 'true');
  el.className = 'chat-input';
  document.body.appendChild(el);
  return el;
}

beforeEach(() => {
  document.body.innerHTML = '';
  stubExecCommand(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/* ========================================================================== */
describe('clickWithPointerEvents（铁律 B2）', () => {
  it('派发完整 5 步序列且顺序正确', () => {
    const el = document.createElement('button');
    document.body.appendChild(el);

    const observed: string[] = [];
    for (const t of CLICK_EVENT_SEQUENCE) el.addEventListener(t, (e) => observed.push(e.type));

    const ok = clickWithPointerEvents(el);

    expect(ok).toBe(true);
    expect(observed).toEqual(['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
  });

  it('事件冒泡到父级（composed/bubbles 正确）', () => {
    const parent = document.createElement('div');
    const el = document.createElement('button');
    parent.appendChild(el);
    document.body.appendChild(parent);

    const seen: string[] = [];
    for (const t of CLICK_EVENT_SEQUENCE) parent.addEventListener(t, (e) => seen.push(e.type));

    clickWithPointerEvents(el);
    expect(seen).toEqual([...CLICK_EVENT_SEQUENCE]);
  });

  it('元素为空时返回 false，不抛异常', () => {
    expect(clickWithPointerEvents(null)).toBe(false);
    expect(clickWithPointerEvents(undefined)).toBe(false);
  });
});

/* ========================================================================== */
describe('fillChatInput（铁律 B1：只用 execCommand insertText）', () => {
  it('调用 execCommand("insertText") 并派发 InputEvent', () => {
    const el = makeEditable();
    const calls: Array<[string, boolean | undefined, string | undefined]> = [];
    stubExecCommand((cmd, ui, value) => {
      calls.push([cmd, ui, value]);
      return cmd === 'insertText' ? realisticInsertText(value ?? '') : false;
    });

    const inputEvents: InputEvent[] = [];
    el.addEventListener('input', (e) => inputEvents.push(e as InputEvent));

    const ok = fillChatInput(el, '你好，我看到贵司的前端岗位');

    expect(ok).toBe(true);
    expect(calls).toEqual([['insertText', false, '你好，我看到贵司的前端岗位']]);
    expect(readEditableText(el)).toContain('前端岗位');
    expect(inputEvents).toHaveLength(1);
    expect(inputEvents[0].inputType).toBe('insertText');
    expect(inputEvents[0].data).toBe('你好，我看到贵司的前端岗位');
    expect(inputEvents[0].bubbles).toBe(true);
  });

  it('替换而非追加：二次填充不会叠字', () => {
    const el = makeEditable();
    stubExecCommand((cmd, _ui, value) => (cmd === 'insertText' ? realisticInsertText(value ?? '') : false));

    fillChatInput(el, 'AAAA');
    fillChatInput(el, 'BBBB');

    expect(readEditableText(el)).toBe('BBBB');
  });

  it('execCommand 返回 false 时报告失败，且不静默写入文本', () => {
    const el = makeEditable();
    stubExecCommand(() => false);

    const ok = fillChatInput(el, '不该出现的文字');

    expect(ok).toBe(false);
    expect(readEditableText(el)).toBe(''); // 没有任何 textContent/innerText 兜底写入
  });

  it('环境不支持 execCommand 时返回 false 而不是假装成功', () => {
    const el = makeEditable();
    stubExecCommand(null);
    expect(fillChatInput(el, 'x')).toBe(false);
  });
});

/* ========================================================================== */
describe('fillWithComposition（二级兜底：输入法模拟）', () => {
  it('按 compositionstart → compositionupdate → input → compositionend 顺序派发', () => {
    const el = makeEditable();
    const seq: string[] = [];
    for (const t of ['compositionstart', 'compositionupdate', 'input', 'compositionend']) {
      el.addEventListener(t, (e) => seq.push(e.type));
    }

    const ok = fillWithComposition(el, '组合输入测试');

    expect(ok).toBe(true);
    expect(seq.slice(0, 4)).toEqual(['compositionstart', 'compositionupdate', 'input', 'compositionend']);
    expect(readEditableText(el)).toContain('组合输入测试');
  });

  it('compositionend 携带完整文本', () => {
    const el = makeEditable();
    let endData: string | null = null;
    el.addEventListener('compositionend', (e) => {
      endData = (e as CompositionEvent).data;
    });
    fillWithComposition(el, '带数据');
    expect(endData).toBe('带数据');
  });
});

/* ========================================================================== */
describe('fillWithKeyboard（三级兜底：限 30 字）', () => {
  it('超过 30 字直接放弃，不派发任何按键', async () => {
    const el = makeEditable();
    const keys: string[] = [];
    el.addEventListener('keydown', (e) => keys.push((e as KeyboardEvent).key));

    const long = 'x'.repeat(MAX_KEYBOARD_CHARS + 1);
    const ok = await fillWithKeyboard(el, long);

    expect(ok).toBe(false);
    expect(keys).toHaveLength(0);
    expect(readEditableText(el)).toBe('');
  });

  it('30 字以内逐字符派发 keydown/keypress/keyup 并落字', async () => {
    const el = makeEditable();
    const counts: Record<string, number> = { keydown: 0, keypress: 0, keyup: 0, input: 0 };
    for (const t of Object.keys(counts)) el.addEventListener(t, (e) => (counts[e.type] += 1));

    const ok = await fillWithKeyboard(el, '前端');

    expect(ok).toBe(true);
    expect(counts.keydown).toBe(2);
    expect(counts.keypress).toBe(2);
    expect(counts.keyup).toBe(2);
    expect(counts.input).toBe(2);
    expect(readEditableText(el)).toBe('前端');
  });
});

/* ========================================================================== */
describe('fillChatInputWithFallback（三级兜底编排）', () => {
  it('一级成功时不走后续兜底', async () => {
    const el = makeEditable();
    stubExecCommand((cmd, _ui, value) => (cmd === 'insertText' ? realisticInsertText(value ?? '') : false));

    const res = await fillChatInputWithFallback(el, '一级路径');
    expect(res).toMatchObject({ ok: true, method: 'execCommand' });
  });

  it('一级失败时降级到 composition', async () => {
    const el = makeEditable();
    stubExecCommand(() => false);

    const res = await fillChatInputWithFallback(el, '二级路径');
    expect(res.ok).toBe(true);
    expect(res.method).toBe('composition');
    expect(readEditableText(el)).toContain('二级路径');
  });

  it('输入框不存在时返回 none 且不抛异常', async () => {
    const res = await fillChatInputWithFallback(null, 'x');
    expect(res).toMatchObject({ ok: false, method: 'none' });
  });
});

/* ========================================================================== */
describe('isSendButtonEnabled（铁律 B4：只读事实）', () => {
  it('带 disabled class 判为不可用', () => {
    const btn = document.createElement('button');
    btn.className = 'btn-send disabled';
    expect(isSendButtonEnabled(btn)).toBe(false);
  });

  it('带 disabled 属性判为不可用', () => {
    const btn = document.createElement('button');
    btn.disabled = true;
    expect(isSendButtonEnabled(btn)).toBe(false);
  });

  it('正常按钮判为可用', () => {
    const btn = document.createElement('button');
    btn.className = 'btn-send';
    expect(isSendButtonEnabled(btn)).toBe(true);
  });

  it('按钮不存在判为不可用', () => {
    expect(isSendButtonEnabled(null)).toBe(false);
  });
});
