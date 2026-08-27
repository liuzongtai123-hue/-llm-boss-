// ============================================================================
// 真机调试句柄 window.__BOSS_CS__
//
// Content Script 跑在隔离世界，所以要在 DevTools 控制台左上角的
// 「上下文选择器」里切到「BOSS 直聘自动投递助手」才能访问到 __BOSS_CS__。
//
// 这是阶段 5 验收的操作面：选择器命中数、点击序列、输入框填充、异常预检
// 都可以在真实 BOSS 页面上一行命令跑完并看到结果。
// ============================================================================
import { SEL, SEL_EXT, ALL_SELECTORS, NEEDS_CALIBRATION } from './selectors';
import { queryAll, readTextBySelector, scrollOnce, waitForSelector, isVisible } from './dom-utils';
import {
  CLICK_EVENT_SEQUENCE,
  clickWithPointerEvents,
  fillChatInput,
  fillChatInputWithFallback,
  fillWithComposition,
  fillWithKeyboard,
  findChatInput,
  findSendButton,
  isSendButtonEnabled,
  readEditableText,
  clearEditable,
} from './event-utils';
import { precheckAnomalyDetail, collectNoiseElements, hasVisibleRiskSlider } from './anomaly-signal';
import { calibrate, type CalibReport } from './calibration';

export interface SelectorHit {
  key: string;
  group: 'CORE' | 'EXT';
  selector: string;
  count: number;
  visible: number;
  needsCalibration: boolean;
}

/** 逐条统计选择器在当前页面的命中数，用于真机校准 */
export function checkSelectors(): SelectorHit[] {
  const rows = ALL_SELECTORS.map(({ key, group, value }) => {
    const els = queryAll(value);
    return {
      key,
      group,
      selector: value,
      count: els.length,
      visible: els.filter((el) => isVisible(el)).length,
      needsCalibration: NEEDS_CALIBRATION.includes(key),
    };
  });
  // eslint-disable-next-line no-console
  console.table(rows.map(({ key, group, count, visible, needsCalibration }) => ({
    key,
    group,
    命中: count,
    可见: visible,
    待校准: needsCalibration ? '⚠' : '',
  })));
  return rows;
}

export interface ClickSequenceReport {
  expected: string[];
  observed: string[];
  ok: boolean;
}

/**
 * 验证点击事件序列是否完整且有序。
 * 默认在一个临时探针元素上跑，**不会**真的点到页面上的按钮造成跳转。
 */
export function verifyClickSequence(target?: Element): ClickSequenceReport {
  const expected = [...CLICK_EVENT_SEQUENCE];
  const observed: string[] = [];

  const temp = target ?? document.createElement('div');
  const isTemp = !target;
  if (isTemp) document.body.appendChild(temp);

  const handler = (e: Event) => observed.push(e.type);
  for (const t of expected) temp.addEventListener(t, handler, true);

  clickWithPointerEvents(temp);

  for (const t of expected) temp.removeEventListener(t, handler, true);
  if (isTemp) temp.remove();

  const ok = observed.length === expected.length && observed.every((t, i) => t === expected[i]);
  return { expected, observed, ok };
}

export interface FillReport {
  found: boolean;
  method: string;
  ok: boolean;
  textLength: number;
  sendEnabledBefore: boolean;
  sendEnabledAfter: boolean;
  cleared: boolean;
  note: string;
}

/**
 * 在真实聊天页验证输入框填充（验收项 3）。
 * 只填字，**不点发送**，安全。
 */
export async function testFillChatInput(text = '测试文本：这条是插件在验证输入框填充是否生效'): Promise<FillReport> {
  const input = findChatInput();
  if (!input) {
    return {
      found: false,
      method: 'none',
      ok: false,
      textLength: 0,
      sendEnabledBefore: false,
      sendEnabledAfter: false,
      cleared: false,
      note: `没找到输入框（选择器 ${SEL.chatInput}），请确认当前在聊天页`,
    };
  }

  const sendBtn = findSendButton();
  const before = isSendButtonEnabled(sendBtn);
  const res = await fillChatInputWithFallback(input, text);
  const after = isSendButtonEnabled(findSendButton());

  // 自测后把测试文字擦掉，避免污染真实聊天框（只删不选区赋值）
  let cleared = false;
  try {
    cleared = clearEditable(input);
  } catch {
    cleared = false;
  }

  return {
    found: true,
    method: res.method,
    ok: res.ok,
    textLength: readEditableText(input).length,
    sendEnabledBefore: before,
    sendEnabledAfter: after,
    cleared,
    note: res.ok
      ? after
        ? `✅ 文字进去了，发送按钮已变可用${cleared ? '（测试文字已自动清空）' : '（清空失败，请手动删除测试文字）'}`
        : '⚠ 文字进去了但发送按钮仍不可用，检查 sendButton 选择器或 React 是否已同步'
      : `❌ 填充失败：${res.detail ?? '未知原因'}`,
  };
}

export interface AnomalyReport {
  signal: string | null;
  matchedText: string | null;
  matchedBy: string | null;
  excludedRegions: number;
  noisePreview: string[];
  visibleSlider: boolean;
  verdict: string;
}

/** 校准结果打印成表格 + 可复制修正片段 */
export function printCalibration(): CalibReport {
  const report = calibrate();
  // eslint-disable-next-line no-console
  console.table(
    report.rows.map((r) => ({
      key: r.key,
      命中: r.hits,
      状态: r.status === 'ok' ? '✅' : '❌',
      候选: r.candidate ?? '—',
      稳定度: r.stable ?? '—',
      应在页面: r.page ?? '任意',
    })),
  );
  // eslint-disable-next-line no-console
  console.log(report.patch);
  return report;
}

/** 异常预检自测（验收项 4：正常页面必须返回 null） */
export function testPrecheck(): AnomalyReport {
  const d = precheckAnomalyDetail();
  const noise = collectNoiseElements().slice(0, 5).map((el) => {
    const cls = el.className && typeof el.className === 'string' ? `.${el.className.split(/\s+/)[0]}` : '';
    return `${el.tagName.toLowerCase()}${cls}`;
  });
  return {
    signal: d.signal,
    matchedText: d.matchedText,
    matchedBy: d.matchedBy,
    excludedRegions: d.excludedRegions,
    noisePreview: noise,
    visibleSlider: hasVisibleRiskSlider(),
    verdict:
      d.signal === null
        ? '✅ 正常页面，未触发任何疑似信号（底部安全提示 / 轮播已被剔除）'
        : `⚠ 疑似信号：${d.signal}（仅供 D4 参考，CS 不下结论）`,
  };
}

export interface BossCsDebugApi {
  stage: string;
  SEL: typeof SEL;
  SEL_EXT: typeof SEL_EXT;
  help(): void;
  checkSelectors(): SelectorHit[];
  verifyClickSequence(target?: Element): ClickSequenceReport;
  testFillChatInput(text?: string): Promise<FillReport>;
  testPrecheck(): AnomalyReport;
  calibrate(): CalibReport;
  printCalibration(): CalibReport;
  scrollOnce: typeof scrollOnce;
  waitForSelector: typeof waitForSelector;
  readText(sel: string): string;
  raw: {
    fillChatInput: typeof fillChatInput;
    fillWithComposition: typeof fillWithComposition;
    fillWithKeyboard: typeof fillWithKeyboard;
    clickWithPointerEvents: typeof clickWithPointerEvents;
    precheckAnomalyDetail: typeof precheckAnomalyDetail;
  };
}

function help(): void {
  // eslint-disable-next-line no-console
  console.log(
    [
      '【BOSS CS 调试台 · 阶段 5】',
      '  __BOSS_CS__.checkSelectors()        逐条统计选择器命中数（真机校准用）',
      '  __BOSS_CS__.verifyClickSequence()   验证 5 步点击序列完整有序（安全，不点真按钮）',
      '  await __BOSS_CS__.testFillChatInput()  聊天页验证输入框填充（只填字不发送）',
      '  __BOSS_CS__.testPrecheck()          异常预检（正常页面应为 null）',
      '  __BOSS_CS__.printCalibration()     校准待验证选择器（自动反推候选 class，按页面各跑一次）',
      '  await __BOSS_CS__.scrollOnce()      滚一屏并返回客观数据',
      '  __BOSS_CS__.readText(__BOSS_CS__.SEL.jobArea)  读取任意选择器文本',
    ].join('\n'),
  );
}

export function buildDebugApi(): BossCsDebugApi {
  return {
    stage: 'stage-5 · content infrastructure',
    SEL,
    SEL_EXT,
    help,
    checkSelectors,
    verifyClickSequence,
    testFillChatInput,
    testPrecheck,
    calibrate,
    printCalibration,
    scrollOnce,
    waitForSelector,
    readText: (sel: string) => readTextBySelector(sel),
    raw: {
      fillChatInput,
      fillWithComposition,
      fillWithKeyboard,
      clickWithPointerEvents,
      precheckAnomalyDetail,
    },
  };
}
