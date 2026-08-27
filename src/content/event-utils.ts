// ============================================================================
// 事件派发（反爬铁律 B1 / B2 落地处）
//
// 铁律 B1：输入框填充 ONLY document.execCommand('insertText')。
//          本文件**不存在**对 value / textContent / innerText 的赋值。
//          兜底路径用 Range.insertNode 插文本节点 + 完整合成事件，
//          仍然不走那三种「静默写入」，因为它们不会触发 React 受控更新。
// 铁律 B2：点击必须派发 pointerdown → mousedown → pointerup → mouseup → click。
//
// 本模块只负责「怎么把事件发得像人」，不判断该不该发。
// ============================================================================
import { SEL } from './selectors';
import { queryOne } from './dom-utils';
import { sleep } from '../shared/utils';

/** 键盘降级一次最多输入的字符数（超出直接放弃，交由上层处理） */
export const MAX_KEYBOARD_CHARS = 30;

/** 点击事件序列（顺序即铁律，勿调整） */
export const CLICK_EVENT_SEQUENCE = [
  'pointerdown',
  'mousedown',
  'pointerup',
  'mouseup',
  'click',
] as const;

export type FillMethod = 'execCommand' | 'composition' | 'keyboard' | 'none';

export interface FillResult {
  ok: boolean;
  method: FillMethod;
  /** 实际落到 DOM 里的字符数（读取，不写入） */
  length: number;
  /** 失败时的客观原因描述，供日志与 D3 取证 */
  detail?: string;
}

/* ---------------------------------------------------------------------------
 * 事件构造（PointerEvent 在部分环境缺失，降级为 MouseEvent 但保留事件名）
 * ------------------------------------------------------------------------- */

interface PointerInit extends MouseEventInit {
  pointerId?: number;
  pointerType?: string;
  isPrimary?: boolean;
}

function makePointerEvent(type: string, init: PointerInit): Event {
  const G = globalThis as unknown as { PointerEvent?: typeof PointerEvent };
  if (typeof G.PointerEvent === 'function') {
    return new G.PointerEvent(type, init as PointerEventInit);
  }
  return new MouseEvent(type, init);
}

/** 取元素中心点坐标，让事件带上合理的 clientX/Y（没有布局信息时回退到 0） */
function centerOf(el: Element): { clientX: number; clientY: number } {
  if (typeof el.getBoundingClientRect !== 'function') return { clientX: 0, clientY: 0 };
  const r = el.getBoundingClientRect();
  if (!r || (!r.width && !r.height)) return { clientX: 0, clientY: 0 };
  return { clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2) };
}

/* ---------------------------------------------------------------------------
 * B2：完整 Pointer 点击序列
 * ------------------------------------------------------------------------- */

/**
 * 派发完整的 5 步点击序列。
 * BOSS 的 React 组件监听 pointer 事件，只发 click 是点不动的。
 */
export function clickWithPointerEvents(el: Element | null | undefined): boolean {
  if (!el) return false;

  const { clientX, clientY } = centerOf(el);
  // 不传 view：React 不需要它，而部分环境对 view 的类型校验过严会直接抛错
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX,
    clientY,
    button: 0,
    detail: 1,
  } as const;

  const pointerBase: PointerInit = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };

  // 顺序即铁律：pointerdown → mousedown → pointerup → mouseup → click
  el.dispatchEvent(makePointerEvent('pointerdown', { ...pointerBase, buttons: 1 }));
  el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
  el.dispatchEvent(makePointerEvent('pointerup', { ...pointerBase, buttons: 0 }));
  el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
  el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }));

  return true;
}

/* ---------------------------------------------------------------------------
 * hover 展开序列（求职类型/学历要求等"悬停展开"菜单专用）
 * ------------------------------------------------------------------------- */

/**
 * 派发完整的悬停事件序列：pointerover → pointerenter → mouseover → mouseenter → mousemove。
 * BOSS 的「求职类型」「学历要求」筛选器是鼠标悬停(hover)才展开的下拉菜单，
 * 只派发 click 不会展开菜单、选项永远不会出现在快照里。
 * React 的 onMouseEnter/onMouseOver 由原生 mouseover/mouseenter 驱动，必须完整派发。
 * 注意：mouseenter 语义上不冒泡，故 bubbles: false；mousemove 用于触发依赖位置变化的组件。
 */
export function hoverWithPointerEvents(el: Element | null | undefined): boolean {
  if (!el) return false;

  const { clientX, clientY } = centerOf(el);
  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX,
    clientY,
    button: 0,
    detail: 0,
  } as const;

  const pointerBase: PointerInit = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0 };

  el.dispatchEvent(makePointerEvent('pointerover', { ...pointerBase, buttons: 0 }));
  el.dispatchEvent(makePointerEvent('pointerenter', { ...pointerBase, bubbles: false, buttons: 0 }));
  el.dispatchEvent(new MouseEvent('mouseover', { ...base, buttons: 0 }));
  el.dispatchEvent(new MouseEvent('mouseenter', { ...base, bubbles: false, buttons: 0 }));
  el.dispatchEvent(new MouseEvent('mousemove', { ...base, buttons: 0 }));

  return true;
}

/* ---------------------------------------------------------------------------
 * 选区 / 文本读取（读取不受铁律限制，写入才受）
 * ------------------------------------------------------------------------- */

/** 聚焦并全选元素内已有内容，使后续插入等价于「替换」 */
function focusAndSelectAll(el: HTMLElement): void {
  try {
    el.focus();
  } catch {
    /* 某些自定义元素 focus 会抛，忽略 */
  }
  const doc = el.ownerDocument ?? document;
  const win = doc.defaultView;
  const selection = win?.getSelection?.();
  if (!selection || typeof doc.createRange !== 'function') return;
  try {
    const range = doc.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  } catch {
    /* 空节点等边界情况忽略 */
  }
}

/** 读取可编辑元素当前文本（只读） */
export function readEditableText(el: HTMLElement | null | undefined): string {
  if (!el) return '';
  const raw = typeof el.innerText === 'string' ? el.innerText : (el.textContent ?? '');
  return raw;
}

function squash(s: string): string {
  return s.replace(/\s+/g, '');
}

/** 目标文本是否已经落到元素里（忽略空白差异） */
function textLanded(el: HTMLElement, text: string): boolean {
  const got = squash(readEditableText(el));
  const want = squash(text);
  if (!want) return true;
  return got.includes(want);
}

/* ---------------------------------------------------------------------------
 * 输入事件派发
 * ------------------------------------------------------------------------- */

function dispatchInput(el: HTMLElement, data: string | null, inputType: string): void {
  const G = globalThis as unknown as { InputEvent?: typeof InputEvent };
  const init = { bubbles: true, cancelable: false, composed: true, data, inputType };
  const ev =
    typeof G.InputEvent === 'function'
      ? new G.InputEvent('input', init as InputEventInit)
      : new Event('input', { bubbles: true });
  el.dispatchEvent(ev);
}

function dispatchComposition(el: HTMLElement, type: string, data: string): void {
  const G = globalThis as unknown as { CompositionEvent?: typeof CompositionEvent };
  const init = { bubbles: true, cancelable: true, composed: true, data };
  const ev =
    typeof G.CompositionEvent === 'function'
      ? new G.CompositionEvent(type, init as CompositionEventInit)
      : new Event(type, { bubbles: true });
  el.dispatchEvent(ev);
}

/** 在当前选区插入文本节点（兜底路径专用，非 textContent 静默写入） */
function insertTextNodeAtSelection(el: HTMLElement, text: string): boolean {
  const doc = el.ownerDocument ?? document;
  const win = doc.defaultView;
  const selection = win?.getSelection?.();

  try {
    if (selection && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0);
      range.deleteContents();
      const node = doc.createTextNode(text);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      return true;
    }
    el.append(doc.createTextNode(text));
    return true;
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------------------
 * B1：一级填充 —— execCommand('insertText')（唯一正规路径）
 * ------------------------------------------------------------------------- */

/**
 * 用 execCommand('insertText') 填充聊天输入框，并补发一个 InputEvent。
 * 这是唯一被 BOSS 的 React 受控组件认账的写法。
 */
export function fillChatInput(el: HTMLElement | null | undefined, text: string): boolean {
  if (!el) return false;
  focusAndSelectAll(el);

  const doc = el.ownerDocument ?? document;
  let ok = false;
  if (typeof doc.execCommand === 'function') {
    try {
      ok = doc.execCommand('insertText', false, text) === true;
    } catch {
      ok = false;
    }
  }

  dispatchInput(el, text, 'insertText');
  return ok && textLanded(el, text);
}

/* ---------------------------------------------------------------------------
 * B1：二级兜底 —— CompositionEvent 模拟输入法
 * ------------------------------------------------------------------------- */

/**
 * 模拟一次输入法上屏：compositionstart → compositionupdate → 插入 → input → compositionend。
 * React 的合成事件体系会在 compositionend 后同步一次状态。
 */
export function fillWithComposition(el: HTMLElement | null | undefined, text: string): boolean {
  if (!el) return false;
  focusAndSelectAll(el);

  dispatchComposition(el, 'compositionstart', '');
  dispatchComposition(el, 'compositionupdate', text);

  const inserted = insertTextNodeAtSelection(el, text);

  dispatchInput(el, text, 'insertCompositionText');
  dispatchComposition(el, 'compositionend', text);
  dispatchInput(el, text, 'insertFromComposition');

  return inserted && textLanded(el, text);
}

/* ---------------------------------------------------------------------------
 * B1：三级兜底 —— 键盘逐字符（限 30 字）
 * ------------------------------------------------------------------------- */

function dispatchKey(el: HTMLElement, type: 'keydown' | 'keypress' | 'keyup', ch: string): void {
  const init: KeyboardEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    key: ch,
    code: /^[a-zA-Z]$/.test(ch) ? `Key${ch.toUpperCase()}` : '',
    charCode: type === 'keypress' ? ch.charCodeAt(0) : 0,
    keyCode: ch.charCodeAt(0),
    which: ch.charCodeAt(0),
  };
  el.dispatchEvent(new KeyboardEvent(type, init));
}

/**
 * 键盘事件逐字符降级输入。
 * 只在前两级都失败时使用，且**硬性限制 30 字以内**：
 * 逐字符派发本身就慢且行为特征明显，长文本用它得不偿失。
 */
export async function fillWithKeyboard(
  el: HTMLElement | null | undefined,
  text: string,
): Promise<boolean> {
  if (!el) return false;
  if (text.length > MAX_KEYBOARD_CHARS) return false; // 超长直接放弃，不做截断

  focusAndSelectAll(el);
  const doc = el.ownerDocument ?? document;
  // 清空已有内容：用选区删除，不做属性赋值
  try {
    const selection = doc.defaultView?.getSelection?.();
    if (selection && selection.rangeCount > 0) selection.getRangeAt(0).deleteContents();
  } catch {
    /* ignore */
  }

  for (const ch of text) {
    dispatchKey(el, 'keydown', ch);
    dispatchKey(el, 'keypress', ch);

    let inserted = false;
    if (typeof doc.execCommand === 'function') {
      try {
        inserted = doc.execCommand('insertText', false, ch) === true;
      } catch {
        inserted = false;
      }
    }
    if (!inserted) insertTextNodeAtSelection(el, ch);

    dispatchInput(el, ch, 'insertText');
    dispatchKey(el, 'keyup', ch);

    // 人类击键节奏
    await sleep(20 + Math.floor(Math.random() * 40));
  }

  return textLanded(el, text);
}

/* ---------------------------------------------------------------------------
 * 三级兜底编排
 * ------------------------------------------------------------------------- */

/**
 * 按 execCommand → composition → keyboard 顺序尝试填充，返回实际生效的方式。
 * 不判断「填不进去要不要跳过这个岗位」——那是编排器的事。
 */
export async function fillChatInputWithFallback(
  el: HTMLElement | null | undefined,
  text: string,
): Promise<FillResult> {
  if (!el) return { ok: false, method: 'none', length: 0, detail: '输入框元素不存在' };

  if (fillChatInput(el, text)) {
    return { ok: true, method: 'execCommand', length: readEditableText(el).length };
  }
  if (fillWithComposition(el, text)) {
    return { ok: true, method: 'composition', length: readEditableText(el).length };
  }
  if (await fillWithKeyboard(el, text)) {
    return { ok: true, method: 'keyboard', length: readEditableText(el).length };
  }

  return {
    ok: false,
    method: 'none',
    length: readEditableText(el).length,
    detail:
      text.length > MAX_KEYBOARD_CHARS
        ? `三级兜底均失败（文本 ${text.length} 字，超过键盘降级上限 ${MAX_KEYBOARD_CHARS} 字）`
        : '三级兜底均失败',
  };
}

/* ---------------------------------------------------------------------------
 * 聊天输入框 / 发送按钮定位（只读事实）
 * ------------------------------------------------------------------------- */

export function findChatInput(): HTMLElement | null {
  return queryOne<HTMLElement>(SEL.chatInput);
}

export function findSendButton(): HTMLElement | null {
  return queryOne<HTMLElement>(SEL.sendButton);
}

/* ---------------------------------------------------------------------------
 * 按视口坐标点击（D7 视觉兜底专用）
 * 视觉模型返回的是归一化坐标（0~1），CS 用 window.innerWidth/innerHeight 换算成
 * 实际 CSS 像素，再 elementFromPoint 取该位置最顶层元素并派发完整点击序列。
 * 不要求标签文字、不依赖 DOM 文本匹配——只要"看得见的标签"就能点中。
 * ------------------------------------------------------------------------- */
export function clickAtViewportPoint(x: number, y: number): boolean {
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    return false;
  }
  if (typeof document === 'undefined' || typeof document.elementFromPoint !== 'function') return false;
  const el = document.elementFromPoint(x, y);
  if (!el) return false;
  return clickWithPointerEvents(el);
}

/**
 * 发送按钮当前是否可用（客观读取：disabled 属性 / disabled class / aria-disabled）。
 * 铁律 B4：内容为空时 BOSS 会给按钮挂 disabled class。
 */
export function isSendButtonEnabled(btn: HTMLElement | null = findSendButton()): boolean {
  if (!btn) return false;
  if ((btn as HTMLButtonElement).disabled === true) return false;
  if (btn.getAttribute('aria-disabled') === 'true') return false;
  if (btn.classList.contains('disabled') || btn.classList.contains('btn-disabled')) return false;
  return true;
}

/**
 * 清空可编辑元素（仅用选区删除，绝不走 value / textContent / innerText）。
 * 用于诊断面板在「填充自测」后把测试文字擦掉，避免污染真实聊天框。
 */
export function clearEditable(el: HTMLElement | null | undefined): boolean {
  if (!el) return false;
  focusAndSelectAll(el);
  const doc = el.ownerDocument ?? document;
  if (typeof doc.execCommand === 'function') {
    try {
      return doc.execCommand('delete', false) === true;
    } catch {
      return false;
    }
  }
  return false;
}
