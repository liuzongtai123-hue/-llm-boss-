// ============================================================================
// 真机选择器校准（阶段 5 验收的"自动反推"补强 · v2）
//
// 设计原则（严格遵守铁律·约束 3：选择器只能写在 selectors.ts）：
//   本文件**不出现任何裸选择器字面量**，所有"候选选择器"都是运行时
//   从真实 DOM 反推出来的（基于「已在真实报告里验证命中」的锚点 + 文本/
//   结构特征）。输出的只是字符串，不写入 selectors.ts。
//
// v2 关键修正（基于 2026-08-11 真实诊断报告 + 卡片结构样本）：
//   原 v1 的锚点 ANCHOR_CARD = SEL.jobCard('.job-card-wrapper') 在真实页面
//   命中 0 —— 即 TECH_STACK 8.1 的 CORE 选择器与真实 BOSS DOM 对不上。
//   2026-08-11 列表页卡片结构导出后，CORE/EXT 选择器已精确重写：
//     jobCard     → .card-area          ✅
//     jobName     → a.job-name          ✅
//     jobSalary   → .job-salary         ✅
//     companyName → .boss-name          ✅
//     bossInfo    → a.boss-info         ✅
//     bossActive  → .boss-online-icon   ✅
//     jobArea     → .company-location   ✅
//     jobLink     → a.job-name          ✅
//   反推器仅在上述选择器失效时才介入，基于已验证锚点反推候选。
//
// 三个反推手法：
//   1. 容器反推：用已验证锚点求最低公共祖先 / 卡片容器 → 父容器 class。
//   2. 文本反推：按可见文案（活跃词 / 标签名 / 对方名）定位最小元素。
//   3. 通配扫描：扫全页 class 命中关键词（filter / expect）→ [class*="..."] 兜底。
//
// 候选一律输出「稳定通配」写法：动态后缀（hash/数字）改写为 [class*="前缀"]，
// 纯语义词保留 .class，并标注 stable=likely / maybe。
// ============================================================================
import { SEL, SEL_EXT } from './selectors';
import { queryAll, isVisible, readText } from './dom-utils';

export type StableLevel = 'likely' | 'maybe' | 'unknown';

export interface CalibRow {
  key: string;
  group: 'CORE' | 'EXT';
  /** checkSelectors 观察到的命中数 */
  hits: number;
  status: 'ok' | 'missing';
  /** 反推出的候选选择器（命中则复述当前值） */
  candidate?: string;
  stable?: StableLevel;
  /** 一句话说明推导依据 */
  why?: string;
  /** 当前所在页面类型 */
  page?: string;
}

/* --- 已验证命中的锚点（仅引用 selectors.ts，不写裸字面量） ------------ */
const A_JOB_NAME = SEL_EXT.jobName;
const A_LIST = SEL_EXT.jobListContainer;

/** 真实页面上本就为 0 的检测/噪声选择器，永不报缺失 */
const EXPECTED_ZERO = new Set(['riskSlider', 'noiseRegions']);

/* --- 工具：把元素变成稳定候选选择器 ----------------------------------- */
// 动态后缀判定：以 _ 或 - 连接、长度≥4、且「含数字」的字母数字串
// （BOSS 的随机 hash 形如 real-card_x9f2 / job_abc123，首位可能是 x 等非 a-f 字符）。
// 注意：纯语义词（container / wrapper）不以「分隔符+数字」结尾，不会被误判。
const DYN_SUFFIX = /[_-](?=[\da-z]*\d)[\da-z]{4,}$/i;

function candidateFor(el: Element): { sel: string; stable: StableLevel } | null {
  const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean);
  if (cls.length === 0) return null;
  const token = cls[0];
  const base = token.replace(DYN_SUFFIX, '') || token;
  const dynamic = DYN_SUFFIX.test(token);
  if (dynamic && base.length >= 3) {
    return { sel: '[class*="' + base + '"]', stable: 'maybe' };
  }
  return { sel: '.' + token, stable: 'likely' };
}

/* --- 工具：最低公共祖先 ------------------------------------------------- */
function lowestCommonAncestor(els: Element[]): Element | null {
  if (els.length === 0) return null;
  if (els.length === 1) return els[0].parentElement;
  const pathToRoot = (e: Element): Element[] => {
    const out: Element[] = [];
    let cur: Element | null = e;
    while (cur) {
      out.push(cur);
      cur = cur.parentElement;
    }
    return out;
  };
  const paths = els.map(pathToRoot);
  const first = paths[0];
  for (let i = 0; i < first.length; i += 1) {
    const node = first[i];
    if (paths.every((p) => p.includes(node))) return node;
  }
  return null;
}

/** 首张卡片：包含恰好 1 个 .job-name、且其父容器包含 >1 个 .job-name 的元素 */
function firstCard(): Element | null {
  const names = queryAll(A_JOB_NAME);
  if (names.length === 0) return null;
  const first = names[0];
  if (names.length >= 2) {
    // 多卡片：找到「仅含 1 个 job-name 且父容器含 >1 个」的边界，即为卡片
    let cur: Element | null = first;
    while (cur) {
      const parent: Element | null = cur.parentElement;
      if (!parent) return cur;
      if (queryAll(A_JOB_NAME, parent).length > 1) return cur;
      cur = parent;
    }
    return cur;
  }
  // 单卡片：优先取带 card 类名的祖先；否则取「列表容器」含 job-name 的直接子；
  // 兜底：job-name 上溯 2 层
  const cardByClass = (() => {
    let cur: Element | null = first;
    while (cur) {
      const cls = typeof cur.className === 'string' ? cur.className.toLowerCase() : '';
      if (cls.split(/\s+/).some((c) => c.includes('card'))) return cur;
      cur = cur.parentElement;
    }
    return null;
  })();
  if (cardByClass) return cardByClass;
  let c: Element | null = first;
  while (c) {
    const cls = typeof c.className === 'string' ? c.className.toLowerCase() : '';
    if (/list|container|result|box|wrap|board/.test(cls)) {
      const child = Array.from(c.children).find((ch) => ch.contains(first));
      return (child as Element | undefined) ?? c;
    }
    c = c.parentElement;
  }
  let r: Element | null = first;
  for (let i = 0; i < 2 && r; i += 1) r = r.parentElement;
  return r ?? first;
}

/* --- 工具：文本特征定位（返回最深命中后代） --------------------------- */
const ACTIVE_WORDS = ['活跃', '在线', '刚刚', '今日', '昨日', '本周', '刚刚上线'];
const SELF_WORDS = ['self', 'myself', 'my', 'mine', 'me', 'right', 'own'];

function deepestDescendantByText(roots: Element[], words: string[]): Element | null {
  const hit = (el: Element) => {
    const txt = (el.textContent || '').trim();
    return words.some((w) => txt.includes(w));
  };
  for (const root of roots) {
    if (!hit(root)) continue;
    let cur: Element = root;
    for (;;) {
      const next = Array.from(cur.children).find((c) => hit(c as Element)) as Element | undefined;
      if (!next) break;
      cur = next;
    }
    return cur;
  }
  return null;
}

function findElementByClassNameWords(roots: Element[], words: string[]): Element | null {
  for (const root of roots) {
    const stack: Element[] = [root];
    while (stack.length) {
      const el = stack.pop()!;
      const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
      if (cls && words.some((w) => cls.split(/\s+/).some((c) => c.includes(w)))) return el;
      for (const child of Array.from(el.children)) stack.push(child as Element);
    }
  }
  return null;
}

/* --- 工具：通配扫描（按关键词扫全页 class） --------------------------- */
function scanClassByKeyword(keyword: string, limit = 3): { sel: string; stable: StableLevel; count: number }[] {
  const seen = new Map<string, number>();
  const walk = (root: Element) => {
    const cls = typeof root.className === 'string' ? root.className.trim().split(/\s+/) : [];
    for (const c of cls) {
      if (c.includes(keyword)) seen.set(c, (seen.get(c) ?? 0) + 1);
    }
    for (const child of Array.from(root.children)) walk(child as Element);
  };
  walk(document.body);
  return Array.from(seen.entries())
    .map(([cls, count]) => {
      const base = cls.replace(DYN_SUFFIX, '') || cls;
      const dynamic = DYN_SUFFIX.test(cls);
      const sel = dynamic && base.length >= 3 ? '[class*="' + base + '"]' : '.' + cls;
      return { sel, stable: (dynamic ? 'maybe' : 'likely') as StableLevel, count };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

/* --- 各字段反推器（CORE + EXT，全部基于已验证锚点） ------------------ */
function inferJobCard(): string | undefined {
  const c = firstCard();
  const r = c ? candidateFor(c) : null;
  return r ? r.sel : undefined;
}

function inferJobArea(): string | undefined {
  const c = firstCard();
  if (!c) return undefined;
  // 在卡片子孙里找（不含卡片自身，避免 .card-area 误命中）
  const el = findElementByClassNameWords(Array.from(c.children) as Element[], ['area', 'location', 'city']);
  if (el && el !== c) {
    const r = candidateFor(el);
    return r ? r.sel : undefined;
  }
  return undefined;
}

function inferJobSalary(): string | undefined {
  const c = firstCard();
  if (!c) return undefined;
  const el = findElementByClassNameWords([c], ['salary']);
  const r = el ? candidateFor(el) : null;
  return r ? r.sel : undefined;
}

function inferCompanyName(): string | undefined {
  const c = firstCard();
  if (!c) return undefined;
  // 优先精确匹配 company-name / boss-name（真实页面公司名在 .boss-name），
  // 再退化到含 company 的（避开 company-location）
  const exact = findElementByClassNameWords(Array.from(c.children) as Element[], ['company-name', 'boss-name']);
  const el = (exact && exact !== c) ? exact : findElementByClassNameWords(Array.from(c.children) as Element[], ['company']);
  if (el && el !== c) {
    const r = candidateFor(el);
    return r ? r.sel : undefined;
  }
  return undefined;
}

function inferStartChatBtn(): string | undefined {
  const c = firstCard();
  if (!c) return undefined;
  const CHAT_TXT = ['沟通', '立即', '聊'];
  const hit = (s: string) => CHAT_TXT.some((w) => s.includes(w));
  const btns = queryAll('button', c);
  for (const b of btns) {
    if (hit((b.textContent || '').trim())) {
      const r = candidateFor(b);
      return r ? r.sel : undefined;
    }
  }
  // 也可能是 <a> 形式的沟通入口
  const as = queryAll('a', c);
  for (const a of as) {
    if (hit((a.textContent || '').trim())) {
      const r = candidateFor(a);
      return r && r.sel.startsWith('[') ? r.sel : r ? 'a' + r.sel : undefined;
    }
  }
  const el = findElementByClassNameWords(Array.from(c.children) as Element[], ['startchat', 'chat', 'btn']);
  const r = el ? candidateFor(el) : null;
  return r ? r.sel : undefined;
}

function inferFilterBar(): string | undefined {
  const list = queryAll(A_LIST)[0];
  if (!list) return undefined;
  let cur: Element | null = list;
  while (cur) {
    const cls = (typeof cur.className === 'string' ? cur.className : '').toLowerCase();
    if (/filter|screen|condition|search|nav/.test(cls)) {
      const r = candidateFor(cur);
      return r ? r.sel : undefined;
    }
    cur = cur.parentElement;
  }
  return scanClassByKeyword('filter')[0]?.sel;
}

function inferJobLink(): string | undefined {
  const c = firstCard();
  if (!c) return undefined;
  const a = queryAll('a', c)[0];
  if (a) {
    const cls = (typeof a.className === 'string' ? a.className : '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const token = cls[0];
    if (token) {
      const base = token.replace(DYN_SUFFIX, '') || token;
      const dynamic = DYN_SUFFIX.test(token);
      const sel = dynamic && base.length >= 3 ? '[class*="' + base + '"]' : '.' + token;
      return 'a' + sel; // 锚点：保留 a 标签前缀
    }
    return 'a';
  }
  const el = findElementByClassNameWords(Array.from(c.children) as Element[], ['link', 'job-card']);
  const r = el ? candidateFor(el) : null;
  return r ? r.sel : undefined;
}

function inferJobListContainer(): string | undefined {
  const names = queryAll(A_JOB_NAME);
  if (names.length === 0) return undefined;
  const lca = lowestCommonAncestor(names);
  const el = lca ?? names[0].parentElement;
  const r = el ? candidateFor(el) : null;
  return r ? r.sel : undefined;
}

function inferBossActive(): string | undefined {
  const c = firstCard();
  if (!c) return undefined;
  const el = deepestDescendantByText([c], ACTIVE_WORDS);
  const el2 = el ?? findElementByClassNameWords([c], ['time', 'active', 'online', 'tag']);
  const r = el2 ? candidateFor(el2) : null;
  return r ? r.sel : undefined;
}

function inferTagBar(): string | undefined {
  const list = queryAll(A_LIST)[0];
  if (!list) return undefined;
  let cur: Element | null = list;
  let depth = 0;
  while (cur && depth < 8) {
    const cls = (typeof cur.className === 'string' ? cur.className : '').toLowerCase();
    if (/expect|menu|tab|recommend|nav/.test(cls)) {
      const r = candidateFor(cur);
      return r ? r.sel : undefined;
    }
    cur = cur.parentElement;
    depth += 1;
  }
  return scanClassByKeyword('expect')[0]?.sel ?? scanClassByKeyword('tab')[0]?.sel;
}

function inferTagItem(): string | undefined {
  const bar = inferTagBar();
  if (!bar) return undefined;
  const barEl = queryAll(bar)[0];
  if (!barEl) return undefined;
  const child = Array.from(barEl.children)[0];
  if (!child) return undefined;
  const r = candidateFor(child);
  return r ? r.sel : undefined;
}

function inferJobTitle(): string | undefined {
  const c = firstCard();
  if (!c) return undefined;
  const el = findElementByClassNameWords([c], ['title', 'name']);
  const r = el ? candidateFor(el) : null;
  return r ? r.sel : undefined;
}

function inferJdText(): string | undefined {
  const c = firstCard();
  if (!c) return undefined;
  const el = findElementByClassNameWords([c], ['text', 'detail', 'desc', 'sec']);
  const r = el ? candidateFor(el) : null;
  return r ? r.sel : undefined;
}

function inferChatMessageList(): string | undefined {
  const send = queryAll(SEL.sendButton)[0] ?? queryAll(SEL.chatInput)[0];
  let cur: Element | null = send ?? null;
  let depth = 0;
  while (cur && depth < 14) {
    if (Array.from(cur.children).length > 3) {
      const r = candidateFor(cur);
      if (r) return r.sel;
    }
    cur = cur.parentElement;
    depth += 1;
  }
  return undefined;
}

function inferChatMyMessage(): string | undefined {
  const send = queryAll(SEL.sendButton)[0] ?? queryAll(SEL.chatInput)[0];
  let cur: Element | null = send ?? null;
  let depth = 0;
  let container: Element | null = null;
  while (cur && depth < 14) {
    if (Array.from(cur.children).length > 3) {
      container = cur;
      break;
    }
    cur = cur.parentElement;
    depth += 1;
  }
  if (container) {
    const el = findElementByClassNameWords([container], SELF_WORDS);
    const r = el ? candidateFor(el) : null;
    if (r) return r.sel;
  }
  return undefined;
}

function inferChatPeerName(): string | undefined {
  const send = queryAll(SEL.sendButton)[0] ?? queryAll(SEL.chatInput)[0];
  let cur: Element | null = send ?? null;
  let depth = 0;
  while (cur && depth < 10) {
    const el = findElementByClassNameWords([cur], ['name', 'title', 'peer']);
    if (el) {
      const r = candidateFor(el);
      if (r) return r.sel;
    }
    cur = cur.parentElement;
    depth += 1;
  }
  return undefined;
}

/* --- 反推器登记表（CORE + EXT） --------------------------------------- */
const INFERERS: Record<string, () => string | undefined> = {
  jobCard: inferJobCard,
  jobArea: inferJobArea,
  jobSalary: inferJobSalary,
  companyName: inferCompanyName,
  startChatBtn: inferStartChatBtn,
  filterBar: inferFilterBar,
  jobLink: inferJobLink,
  jobListContainer: inferJobListContainer,
  bossActive: inferBossActive,
  tagBar: inferTagBar,
  tagItem: inferTagItem,
  jobTitle: inferJobTitle,
  jdText: inferJdText,
  jobDetailSalary: inferJobSalary,
  jobDetailArea: inferJobArea,
  companyInfo: inferCompanyName,
  chatMessageList: inferChatMessageList,
  chatMyMessage: inferChatMyMessage,
  chatPeerName: inferChatPeerName,
};

/* --- 按页面类型挑出需要校准的 key ------------------------------------- */
type PageType = 'list' | 'detail' | 'chat';
const LIST_KEYS = [
  'jobCard', 'jobArea', 'jobSalary', 'companyName', 'startChatBtn', 'filterBar', 'jobLink',
  'jobListContainer', 'bossActive', 'tagBar', 'tagItem',
];
const DETAIL_KEYS = [
  'jobCard', 'jobArea', 'jobSalary', 'companyName', 'startChatBtn',
  'jdText', 'jobTitle', 'jobDetailSalary', 'jobDetailArea', 'companyInfo',
];
const CHAT_KEYS = ['chatInput', 'sendButton', 'chatMessageList', 'chatMyMessage', 'chatPeerName'];

export interface CalibReport {
  pageType: PageType;
  rows: CalibRow[];
  /** 可直接复制进 selectors.ts 的修正片段 */
  patch: string;
}

export function calibrate(): CalibReport {
  const hits = new Map<string, number>();
  const allSelectors = [
    ...Object.entries(SEL).map(([key, value]) => ({ key, value })),
    ...Object.entries(SEL_EXT).map(([key, value]) => ({ key, value })),
  ];
  for (const { key, value } of allSelectors) {
    try {
      hits.set(key, document.querySelectorAll(value).length);
    } catch {
      hits.set(key, 0);
    }
  }

  const listHits = queryAll(A_LIST).length;
  const onChat = queryAll(SEL.chatInput).length > 0 || queryAll(SEL.sendButton).length > 0;
  const pageType: PageType = onChat ? 'chat' : listHits > 0 ? 'list' : 'detail';
  const keys = pageType === 'chat' ? CHAT_KEYS : pageType === 'detail' ? DETAIL_KEYS : LIST_KEYS;

  const rows: CalibRow[] = [];
  const patches: string[] = [];
  for (const key of keys) {
    if (EXPECTED_ZERO.has(key)) continue;
    const n = hits.get(key) ?? 0;
    const group: 'CORE' | 'EXT' = key in SEL ? 'CORE' : 'EXT';
    const current = group === 'CORE' ? (SEL as Record<string, string>)[key] : (SEL_EXT as Record<string, string>)[key];
    if (n > 0) {
      rows.push({ key, group, hits: n, status: 'ok', candidate: current, why: '当前选择器已命中，无需改动', page: pageType });
      continue;
    }
    const infer = INFERERS[key];
    const candidate = infer ? infer() : undefined;
    if (candidate) {
      const stable: StableLevel =
        candidate.startsWith('[') ? 'maybe' : DYN_SUFFIX.test(candidate.slice(1)) ? 'maybe' : 'likely';
      rows.push({
        key,
        group,
        hits: 0,
        status: 'missing',
        candidate,
        stable,
        why: '由已验证锚点（.job-name 等）实时反推，请人工核对后采用',
        page: pageType,
      });
      patches.push(`  ${key}: ${JSON.stringify(candidate)},  // 校准候选（${pageType}）`);
    } else {
      rows.push({
        key,
        group,
        hits: 0,
        status: 'missing',
        candidate: undefined,
        stable: 'unknown',
        why: '实时反推未中，请用面板「复制卡片结构」按钮发我该区域 HTML',
        page: pageType,
      });
    }
  }

  const patch =
    `SEL/SEL_EXT 修正片段（人工核对后替换）：\n  ` +
    (patches.length ? patches.join('\n  ') : '（全部已命中，无需修正）');
  return { pageType, rows, patch };
}

/* --- 工具：元素库存树（tag + class，缩进，供人工精确校准） ------------ */
function inventory(el: Element, maxDepth: number, prefix: string): string {
  const cls = (typeof el.className === 'string' ? el.className : '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const clsStr = cls.length ? '.' + cls.join('.') : '';
  const txt = (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24);
  let line = prefix + '<' + el.tagName.toLowerCase() + clsStr + '>';
  if (txt && txt !== clsStr) line += '  «' + txt + '»';
  line += '\n';
  if (prefix.length / 2 >= maxDepth) return line;
  let out = line;
  for (const child of Array.from(el.children)) {
    out += inventory(child as Element, maxDepth, prefix + '  ');
  }
  return out;
}

/* --- 真实结构样本（铁证，供人工精确校准） ----------------------------- */
export function dumpStructure(): string {
  const L: string[] = ['=== BOSS 页面结构样本（精确校准用）==='];
  const card = firstCard();
  if (card) {
    const html = card.outerHTML;
    L.push('【列表/详情页 · 首张卡片 outerHTML（≤5000 字符）】');
    L.push(html.length > 5000 ? html.slice(0, 5000) + '\n…(截断)' : html);
    L.push('');
    L.push('【首张卡片 · 元素库存树（≤6 层，«文本» 为可见文字）】');
    L.push(inventory(card, 6, ''));
  } else {
    L.push('（未找到岗位卡片 .job-name）');
  }
  const list = queryAll(A_LIST)[0];
  if (list) {
    L.push('');
    L.push('【列表容器 · 直接子结构（≤3 层）】');
    L.push(inventory(list, 3, ''));
  }
  // 聊天页左右分栏布局：左侧会话列表 + 右侧对话面板，都在 .chat-container 内。
  // 无论 SEL.sendButton/SEL.chatInput 是否匹配（当前猜测的选择器可能不对），
  // 只要页面有 .chat-container 就无条件深挖，拿到输入框/发送按钮/消息的真实 class。
  const chatContainer = queryAll(SEL_EXT.chatMessageList)[0];
  if (chatContainer) {
    L.push('');
    L.push('【聊天页 · ' + SEL_EXT.chatMessageList + ' 内部结构（≤10 层，含消息 + 输入 + 按钮）】');
    L.push(inventory(chatContainer, 10, ''));
  } else {
    L.push('（未找到 ' + SEL_EXT.chatMessageList + '）');
  }

  // ---- 右侧详情面板 dump（列表页左右分栏 / 独立详情页通用）----
  // BOSS 搜索结果页是左右分栏：左侧 .job-list-container 岗位卡片列表，
  // 右侧是选中岗位的 JD 详情 + 「立即沟通」按钮。
  // 这里 dump 列表容器的父级（能看到左右两栏的兄弟节点结构），
  // 再搜索「立即沟通」按钮并 dump 其上下文。
  if (list) {
    const parent = list.parentElement;
    if (parent && parent !== document.body) {
      L.push('');
      L.push('【列表页 · 列表容器的父级结构（≤3 层，含左右分栏概览）】');
      L.push(inventory(parent, 3, ''));
    }
  }

  // 搜索「立即沟通」按钮（在列表页右侧面板或独立详情页上）
  const allInteractive = document.querySelectorAll('button, a, span, div, [role="button"]');
  let chatBtn: Element | null = null;
  for (const el of Array.from(allInteractive)) {
    const txt = (el.textContent || '').trim();
    if (txt === '立即沟通' || txt === '开始沟通' || txt === '我要沟通') {
      chatBtn = el;
      break;
    }
  }
  if (chatBtn) {
    L.push('');
    L.push('【详情面板 · 沟通按钮上下文（≤6 层）】');
    let cur: Element | null = chatBtn;
    for (let i = 0; i < 4 && cur?.parentElement; i++) cur = cur.parentElement;
    if (cur) L.push(inventory(cur, 6, ''));
  }

  // 尝试匹配现有详情选择器，看哪些命中了右侧面板
  const detailSelMap: Array<{ label: string; sel: string }> = [
    { label: 'jdText', sel: SEL.jdText },
    { label: 'jobTitle', sel: SEL_EXT.jobTitle },
    { label: 'jobDetailSalary', sel: SEL_EXT.jobDetailSalary },
    { label: 'jobDetailArea', sel: SEL_EXT.jobDetailArea },
    { label: 'companyInfo', sel: SEL_EXT.companyInfo },
    { label: 'jdDetailBody', sel: SEL_EXT.jdDetailBody },
    { label: 'startChatBtn', sel: SEL.startChatBtn },
  ];
  const detailHits: string[] = [];
  for (const { label, sel } of detailSelMap) {
    const els = document.querySelectorAll(sel);
    if (els.length > 0) {
      detailHits.push(label + ' → ' + sel + ' (' + els.length + ' 命中)');
    }
  }
  if (detailHits.length > 0) {
    L.push('');
    L.push('【详情面板 · 现有选择器命中情况】');
    L.push(detailHits.join('\n'));
  }

  return L.join('\n');
}

/* --- 分区导航 dump（定位 期望职位/推荐职位 等分区切换控件的真实结构） --- */
// 列出列表上方的"标签/导航类"元素（文字短、在列表之上、非筛选关键词），
// 输出 文字 / 标签 / class / 坐标 / 是否选中，供人工校准 findSectionTab。
const SECTION_FILTER_KEYWORDS = [
  '城市', '地点', '经验', '学历', '薪资', '工资', '规模', '行业', '融资', '人数', '公司',
  '筛选', '排序', '更多', '重置', '清除', '不限', '全部',
];

function looksSelected(el: Element): boolean {
  const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
  if (/(^|\s)(active|selected|cur|choose|picked|current|on|checked)(\s|$)/.test(cls)) return true;
  const aria = (el as HTMLElement).getAttribute?.('aria-selected');
  if (aria === 'true') return true;
  return false;
}

export function dumpSectionNav(): string {
  const L: string[] = ['=== BOSS 分区/导航切换控件结构（校准 findSectionTab 用）==='];
  const list = queryAll(A_LIST)[0];
  const listTop = list ? (list.getBoundingClientRect().top || 0) : window.innerHeight * 0.5;

  // 候选：列表上方区域（top 在列表顶部之上 40px 到 列表顶部 + 120px 之间）的短文本标签元素
  const candidates = Array.from(
    document.querySelectorAll<HTMLElement>(
      'button, a, [role="tab"], [role="button"], li, span, div',
    ),
  ).filter((el) => {
    if (!isVisible(el, { requireBox: false })) return false;
    const txt = readText(el).trim();
    if (txt.length < 1 || txt.length > 14) return false;
    const rect = el.getBoundingClientRect();
    if (rect.top < -20 || rect.top > listTop + 140) return false;
    if (SECTION_FILTER_KEYWORDS.some((k) => txt.includes(k))) return false;
    return true;
  });

  // 去重：同一可见文本只保留最外层（避免命中子节点又命中父节点）
  const seen = new Map<string, Element>();
  for (const el of candidates) {
    const txt = readText(el).trim();
    const prev = seen.get(txt);
    if (!prev || (el.children.length >= (prev.children.length))) seen.set(txt, el);
  }
  const unique = Array.from(seen.values()).sort((a, b) => {
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    return ra.top - rb.top || ra.left - rb.left;
  });

  if (unique.length === 0) {
    L.push('（列表上方未扫描到任何短文本导航/标签元素）');
    L.push('提示：可能分区控件不在列表正上方，或用图标/纯样式区分。请截图页面顶部区域发我。');
  } else {
    L.push(`列表容器顶部 top≈${Math.round(listTop)}px；以下为候选分区/导航控件（按位置排序）：`);
    unique.forEach((el, i) => {
      const rect = el.getBoundingClientRect();
      const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean);
      const clsStr = cls.length ? '.' + cls.slice(0, 3).join('.') : '';
      const sel = looksSelected(el) ? ' ●选中' : '';
      L.push(
        `  [${i + 1}] «${readText(el).trim()}» <${el.tagName.toLowerCase()}${clsStr}> ` +
          `top=${Math.round(rect.top)} left=${Math.round(rect.left)} w=${Math.round(rect.width)} h=${Math.round(rect.height)}${sel}`,
      );
    });
  }

  // 额外：扫描全页含"推荐/期望/职位/分区"关键词的元素（兜底，捕获不在列表上方的分区入口）
  const kwHits = Array.from(
    document.querySelectorAll<HTMLElement>('button, a, li, span, div, [role="tab"], [role="button"]'),
  )
    .filter((el) => isVisible(el, { requireBox: false }) && /(推荐|期望|职位|分区|频道|分类)/.test(readText(el)))
    .slice(0, 15);
  if (kwHits.length > 0) {
    L.push('');
    L.push('【含"推荐/期望/职位/分区"关键词的元素（兜底扫描，可能含分区入口）】');
    kwHits.forEach((el, i) => {
      const rect = el.getBoundingClientRect();
      const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean);
      const clsStr = cls.length ? '.' + cls.slice(0, 3).join('.') : '';
      L.push(
        `  [K${i + 1}] «${readText(el).trim().slice(0, 20)}» <${el.tagName.toLowerCase()}${clsStr}> ` +
          `top=${Math.round(rect.top)} left=${Math.round(rect.left)}`,
      );
    });
  }

  return L.join('\n');
}
