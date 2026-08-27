// ============================================================================
// BOSS 筛选器（阶段 6 · 求职类型 / 学历 / 城市筛选设置）
//
// 交互流程：
//   1. 在页面上找到筛选触发按钮（按文本关键词：求职类型/学历要求/工作城市）
//   2. 用 clickWithPointerEvents 点击打开下拉面板
//   3. 在页面可见区域内找到目标选项，逐个点击勾选
//   4. 尝试关闭弹窗，进入下一项筛选
//
// 约束：
//   - 全程只用 readText + clickWithPointerEvents，不走 .value= / URL 拼接
//   - 定位失败时返回 {ok:false}，不抛异常（由编排器决定降级策略）
//   - 选项词表映射见 IDENTITY_LABELS / EDUCATION_LABELS 的集合
// ============================================================================
import { clickWithPointerEvents } from './event-utils';
import { readText, isVisible, waitForSelector, queryAll, queryOne } from './dom-utils';
import { SEL, SEL_EXT } from './selectors';
import { sleep } from '../shared/utils';

/* ---------------------------------------------------------------------------
 * 类型
 * ------------------------------------------------------------------------- */

export interface FilterSignal {
  ok: boolean;
  target: string;
  detail?: string;
  selected?: string[];
  /** 调试信息：命中容器文本摘要、触发按钮文本、面板实际选项等 */
  debugInfo?: {
    barText?: string;
    barHitCount?: number;
    barRect?: { top: number; left: number; width: number; height: number };
    triggerText?: string;
    triggerTag?: string;
    panelOptions?: string[];
    scanCount?: number;
    nearestOption?: string;
  };
}

export interface BossFilterConfig {
  identityType?: 'fulltime' | 'parttime' | 'intern';
  education?: string[];
  cities?: string[];
  /** 兼职专属：结算方式（多选，空数组或仅含"不限"=不限） */
  parttimePayment?: string[];
  /** 兼职专属：兼职时间（多选，空数组或仅含"不限"=不限） */
  parttimeTime?: string[];
}

/* ---------------------------------------------------------------------------
 * 身份类型 → 页面文案映射
 * ------------------------------------------------------------------------- */

const IDENTITY_LABELS: Record<string, string> = {
  fulltime: '全职',
  parttime: '兼职',
  intern: '实习',
};

export type FilterCategory = 'jobType' | 'education' | 'city' | 'parttimePayment' | 'parttimeTime';

const FILTER_LABELS: Record<FilterCategory, string[]> = {
  jobType: ['求职类型', '工作类型', '职位类型', '工作性质', '全职', '兼职'],
  education: ['学历要求', '学历'],
  city: ['工作城市', '所在城市', '工作地点', '地点', '城市', '地区'],
  /** 兼职模式专属：结算方式。BOSS 兼职筛选里才有这个入口，全职/实习下不会出现 */
  parttimePayment: ['结算方式', '支付方式', '薪酬结算'],
  /** 兼职模式专属：兼职时间 */
  parttimeTime: ['兼职时间', '工作时间', '上班时间'],
};

/* ---------------------------------------------------------------------------
 * 通用 DOM 扫描（按可见文本找交互元素，不使用硬编码 BOSS class）
 * ------------------------------------------------------------------------- */

/**
 * 定位 BOSS 的筛选栏容器：扫描包含多个筛选标签（城市/经验/学历/公司/行业/职位/
 * 全职/兼职/实习/薪资/融资）的元素，命中标签最多的容器即筛选栏。
 * 用纯文本命中，不依赖任何 BOSS 特定 class（守铁律）。
 */
const FILTER_BAR_HINTS = [
  '城市', '工作城市', '所在城市',
  '经验', '工作经验', '工作年限',
  '学历', '学历要求',
  '公司', '公司规模', '融资',
  '行业', '职位类型',
  '薪资', '月薪', '年薪',
  '全职', '兼职', '实习',
  '筛选', '更多筛选',
];

interface FilterBarMatch {
  el: HTMLElement;
  count: number;
  text: string;
  rect: { top: number; left: number; width: number; height: number };
}

/**
 * 定位 BOSS 的筛选栏容器：扫描包含多个筛选标签的元素，命中标签最多的容器即筛选栏。
 * 为避免误命中岗位卡片（卡片上也有「全职」「城市」等字），加入两个约束：
 *   1. 容器必须同时包含至少 3 个不同的筛选标签；
 *   2. 在命中数相同的情况下，优先取页面位置最靠上的（筛选栏通常在顶部）。
 * 返回命中详情，便于诊断。
 */
function findFilterBar(): FilterBarMatch | null {
  const candidates = document.querySelectorAll<HTMLElement>('header, nav, section, form, div');
  const matches: FilterBarMatch[] = [];

  for (const el of candidates) {
    if (!isVisible(el, { requireBox: false })) continue;
    const txt = readText(el);
    if (txt.length > 600) continue; // 过长的容器（如整页、岗位列表）排除
    let count = 0;
    for (const h of FILTER_BAR_HINTS) {
      if (txt.includes(h)) count += 1;
    }
    if (count >= 3) {
      const rect = el.getBoundingClientRect();
      matches.push({
        el,
        count,
        text: txt.slice(0, 200),
        rect: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
      });
    }
  }

  if (matches.length === 0) return null;

  // 先按命中数降序，再按 top 升序（越靠上越优先）
  matches.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.rect.top - b.rect.top;
  });

  return matches[0];
}

/** 在 root 内找到文本含任一关键词的可见可交互元素 */
function findInteractiveByText(keywords: string[], root: Document | Element = document): HTMLElement | null {
  // 优先可交互标签 + role；再兜底 span/li/短文本 div
  const prioritySelector = [
    'button', 'a', 'input', 'span', 'li',
    '[role="button"]',
    '[role="option"]',
    '[role="tab"]',
    '[role="menuitem"]',
  ].join(',');
  const fallbackSelector = ['div'].join(',');

  for (const selector of [prioritySelector, fallbackSelector]) {
    const all = root.querySelectorAll<HTMLElement>(selector);
    for (const el of all) {
      if (!isVisible(el)) continue;
      const txt = readText(el);
      if (keywords.some((kw) => txt.includes(kw))) {
        // 兜底 div 时，要求文本不要太长，避免命中大容器
        if (selector === fallbackSelector && el.tagName === 'DIV' && txt.length > 40) continue;
        return el;
      }
    }
  }
  return null;
}

/** 在 root 内找文本完全匹配或包含关键词的可见元素（最细粒度） */
function findInContainer(root: Element | Document, keywords: string[]): HTMLElement | null {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      const el = node as HTMLElement;
      if (!isVisible(el, { requireBox: false })) return NodeFilter.FILTER_SKIP;
      const txt = readText(el);
      if (keywords.some((kw) => txt === kw || txt.includes(kw))) return NodeFilter.FILTER_ACCEPT;
      return NodeFilter.FILTER_SKIP;
    },
  });
  let node = walk.nextNode();
  while (node) {
    const el = node as HTMLElement;
    if (el.tagName === 'LI' || el.tagName === 'LABEL' || el.tagName === 'SPAN' ||
        el.tagName === 'DIV' || el.tagName === 'BUTTON' || el.tagName === 'A') {
      return el;
    }
    node = walk.nextNode();
  }
  return null;
}

/**
 * 在 root 内找文本最短且包含任一关键词的元素。
 * 用于城市入口等「入口文案不确定」的场景做兜底。
 */
function findShortestTextMatch(keywords: string[], root: Element | Document = document): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestLen = Infinity;
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      const el = node as HTMLElement;
      if (!isVisible(el, { requireBox: false })) return NodeFilter.FILTER_SKIP;
      const txt = readText(el);
      if (!txt || txt.length > 80) return NodeFilter.FILTER_SKIP;
      if (keywords.some((kw) => txt.includes(kw))) return NodeFilter.FILTER_ACCEPT;
      return NodeFilter.FILTER_SKIP;
    },
  });
  let node = walk.nextNode();
  while (node) {
    const el = node as HTMLElement;
    const txt = readText(el);
    if (txt.length < bestLen && txt.length > 0) {
      bestLen = txt.length;
      best = el;
    }
    node = walk.nextNode();
  }
  return best;
}

/**
 * 找筛选触发按钮。先按标准关键词找；找不到时用 fallbackKeywords（如城市名）兜底；
 * 还找不到就返回筛选栏内文本最短且含关键词的元素。
 */
function findFilterTrigger(
  keywords: string[],
  bar: HTMLElement | null,
  fallbackKeywords?: string[],
): HTMLElement | null {
  const scope = bar ?? document;
  let trigger = findInteractiveByText(keywords, scope);
  if (trigger) return trigger;

  if (fallbackKeywords && fallbackKeywords.length > 0) {
    trigger = findInteractiveByText(fallbackKeywords, scope);
    if (trigger) return trigger;
  }

  if (bar) {
    trigger = findShortestTextMatch(keywords, bar);
    if (trigger) return trigger;
  }
  return null;
}

/**
 * 判断元素是否为「叶子候选」：自身文本匹配目标，且没有可见子元素也匹配目标。
 * 用于避免选中整个选项行/容器。
 */
function isLeafCandidate(el: HTMLElement, keyword: string): boolean {
  const children = Array.from(el.children).filter((c) => isVisible(c as HTMLElement, { requireBox: false }));
  if (children.length === 0) return true;
  return !children.some((c) => {
    const t = readText(c as HTMLElement);
    return t === keyword || t.includes(keyword);
  });
}

/**
 * 在可见 DOM 中定位目标选项的最佳元素。
 * 不依赖任何面板 class：BOSS 的弹窗 class 随机/不可预测，直接在全局可见区域扫描。
 * 如果找到多个，按与 anchor（通常是触发按钮）的屏幕距离排序，优先选最近的。
 */
function findBestOption(label: string, anchor?: HTMLElement | null): HTMLElement | null {
  const keyword = label.trim();
  if (!keyword) return null;

  const matches: HTMLElement[] = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      const el = node as HTMLElement;
      if (!isVisible(el, { requireBox: false })) return NodeFilter.FILTER_SKIP;
      const txt = readText(el);
      if (!txt) return NodeFilter.FILTER_SKIP;
      if (txt === keyword || (txt.length <= 32 && txt.includes(keyword))) {
        return NodeFilter.FILTER_ACCEPT;
      }
      return NodeFilter.FILTER_SKIP;
    },
  });

  let node = walk.nextNode();
  while (node) {
    const el = node as HTMLElement;
    if (isLeafCandidate(el, keyword)) {
      matches.push(el);
    }
    node = walk.nextNode();
  }

  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];

  // 有 anchor 时按距离排序；没有时优先文本完全相等的
  if (anchor) {
    const anchorRect = anchor.getBoundingClientRect();
    matches.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const da = Math.hypot(ra.left - anchorRect.left, ra.top - anchorRect.top);
      const db = Math.hypot(rb.left - anchorRect.left, rb.top - anchorRect.top);
      if (Math.abs(da - db) > 1) return da - db;
      // 距离接近时，文本短的优先
      return readText(a).length - readText(b).length;
    });
  } else {
    matches.sort((a, b) => {
      const ta = readText(a);
      const tb = readText(b);
      if (ta === keyword && tb !== keyword) return -1;
      if (tb === keyword && ta !== keyword) return 1;
      return ta.length - tb.length;
    });
  }

  return matches[0];
}

/**
 * 在给定的 dropdown/panel 容器中定位选项元素。
 * 保留给单测使用；真机逻辑优先用 findBestOption。
 */
function findOptionInPanel(panel: Element, label: string): HTMLElement | null {
  const keyword = label.trim();
  const walk = document.createTreeWalker(panel, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      const el = node as HTMLElement;
      if (!isVisible(el, { requireBox: false })) return NodeFilter.FILTER_SKIP;
      const txt = readText(el);
      if (!txt) return NodeFilter.FILTER_SKIP;
      if (txt === keyword || (txt.length <= 30 && txt.includes(keyword))) return NodeFilter.FILTER_ACCEPT;
      return NodeFilter.FILTER_SKIP;
    },
  });
  let node = walk.nextNode();
  while (node) {
    const el = node as HTMLElement;
    const hasMatchChild = Array.from(el.children).some((c) => {
      const t = readText(c as HTMLElement);
      return t === keyword || t.includes(keyword);
    });
    if (!hasMatchChild) return el;
    node = walk.nextNode();
  }
  return null;
}

/**
 * 扫描面板内所有看起来像选项的可见文本，用于诊断。
 * 取最细粒度的叶子元素文本（没有子元素或子元素无文本）。
 */
function scanPanelOptions(panel: Element): string[] {
  const options: string[] = [];
  const seen = new Set<string>();
  const walk = document.createTreeWalker(panel, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      const el = node as HTMLElement;
      if (!isVisible(el, { requireBox: false })) return NodeFilter.FILTER_SKIP;
      const txt = readText(el);
      if (!txt || txt.length > 40) return NodeFilter.FILTER_SKIP;
      const childTexts = Array.from(el.children)
        .map((c) => readText(c as HTMLElement))
        .filter(Boolean);
      if (childTexts.length === 0) return NodeFilter.FILTER_ACCEPT;
      return NodeFilter.FILTER_SKIP;
    },
  });
  let node = walk.nextNode();
  while (node) {
    const txt = readText(node as HTMLElement);
    if (!seen.has(txt)) {
      seen.add(txt);
      options.push(txt);
    }
    node = walk.nextNode();
  }
  return options.slice(0, 30);
}

/** 读元素是否处于选中态（检查 .selected .active .checked aria-checked 等） */
function isElementSelected(el: HTMLElement): boolean {
  const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
  if (cls.includes('selected') || cls.includes('active') || cls.includes('checked')) return true;
  if (el.getAttribute('aria-selected') === 'true') return true;
  if (el.getAttribute('aria-checked') === 'true') return true;
  // 往上查一级父容器（有时候 class 在父容器上）
  const parent = el.parentElement;
  if (parent) {
    const pcls = (typeof parent.className === 'string' ? parent.className : '').toLowerCase();
    if (pcls.includes('selected') || pcls.includes('active') || pcls.includes('checked')) return true;
    if (parent.getAttribute('aria-selected') === 'true') return true;
    if (parent.getAttribute('aria-checked') === 'true') return true;
  }
  return false;
}

/* ---------------------------------------------------------------------------
 * 通用筛选交互引擎
 * ------------------------------------------------------------------------- */

/**
 * 打开筛选面板：点击触发按钮，等待弹窗出现。
 * 返回触发按钮；面板元素不再强依赖（选项用全局扫描）。
 */
async function openFilterPanel(
  triggerTexts: string[],
  panelHints: string[],
  fallbackHints?: string[],
): Promise<{ trigger: HTMLElement | null; panel: HTMLElement | null; debugInfo: FilterSignal['debugInfo'] }> {
  const barMatch = findFilterBar();
  const bar = barMatch?.el ?? null;
  const trigger = findFilterTrigger(triggerTexts, bar, fallbackHints);

  const debugInfo: FilterSignal['debugInfo'] = {
    barText: barMatch?.text,
    barHitCount: barMatch?.count,
    barRect: barMatch?.rect,
    triggerText: trigger ? readText(trigger) : undefined,
    triggerTag: trigger?.tagName,
  };

  if (!trigger) {
    return { trigger: null, panel: null, debugInfo };
  }

  clickWithPointerEvents(trigger);
  await sleep(600); // BOSS 弹窗有动画，留足时间

  // 尝试用提示文字定位面板（仅用于诊断展示选项列表）
  let panel: HTMLElement | null = null;
  const hints = [...panelHints, ...panelHints.map((h) => '请选择' + h.replace(/要求/, '')), '热门城市'];
  for (const h of hints) {
    panel = findBestOption(h, trigger) as HTMLElement | null;
    if (panel) break;
  }

  if (panel) {
    debugInfo.panelOptions = scanPanelOptions(panel);
  }

  return { trigger, panel, debugInfo };
}

/** 尝试关闭已打开的面板/弹窗（确定/完成 → 点空白 → ESC → 再点触发按钮） */
async function closeAnyPanel(trigger?: HTMLElement | null): Promise<void> {
  // 1. 优先点「确定/完成/确认」
  const okLabels = ['确定', '完成', '确认', 'OK', '保存', '应用'];
  for (const label of okLabels) {
    const btn = findBestOption(label);
    if (btn) {
      clickWithPointerEvents(btn);
      await sleep(250);
      return;
    }
  }

  // 2. 点页面左上角空白处（通常能关闭弹窗且不触发其他按钮）
  const blank = document.elementFromPoint(20, 20) as HTMLElement | null;
  if (blank && blank !== document.body && blank !== document.documentElement) {
    clickWithPointerEvents(blank);
    await sleep(250);
  }

  // 3. ESC
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(200);

  // 4. 再点一次触发按钮兜底
  if (trigger) {
    clickWithPointerEvents(trigger);
    await sleep(200);
  }
}

/**
 * 在页面可见区域选中一个选项（不依赖面板元素）。
 * 如果已选中则跳过，否则点击。
 */
async function toggleOptionRobust(
  label: string,
  trigger: HTMLElement | null,
): Promise<{ selected: boolean; detail?: string; option?: HTMLElement }> {
  const option = findBestOption(label, trigger);
  if (!option) {
    return { selected: false, detail: '未找到选项 "' + label + '"' };
  }
  if (isElementSelected(option)) {
    return { selected: true, detail: '已选中（无需操作）', option };
  }
  clickWithPointerEvents(option);
  await sleep(150);
  return { selected: true, option };
}

/* ---------------------------------------------------------------------------
 * 各筛选器具体实现
 * ------------------------------------------------------------------------- */

/** 应用求职类型筛选 */
export async function applyJobTypeFilter(identityType: string): Promise<FilterSignal> {
  const label = IDENTITY_LABELS[identityType];
  if (!label) {
    return { ok: false, target: 'jobType', detail: '未知身份类型: ' + identityType };
  }

  const { trigger, panel, debugInfo } = await openFilterPanel(FILTER_LABELS.jobType, [
    '求职类型',
    '工作性质',
    '工作类型',
  ]);

  if (!trigger) {
    return { ok: false, target: 'jobType', detail: '未找到求职类型筛选入口', debugInfo };
  }

  const result = await toggleOptionRobust(label, trigger);
  await sleep(200);
  await closeAnyPanel(trigger);

  const options = panel ? scanPanelOptions(panel) : [];

  return {
    ok: result.selected,
    target: 'jobType',
    detail: result.detail,
    selected: result.selected ? [label] : undefined,
    debugInfo: {
      ...debugInfo,
      panelOptions: options,
      nearestOption: result.option ? readText(result.option) : undefined,
    },
  };
}

/** 应用学历筛选 */
export async function applyEducationFilter(education: string[]): Promise<FilterSignal> {
  const { trigger, panel, debugInfo } = await openFilterPanel(FILTER_LABELS.education, [
    '学历要求',
    '学历',
  ]);

  if (!trigger) {
    return { ok: false, target: 'education', detail: '未找到学历要求筛选入口', debugInfo };
  }

  const selected: string[] = [];
  const errors: string[] = [];

  for (const edu of education) {
    const result = await toggleOptionRobust(edu, trigger);
    if (result.selected) {
      selected.push(edu);
    } else {
      errors.push(result.detail ?? '');
    }
  }

  await sleep(200);
  await closeAnyPanel(trigger);

  const options = panel ? scanPanelOptions(panel) : [];

  return {
    ok: selected.length > 0,
    target: 'education',
    detail: errors.length ? errors.join('; ') : undefined,
    selected,
    debugInfo: {
      ...debugInfo,
      panelOptions: options,
      scanCount: education.length,
    },
  };
}

/** 应用城市筛选（BOSS 的城市选择器是大弹窗，单独处理） */
export async function applyCityFilter(cities: string[]): Promise<FilterSignal> {
  const barMatch = findFilterBar();
  const bar = barMatch?.el ?? null;

  // 城市入口最不稳定：先用标准词，再用城市名兜底，最后用最短文本匹配
  const trigger =
    findFilterTrigger(FILTER_LABELS.city, bar, cities) ??
    findFilterTrigger(['城市', '地点', '工作城市'], bar, cities);

  const debugInfo: FilterSignal['debugInfo'] = {
    barText: barMatch?.text,
    barHitCount: barMatch?.count,
    barRect: barMatch?.rect,
    triggerText: trigger ? readText(trigger) : undefined,
    triggerTag: trigger?.tagName,
  };

  if (!trigger) {
    return { ok: false, target: 'city', detail: '未找到工作城市筛选入口', debugInfo };
  }

  clickWithPointerEvents(trigger);
  await sleep(700); // 城市弹窗动画更长

  // 城市弹窗里通常「全国/不限」默认选中，需要先取消
  const unlimited = findBestOption('不限', trigger) ?? findBestOption('全国', trigger);
  if (unlimited && isElementSelected(unlimited)) {
    clickWithPointerEvents(unlimited);
    await sleep(200);
  }

  const selected: string[] = [];
  const errors: string[] = [];
  const foundOptions: HTMLElement[] = [];

  for (const city of cities) {
    const option = findBestOption(city, trigger);
    if (!option) {
      errors.push('未找到 "' + city + '"');
      continue;
    }
    foundOptions.push(option);
    if (isElementSelected(option)) {
      selected.push(city);
      continue;
    }
    clickWithPointerEvents(option);
    await sleep(200);
    selected.push(city);
  }

  await sleep(300);
  await closeAnyPanel(trigger);

  return {
    ok: selected.length > 0,
    target: 'city',
    detail: errors.length ? errors.join('; ') : undefined,
    selected,
    debugInfo: {
      ...debugInfo,
      panelOptions: foundOptions.slice(0, 10).map((el) => readText(el)),
      scanCount: cities.length,
    },
  };
}

/** 应用兼职「结算方式」筛选（多选：空数组或仅含"不限"=不限；否则逐个勾选所有选中项） */
export async function applyParttimePaymentFilter(values: string[]): Promise<FilterSignal> {
  const targets = pickMultiChoice(values);
  if (targets.length === 0) {
    return { ok: true, target: 'parttimePayment', detail: '未指定，按不限处理' };
  }
  const { trigger, panel, debugInfo } = await openFilterPanel(FILTER_LABELS.parttimePayment, [
    '结算方式',
    '支付方式',
    '薪酬结算',
  ]);
  if (!trigger) {
    return { ok: false, target: 'parttimePayment', detail: '未找到结算方式筛选入口', debugInfo };
  }
  const selected: string[] = [];
  const errors: string[] = [];
  for (const t of targets) {
    const result = await toggleOptionRobust(t, trigger);
    if (result.selected) selected.push(t);
    else errors.push(result.detail ?? '');
  }
  await sleep(200);
  await closeAnyPanel(trigger);
  const options = panel ? scanPanelOptions(panel) : [];
  return {
    ok: selected.length > 0,
    target: 'parttimePayment',
    detail: errors.length ? errors.join('; ') : undefined,
    selected,
    debugInfo: {
      ...debugInfo,
      panelOptions: options,
      nearestOption: selected.length ? selected.join('/') : undefined,
    },
  };
}

/** 应用兼职「兼职时间」筛选（多选：空数组或仅含"不限"=不限；否则逐个勾选所有选中项） */
export async function applyParttimeTimeFilter(values: string[]): Promise<FilterSignal> {
  const targets = pickMultiChoice(values);
  if (targets.length === 0) {
    return { ok: true, target: 'parttimeTime', detail: '未指定，按不限处理' };
  }
  const { trigger, panel, debugInfo } = await openFilterPanel(FILTER_LABELS.parttimeTime, [
    '兼职时间',
    '工作时间',
    '上班时间',
  ]);
  if (!trigger) {
    return { ok: false, target: 'parttimeTime', detail: '未找到兼职时间筛选入口', debugInfo };
  }
  const selected: string[] = [];
  const errors: string[] = [];
  for (const t of targets) {
    const result = await toggleOptionRobust(t, trigger);
    if (result.selected) selected.push(t);
    else errors.push(result.detail ?? '');
  }
  await sleep(200);
  await closeAnyPanel(trigger);
  const options = panel ? scanPanelOptions(panel) : [];
  return {
    ok: selected.length > 0,
    target: 'parttimeTime',
    detail: errors.length ? errors.join('; ') : undefined,
    selected,
    debugInfo: {
      ...debugInfo,
      panelOptions: options,
      nearestOption: selected.length ? selected.join('/') : undefined,
    },
  };
}

/** 从一组选项中挑出真正要选的（排除空的、"不限"/"不限制"/"无"）；没有则返回空数组 */
function pickMultiChoice(values: string[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    const t = (v || '').trim();
    if (!t) continue;
    if (t === '不限' || t === '不限制' || t === '无') continue;
    out.push(t);
  }
  return out;
}

/** 一键应用全部筛选（尽力而为，总超时 20s 防卡死） */
export async function applyAllFilters(config: BossFilterConfig): Promise<FilterSignal[]> {
  const signals: FilterSignal[] = [];

  // 前置：等待列表页/筛选栏加载（最多 3s）。等不到说明页面可能还在加载或不在列表页，
  // 直接降级返回（不阻塞任务，结果正确性由 D1 + 硬校验兜底）。
  const barReady = await waitForSelector<HTMLElement>(SEL_EXT.listReadySelector, 3000, {
    predicate: (el) => isVisible(el, { requireBox: false }),
  });
  if (!barReady && !findFilterBar()) {
    return [{ ok: false, target: 'bar', detail: '未找到筛选栏（页面可能未加载完成或不在列表页）' }];
  }

  const tasks: Promise<FilterSignal>[] = [];
  if (config.identityType) {
    tasks.push(applyJobTypeFilter(config.identityType));
  }
  if (config.education && config.education.length > 0) {
    tasks.push(applyEducationFilter(config.education));
  }
  if (config.cities && config.cities.length > 0) {
    tasks.push(applyCityFilter(config.cities));
  }
  // 兼职模式专属：结算方式 + 兼职时间。仅当 identityType===parttime 时下发，
  // 全职/实习下 BOSS 不显示这两个入口，下发只会浪费 round-trip 且大概率找不到触发按钮。
  if (config.identityType === 'parttime') {
    if (config.parttimePayment && config.parttimePayment.length > 0) {
      tasks.push(applyParttimePaymentFilter(config.parttimePayment));
    }
    if (config.parttimeTime && config.parttimeTime.length > 0) {
      tasks.push(applyParttimeTimeFilter(config.parttimeTime));
    }
  }
  if (tasks.length === 0) return signals;

  // 总超时 20s：任一筛选步骤异常卡住（如城市模态弹窗点不动）时放弃本轮筛选，
  // 返回已完成的结果，避免 CS 命令长期占用。
  const result = await Promise.race([
    Promise.all(tasks),
    new Promise<FilterSignal[]>((resolve) =>
      setTimeout(() => resolve([{ ok: false, target: 'timeout', detail: '页面筛选整体超时（>20s），已放弃本轮' }]), 20000),
    ),
  ]);
  return result;
}

/**
 * 尝试展开「更多」下拉分区列表，以便 listJobSectionTabs 扫描到隐藏分区。
 * BOSS 的期望职位 tab 过多时会收进「更多」下拉（.expect-select-filter has-dropdown
 * → ul.dropdown-expect-list li.expect-item），不展开则这些分区对 N11 不可见，
 * 导致误判"无更多分区"提前结束任务。
 * 返回是否执行了展开操作（调用方需在扫描后关闭）。
 */
export async function expandMoreSections(): Promise<boolean> {
  const dropdown = document.querySelector<HTMLElement>(SEL_EXT.moreSectionDropdown);
  // 下拉已可见：无需展开
  if (dropdown && isVisible(dropdown, { requireBox: false })) return false;

  // 找「更多」触发按钮：在 .expect-select-filter 容器内文本为"更多"的元素
  const moreContainer = document.querySelector<HTMLElement>(SEL_EXT.moreSectionContainer);
  const moreBtn =
    (moreContainer && findInteractiveByText(['更多'], moreContainer)) ??
    findInteractiveByText(['更多'], document);
  if (!moreBtn) return false;

  clickWithPointerEvents(moreBtn);
  // 等下拉渲染
  await sleep(350);
  return true;
}

/** 关闭「更多」下拉（若之前展开过）。 */
export async function collapseMoreSections(): Promise<void> {
  const dropdown = document.querySelector<HTMLElement>(SEL_EXT.moreSectionDropdown);
  if (!dropdown || !isVisible(dropdown, { requireBox: false })) return;

  const moreContainer = document.querySelector<HTMLElement>(SEL_EXT.moreSectionContainer);
  const moreBtn =
    (moreContainer && findInteractiveByText(['更多'], moreContainer)) ??
    findInteractiveByText(['更多'], document);
  if (moreBtn) {
    clickWithPointerEvents(moreBtn);
    await sleep(200);
  } else {
    // 找不到按钮时按 ESC 兜底
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(200);
  }
}

/** 判断文本是否为筛选栏关键词，避免把城市/经验/学历等误判为分区子分类 */
function isFilterKeyword(text: string): boolean {
  const keywords = [
    '城市', '工作城市', '所在城市', '工作地点', '地点',
    '经验', '工作经验', '工作年限',
    '学历', '学历要求',
    '公司', '公司规模', '融资', '融资阶段',
    // ⚠️ 只能放"职位类型"，绝不能放裸的"职位"：isFilterKeyword 是 includes 子串匹配，
    // 裸"职位"会把「推荐职位」「期望职位」以及任何名字带"职位"的求职意向 tab 一并吃掉，
    // 导致 N11 扫不到可切换分区（2026-08-15 修复）。
    '行业', '职位类型',
    '薪资', '月薪', '年薪',
    '全职', '兼职', '实习',
    '筛选', '更多筛选', '重置', '确定', '完成', '确认',
    // 兼职模式专属：结算方式 / 兼职时间（仅在兼职筛选里出现，需排除）
    '结算方式', '支付方式', '薪酬结算',
    '兼职时间', '工作时间', '上班时间',
  ];
  return keywords.some((kw) => text.includes(kw));
}

/**
 * 分区 tab 候选选择器：只认**可点的叶子节点**。
 *
 * ⚠️ 刻意不含 `div`。真实 BOSS 页面里 div 全是布局容器，而 `readText` 走的是
 * innerText/textContent（含整棵子树）。把 div 纳入候选会让整条 tab 条被拼成一个
 * 假 tab——例如 `.expect-position-list` 被读成「大模型算法\n AI产品经理\n 数据挖掘」。
 * 这个假 tab 页面上根本点不到，一旦被 N11 当成"下一个分区"就会切换失败，
 * 直接导致"推荐流耗尽后切不到别的求职意向"（2026-08-15 修复）。
 */
const SECTION_TAB_SELECTOR = 'a, button, li, span, [role="tab"], [role="button"]';

/**
 * 判断候选是否为「容器型」节点（不是 tab 本体）：
 *   ① innerText 含换行 → 由跨块级子元素拼接而来，必然是容器；
 *   ② 内部还包含其它候选 → 取更内层那个才是真 tab。
 */
function isContainerLike(el: HTMLElement, candidates: HTMLElement[]): boolean {
  if (/\n/.test(readText(el))) return true;
  return candidates.some((c) => c !== el && el.contains(c));
}

/**
 * 扫描当前页面顶部那排「求职意向分类」tab（每个用户不同，没有任何叫"期望职位"的固定按钮）。
 * 这些 tab 就是用户要逐个遍历投递的分区；当前激活的 tab 由 selected 态识别。
 *
 * ⚠️ 不写死任何分区名、不区分"主/子分类"——页面上有什么 tab 就收集什么，
 * 全部视为平级分区，逐个遍历即可。
 *
 * 返回的每一项都必须是**页面上真实存在、findSectionTab 点得到**的文字，否则
 * N11 会拿着点不到的假标签反复切换失败。因此这里做三层降噪：
 *   ① 优先在真机校准过的 tab 容器内取候选（SEL_EXT.tagBar = .expect-list，2026-08-20 真机确认），
 *      命中准、噪声少；容器找不到才整页兜底；
 *   ② 剔除容器型节点（见 isContainerLike）；
 *   ③ 剔除岗位列表 / 右侧详情面板内部的元素（`li.job-card-box` 的岗位名会被
 *      误当成 tab）与筛选器关键词（城市/经验/学历…）。
 */
export function listJobSectionTabs(): { sections: string[]; current?: string } {
  const listEl = queryOne(SEL_EXT.jobListContainer);
  const detailEl = queryOne(SEL_EXT.jobDetailContainer);
  const listRect = listEl?.getBoundingClientRect();
  // 分区 tab 扫描范围：列表上方及列表顶部 200px 以内（tab 条通常在列表容器内或正上方）
  const areaBottom = listRect ? listRect.top + 200 : window.innerHeight * 0.45;

  // ---- ① 优先在已知 tab 容器内取候选，容器缺失时整页兜底
  const barRoots = Array.from(
    document.querySelectorAll<HTMLElement>(SEL_EXT.tagBar),
  ).filter((el) => isVisible(el, { requireBox: false }));

  const raw: HTMLElement[] = [];
  for (const root of barRoots) {
    raw.push(...Array.from(root.querySelectorAll<HTMLElement>(SECTION_TAB_SELECTOR)));
  }
  // 「更多」下拉分区项（与顶部 tab 平级，N11 需遍历，否则漏切）：
  // ul.dropdown-expect-list 内的 li.expect-item 独立于 tagBar 容器，须显式纳入扫描。
  const dropdownItems = document.querySelectorAll<HTMLElement>('ul.dropdown-expect-list li.expect-item');
  for (const d of Array.from(dropdownItems)) {
    if (isVisible(d, { requireBox: false })) raw.push(d);
  }

  const scoped = raw.length > 0;
  if (!scoped) {
    // 整页兜底：排除两类干扰项
    //  - 顶部一级导航频道（首页/职位/校园/海外）→ .nav / .header-nav-group
    //  - 筛选条件（薪资 / 学历 / 城市…）→ .c-filter-condition
    // 它们不是期望职位分区，不应被遍历/投递（实测 2026-08-20 真机确认）。
    const all = Array.from(document.querySelectorAll<HTMLElement>(SECTION_TAB_SELECTOR));
    raw.push(
      ...all.filter(
        (el) =>
          !el.closest(SEL_EXT.navMenuContainer) &&
          !el.closest(SEL_EXT.filterConditionContainer),
      ),
    );
  }

  // ---- ③ 岗位卡片与详情面板里的文字不是分区 tab
  const inNoise = (el: HTMLElement) =>
    (listEl !== null && listEl.contains(el)) || (detailEl !== null && detailEl.contains(el));

  const visible = raw.filter((el) => isVisible(el, { requireBox: false }) && !inNoise(el));
  // ---- ② 只留叶子 tab
  const leaves = visible.filter((el) => !isContainerLike(el, visible));

  const sections = new Set<string>();
  const sectionEls: { text: string; el: HTMLElement }[] = [];

  for (const el of leaves) {
    const txt = readText(el).trim();
    if (!txt || txt.length < 1 || txt.length > 20) continue;
    // 排除筛选器关键词（城市/经验/学历/薪资…），它们不是分区 tab
    if (isFilterKeyword(txt)) continue;
    // 整页兜底模式下用几何位置约束，避免把页脚/侧栏文字当 tab；
    // 容器内模式已足够精准，不再限制区域（tab 条可能是 sticky 定位）。
    if (!scoped) {
      const rect = el.getBoundingClientRect();
      if (rect.top < 0 || rect.top > areaBottom) continue;
    }
    sections.add(txt);
    sectionEls.push({ text: txt, el });
  }

  // 当前激活标签：选中态的元素（取 DOM 中第一个命中的）。
  // 说明：真实 BOSS 页面里「求职意向 tab」（如 .expect-position-list 里的
  // 大模型算法/AI产品经理）通常排在「推荐/最新」这类排序开关之前，按 DOM 顺序取
  // 第一个 active 即命中求职意向主 tab，符合分区切换的语义。此判定纯看选中态，
  // 不写死任何分区名，对任意自定义标签文字都成立。
  let current: string | undefined;
  const active = sectionEls.find((s) => isElementSelected(s.el));
  if (active) current = active.text;

  return { sections: Array.from(sections).slice(0, 20), current };
}

/**
 * 把元素/标签文字归一化：去首尾空白 + 折叠内部空白，便于"语义相等"匹配。
 * 视觉模型返回的 label 可能带前后空格、或不经意含全角空格，先归一化再比，避免漏点。
 */
function normalizeWs(s: string): string {
  return (s || '').replace(/\s+/g, ' ').trim();
}

/**
 * 定位分区标签（推荐职位 / 期望职位 / 子分类如互联网产品 / 用户自定义求职方向）。
 * 分区标签是页面级导航，常与筛选栏(城市/经验/学历)不在同一容器，故定位策略分多层：
 *   ① 先在当前筛选栏内找（快路径）；
 *   ② 整页兜底，优先精确文本匹配（归一化空白后）；
 *   ③ 双向包含匹配（label∈元素 或 元素∈label，带长度容差），兼容「期望职位（99+）」「推荐职位·热招」
 *      以及视觉模型把标签外多余文字一并带出的情况；
 *   ④ 主分区关键词兜底：按「推荐职位」「期望职位」找最短文本元素；
 *   ⑤ 子分类兜底：整页找文本相等的元素。
 * 这套匹配能覆盖"每个用户标签文字都不同"的场景——视觉模型读出什么文字，这里就照着点。
 */
function findSectionTab(label: string): HTMLElement | null {
  const norm = normalizeWs(label);
  if (!norm) return null;

  const bar = findFilterBar();
  if (bar) {
    const inBar = findInteractiveByText([norm], bar.el);
    if (inBar) return inBar;
  }
  const all = Array.from(
    document.querySelectorAll<HTMLElement>(
      'button, a, li, span, [role="tab"], [role="button"]',
    ),
  );
  const visible = all.filter((el) => isVisible(el, { requireBox: false }));
  const normText = (el: HTMLElement) => normalizeWs(readText(el));

  // 1) 归一化精确匹配
  const exact = visible.find((el) => normText(el) === norm);
  if (exact) return exact;

  // 2) 双向包含匹配（label∈元素 或 元素∈label），长度容差放宽到 ±8，
  //    兼容徽标/后缀（「期望职位（99+）」）以及视觉多带回的上下文文字。
  const contains = visible.find((el) => {
    const t = normText(el);
    if (!t) return false;
    return (t.includes(norm) || norm.includes(t)) && Math.abs(t.length - norm.length) <= 8;
  });
  if (contains) return contains;

  // 3) 兜底：整页找归一化后文本相等的元素（平级分区 tab，无后缀时直击）
  // 注意：这里不预设任何"主分区/期望职位"关键词——label 来自真实页面扫描或视觉识别，
  // 照着点即可，每个用户的 tab 名字都不同。
  return visible.find((el) => normText(el) === norm) ?? null;
}

/**
 * 切换到指定岗位分区标签（推荐职位 / 期望职位）。
 * 工作流不再用关键词拼 URL 搜索，而是在主页内用分区标签切换来覆盖不同列表。
 * best-effort：找不到对应标签、或点击后页面未刷新时返回 false（由编排器决定降级策略）。
 *
 * 关键修复：
 *   - 定位范围从「仅筛选栏」放宽到「整页兜底」，覆盖分区标签与筛选栏不同容器的情况；
 *   - 点击后 BOSS 会重渲染标签栏与列表，因此检测阶段每轮重新定位元素，避免比对
 *     已脱离 DOM 的游离引用导致永久判定「未切换」；
 *   - 列表变化检测要求 afterSnapshot 非空且不同于切换前，排除加载中的空列表误判。
 */
export async function switchJobSection(label: string): Promise<boolean> {
  // 已经在目标分区，无需切换
  const first = findSectionTab(label);
  if (!first) {
    return false;
  }
  if (isElementSelected(first)) {
    return true;
  }

  const attempt = async (): Promise<boolean> => {
    const trigger = findSectionTab(label);
    if (!trigger) return false;
    // 记录切换前列表内容，用于检测切换是否真正生效（列表刷新）
    const listEl = queryOne(SEL_EXT.jobListContainer);
    const beforeSnapshot = listEl ? readText(listEl) : '';

    clickWithPointerEvents(trigger);
    // 等待标签选中态或列表内容变化，最多 5s（BOSS 列表异步刷新）。
    // 每轮重新定位元素，应对点击后的重渲染（旧节点会被替换为新节点）。
    for (let i = 0; i < 20; i++) {
      await sleep(250);
      const cur = findSectionTab(label);
      if (cur && isElementSelected(cur)) {
        return true;
      }
      const container = queryOne(SEL_EXT.jobListContainer);
      if (container) {
        const after = readText(container);
        if (after && after !== beforeSnapshot) {
          return true;
        }
      }
    }
    return false;
  };

  if (await attempt()) return true;

  // 首次点击未生效：标签可能因异步加载未就绪，重定位并重试一次
  const again = findSectionTab(label);
  if (!again) {
    return false;
  }
  if (isElementSelected(again)) {
    return true;
  }
  return attempt();
}

// 导出内部函数仅用于单元测试
export const __test__ = {
  findInteractiveByText,
  findOptionInPanel,
  isElementSelected,
  findFilterBar,
  findSectionTab,
  listJobSectionTabs,
  switchJobSection,
  FILTER_LABELS,
  IDENTITY_LABELS,
};
