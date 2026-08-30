// ============================================================================
// ui-action.ts —— D6 页面操作执行层（阶段 8 N2 页面筛选用）
//
// 职责边界（铁律对齐）：
//  - 只做两件事：① 只读收集"当前页面可交互元素快照"；② 执行一次点击/ESC。
//  - **不做任何"该点哪里"的判断**——那是 D6 LLM 的职责，本模块只是手脚。
//  - 点击一律走 clickWithPointerEvents（完整 Pointer 序列），不写 DOM。
// ============================================================================
import { isVisible, readText } from './dom-utils';
import { clickWithPointerEvents, hoverWithPointerEvents } from './event-utils';
import type { UiActionSnapshotItem } from '../shared/types';

const MAX_TEXT_LEN = 24;

/** 弹窗/下拉容器特征 class 片段（大小写不敏感） */
const POPUP_HINTS = [
  'city-sel',
  'city-panel',
  'city-list',
  'city-box',
  'city-drop',
  'city-pop',
  'area-panel',
  'area-list',
  'location-panel',
  'filter-pop',
  'filter-list',
  'filter-popover',
  'dropdown',
  'select-pop',
  'select-dropdown',
  'select-options',
  'option-list',
  'option-menu',
  'selector-pop',
  'popup',
  'modal',
  'drawer',
  'subway-city',
];

/** 选中态 class 特征 token（按空白/下划线/连字符/冒号分词后精确匹配，避免误匹配 unselected 等） */
const SELECTED_CLASS_TOKENS = [
  'selected',
  'active',
  'checked',
  'cur',
  'choose',
  'picked',
  'current',
];

function hasSelectedClass(cls: string): boolean {
  if (!cls) return false;
  return cls
    .toLowerCase()
    .split(/[\s_\-:]+/)
    .some((t) => SELECTED_CLASS_TOKENS.includes(t));
}

/** 元素是否处于选中态（selected/active/checked/cur/aria-*） */
function isSelected(el: HTMLElement): boolean {
  const cls = typeof el.className === 'string' ? el.className : '';
  if (hasSelectedClass(cls)) return true;
  if (el.getAttribute('aria-selected') === 'true') return true;
  if (el.getAttribute('aria-checked') === 'true') return true;
  const parent = el.parentElement;
  if (parent) {
    const pcls = typeof parent.className === 'string' ? parent.className : '';
    if (hasSelectedClass(pcls)) return true;
    if (parent.getAttribute('aria-selected') === 'true') return true;
    if (parent.getAttribute('aria-checked') === 'true') return true;
  }
  return false;
}

/** 判断元素是否位于当前打开的弹窗/下拉面板内 */
function isInPopup(el: HTMLElement): boolean {
  let cur: Element | null = el;
  let depth = 0;
  while (cur && depth < 10) {
    const cls = (typeof (cur as HTMLElement).className === 'string'
      ? (cur as HTMLElement).className
      : '').toLowerCase();
    if (POPUP_HINTS.some((h) => cls.includes(h))) return true;
    cur = cur.parentElement;
    depth += 1;
  }
  return false;
}

/** 当前页面是否存在可见的弹窗/下拉面板 */
function hasVisiblePopup(): boolean {
  for (const h of POPUP_HINTS) {
    const nodes = document.querySelectorAll(`[class*="${h}"]`);
    for (let i = 0; i < nodes.length; i += 1) {
      if (isVisible(nodes[i] as HTMLElement)) return true;
    }
  }
  return false;
}

/** 判断是否为"叶子候选"：自身文本匹配且没有可见子元素也匹配同一文本 */
function isLeaf(el: HTMLElement, inPopup: boolean): boolean {
  // 弹窗/下拉里的选项（如 <li><span>北京</span><i class="check"></i></li>）
  // 允许整体被当作可点击项，因为 LLM 需要看到城市名。
  if (inPopup) return true;
  const t = readText(el);
  const children = Array.from(el.children).filter((c) => isVisible(c as HTMLElement));
  if (children.length === 0) return true;
  return !children.some((c) => {
    const ct = readText(c as HTMLElement);
    return ct && t && (ct === t || t.includes(ct) || ct.includes(t));
  });
}

/**
 * 收集当前页面可交互元素快照（只读，供 D6 LLM 决策）。
 * 规则：可见、文本 1-24 字、叶子元素；同文本去重（保留第一个）。
 * 增强：弹窗/下拉面板内的元素单独保留，避免入口按钮与弹窗选项因文本相同被误去重。
 */
export function snapshotClickableElements(maxItems = 60): UiActionSnapshotItem[] {
  const items: UiActionSnapshotItem[] = [];
  // key = "text::popup|page"，让入口按钮（页面）与弹窗选项（popup）同名共存
  const seen = new Map<string, UiActionSnapshotItem>();
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      const el = node as HTMLElement;
      if (!isVisible(el)) return NodeFilter.FILTER_SKIP;
      const txt = readText(el).trim();
      if (!txt || txt.length > MAX_TEXT_LEN) return NodeFilter.FILTER_SKIP;
      const tag = el.tagName;
      if (!['BUTTON', 'A', 'SPAN', 'LI', 'DIV', 'LABEL', 'INPUT', 'P'].includes(tag)) {
        return NodeFilter.FILTER_SKIP;
      }
      const inPopup = isInPopup(el);
      if (!isLeaf(el, inPopup)) return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let node = walk.nextNode();
  while (node && items.length < maxItems) {
    const el = node as HTMLElement;
    const txt = readText(el).trim();
    const inPopup = isInPopup(el);
    const key = `${txt}::${inPopup ? 'popup' : 'page'}`;
    if (!seen.has(key)) {
      const item: UiActionSnapshotItem = {
        index: items.length,
        text: txt.slice(0, MAX_TEXT_LEN),
        tag: el.tagName,
        selected: isSelected(el),
        inPopup,
      };
      seen.set(key, item);
      items.push(item);
    }
    node = walk.nextNode();
  }

  // 弹窗内元素排在前面：LLM 在弹窗打开时更容易看到选项而非背景按钮
  items.sort((a, b) => (b.inPopup ? 1 : 0) - (a.inPopup ? 1 : 0));
  items.forEach((it, i) => (it.index = i));
  return items;
}

/** 明确可交互的标签/角色（点击更可能被 React 认账） */
const INTERACTIVE_TAGS = new Set(['BUTTON', 'A', 'LABEL', 'INPUT', 'SELECT']);
function isInteractive(el: HTMLElement): boolean {
  return INTERACTIVE_TAGS.has(el.tagName) || el.getAttribute('role') === 'button';
}

/**
 * 定位"文本匹配 keyword"的最优可交互元素列表（已按优先级排序）。
 * 排序：精确匹配 → 文本短 → 明确可交互 → 与当前弹窗状态一致 → 未选中。
 */
function findBestTargets(keyword: string): HTMLElement[] {
  const popupOpen = hasVisiblePopup();
  const matches: HTMLElement[] = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      const el = node as HTMLElement;
      if (!isVisible(el)) return NodeFilter.FILTER_SKIP;
      const txt = readText(el).trim();
      if (!txt || txt.length > MAX_TEXT_LEN) return NodeFilter.FILTER_SKIP;
      if (txt === keyword || txt.includes(keyword) || keyword.includes(txt)) {
        return NodeFilter.FILTER_ACCEPT;
      }
      return NodeFilter.FILTER_SKIP;
    },
  });

  let node = walk.nextNode();
  while (node) {
    const el = node as HTMLElement;
    if (isLeaf(el, isInPopup(el))) matches.push(el);
    node = walk.nextNode();
  }

  // 去掉"包含另一个更精确匹配"的容器节点：例如 ul.dropdown-expect-list 的文本是
  // 内部各 li 的聚合，会和下层 li 同时命中关键词；但我们应当点 li 而非 ul 容器
  // （点容器在真实 BOSS 上切不动分区）。保留 DOM 树中最具体的那个。
  const deduped = matches.filter((m) => !matches.some((o) => o !== m && m.contains(o)));

  deduped.sort((a, b) => {
    const ta = readText(a).trim();
    const tb = readText(b).trim();
    const ea = ta === keyword ? 0 : 1;
    const eb = tb === keyword ? 0 : 1;
    if (ea !== eb) return ea - eb;
    if (ta.length !== tb.length) return ta.length - tb.length;
    const ia = isInteractive(a) ? 1 : 0;
    const ib = isInteractive(b) ? 1 : 0;
    if (ia !== ib) return ib - ia;
    const pa = (isInPopup(a) === popupOpen) ? 1 : 0;
    const pb = (isInPopup(b) === popupOpen) ? 1 : 0;
    if (pa !== pb) return pb - pa;
    const sa = isSelected(a) ? 1 : 0;
    const sb = isSelected(b) ? 1 : 0;
    return sa - sb;
  });

  return deduped;
}

/**
 * 在页面中定位"文本匹配 target"的最优可点击元素并点击。
 * 点击前先派发悬停序列：模拟真实鼠标"移上去再点"，对 hover 展开的筛选器（求职类型/学历）是必要的。
 * 返回是否找到并点击。
 */
export function clickByText(target: string): { ok: boolean; selected: boolean; detail?: string } {
  const keyword = (target || '').trim();
  if (!keyword) return { ok: false, selected: false, detail: '目标文本为空' };

  // 分区切换的「更多」下拉项（ul.dropdown-expect-list 内的 li.expect-item）被多层高层容器遮挡，
  // 真实鼠标坐标点击命中不到；真机实测证明 BOSS 对该 li 不校验 isTrusted，故用
  // 程序直接派发 click（绕过坐标命中测试）即可切过去。点击前若下拉未展开（不可见），
  // 先点「更多」展开。下方 findBestTargets 首轮找不到可见匹配时，才尝试展开下拉再找。
  // 注意：必须是 li.expect-item 本体，不能是其外层 ul.dropdown-expect-list 容器
  // （容器文本是内部 li 的聚合，会被一并命中，但点容器切不动分区）。
  const isSectionDropdownItem = (el: HTMLElement | null | undefined): boolean => {
    if (!el || typeof el.matches !== 'function') return false;
    return el.matches('li.expect-item') && !!el.closest('ul.dropdown-expect-list');
  };

  let targetEl = findBestTargets(keyword)[0];
  if (!targetEl || !isVisible(targetEl)) {
    // 下拉项未展开时不可见 → 先展开「更多」（程序触发，BOSS 不校验 isTrusted）
    const more = document.querySelector<HTMLElement>('.expect-select-filter.has-dropdown .current-text');
    if (more) more.click();
    targetEl = findBestTargets(keyword)[0];
  }

  if (!targetEl) {
    return { ok: false, selected: false, detail: `未找到可点击元素匹配 "${keyword}"` };
  }

  const beforeSelected = isSelected(targetEl);
  if (isSectionDropdownItem(targetEl)) {
    // 「更多」下拉分区项：程序直接下令（绕过高层遮罩），BOSS 不校验 isTrusted
    targetEl.click();
    return {
      ok: true,
      selected: beforeSelected,
      detail: `已在"更多"下拉点击 "${readText(targetEl).trim()}"（程序触发，绕过高层遮罩）`,
    };
  }

  hoverWithPointerEvents(targetEl);
  const clicked = clickWithPointerEvents(targetEl);
  const where = isInPopup(targetEl) ? '弹窗内' : '页面';
  return {
    ok: clicked,
    selected: beforeSelected,
    detail: clicked ? `已在${where}点击 "${readText(targetEl).trim()}"` : '点击派发失败',
  };
}

/**
 * 悬停目标元素（不点击）：用于展开"鼠标悬停才显示"的下拉菜单。
 * BOSS 的「求职类型」「学历要求」等筛选器属于此类——只 click 不会展开菜单。
 */
export function hoverByText(target: string): { ok: boolean; detail?: string } {
  const keyword = (target || '').trim();
  if (!keyword) return { ok: false, detail: '目标文本为空' };

  const matches = findBestTargets(keyword);
  if (matches.length === 0) {
    return { ok: false, detail: `未找到可悬停元素匹配 "${keyword}"` };
  }

  const targetEl = matches[0];
  const hovered = hoverWithPointerEvents(targetEl);
  return {
    ok: hovered,
    detail: hovered ? `已悬停 "${readText(targetEl).trim()}"` : '悬停事件派发失败',
  };
}

/** 按 ESC 关闭弹窗（键盘 + 点左上角空白兜底） */
export function pressEscape(): { ok: boolean } {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
  const blank = document.elementFromPoint(16, 16) as HTMLElement | null;
  if (blank && blank !== document.body && blank !== document.documentElement) {
    clickWithPointerEvents(blank);
  }
  return { ok: true };
}

/**
 * 检测并关闭 BOSS 的「每日沟通配额提醒」弹窗（纯 DOM，零 LLM 调用）。
 *
 * 真机文案（2026-08-30）：「您今天已与 120 位 BOSS 沟通，还剩 30 次沟通机会哦」。
 * 识别锚点 = 弹窗正文含「沟通机会」：这是配额提醒的特有文案，登录失效/验证码等
 * 其他弹窗不含此词，绝不误关（D4 仍负责判定"真用完"是否停机；本函数只负责把
 * "还剩 N 次"的提醒点掉，让任务继续跑）。
 *
 * 保守原则：任何一步找不到就静默返回 false，不动页面、无副作用。
 * 返回 true=检测到配额提醒弹窗并已点击关闭；false=没有这种弹窗或无法关闭。
 */
export function dismissQuotaPopup(): boolean {
  // 1. 找可见且正文含「沟通机会」的元素，取文本最短者（= 弹窗正文本体，防容器聚合误配）
  const hits: HTMLElement[] = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      const el = node as HTMLElement;
      if (!isVisible(el, { requireBox: false })) return NodeFilter.FILTER_SKIP;
      if (!readText(el).includes('沟通机会')) return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let cur: Node | null = walk.nextNode();
  while (cur) {
    hits.push(cur as HTMLElement);
    cur = walk.nextNode();
  }
  if (hits.length === 0) return false;
  hits.sort((a, b) => readText(a).trim().length - readText(b).trim().length);
  const body = hits[0];

  // 2. 向上找弹窗容器（class 含 dialog/modal/popup/layer/toast 的祖先）；找不到就用正文本体
  let root: HTMLElement = body;
  let p: HTMLElement | null = body.parentElement;
  while (p && p !== document.body) {
    const cls = (typeof p.className === 'string' ? p.className : '').toLowerCase();
    if (['dialog', 'modal', 'popup', 'layer', 'toast'].some((k) => cls.includes(k))) {
      root = p;
      break;
    }
    p = p.parentElement;
  }

  // 3. 在弹窗容器内找关闭按钮（好/我知道了/确定/关闭/知道了），优先短文本（「好」）。
  //    正文整句含"沟通机会"，会被 !includes 过滤，不会把正文当按钮。
  const CLOSE_LABELS = ['好', '我知道了', '确定', '关闭', '知道了'];
  const closeBtn = Array.from(
    root.querySelectorAll<HTMLElement>('button, a, span, div, li'),
  )
    .filter(
      (b) =>
        b !== root &&
        isVisible(b, { requireBox: false }) &&
        CLOSE_LABELS.includes(readText(b).trim()) &&
        !readText(b).includes('沟通机会'),
    )
    .sort((a, b) => readText(a).trim().length - readText(b).trim().length)[0];
  if (!closeBtn) return false;

  clickWithPointerEvents(closeBtn);
  return true;
}

/* ---------- 测试导出 ---------- */
export const __test__ = { isLeaf, isSelected };
