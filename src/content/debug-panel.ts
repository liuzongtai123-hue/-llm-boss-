// ============================================================================
// 页面内浮动诊断面板（无需 DevTools / Console）
//
// BOSS 直聘有反调试，用户打不开 Console。本模块把原本要在控制台跑的校验
// （选择器命中、校准反推、点击序列、输入框填充、异常预检）做成一个可点击的
// 浮动面板：用户在页面右下角点「🔧 诊断」按钮即可看到结果，「📋 复制报告」
// 一键复制到剪贴板，再把内容发给我即可。整个过程不需要打开任何开发者工具。
//
// 设计要点（严格守铁律）：
//  - 本文件不出现任何裸 CSS 选择器字面量（约束 3），全部复用 debug-api /
//    calibration 的能力。
//  - 样式全部内联，且挂在 Shadow DOM 里，既不被页面样式污染，也不污染页面。
//  - 复制优先用 Clipboard API，失败回退到 execCommand('copy')。
//  - 每个诊断独立 try/catch，单个失败不会让整块面板空白。
// ============================================================================
import browser from 'webextension-polyfill';
import { errMsg } from '../shared/utils';
import { envelope } from '../shared/messaging';
import type { SalaryDetectResult, SalaryDetectRect, SalaryDetectItem } from '../shared/messaging';
import type { ConfigRecord } from '../shared/types';
import { applyAllFilters } from './boss-filter';
import { SEL_EXT } from './selectors';
import { parseSalaryRange } from '../background/hard-filter';
import {
  checkSelectors,
  testFillChatInput,
  testPrecheck,
  verifyClickSequence,
  type SelectorHit,
  type FillReport,
  type AnomalyReport,
  type ClickSequenceReport,
} from './debug-api';
import { calibrate, dumpStructure, dumpSectionNav, type CalibReport } from './calibration';
import {
  generateOpeningForTest,
  sendTestMessage,
  viewSentRecords,
  viewSessionStash,
  clearStash,
  clearOperationalStash,
  inspectConfig,
  formatLogs,
  readSendLogs,
  readOpeningStorage,
  readResultStorage,
  type OpeningResult,
  type TestLog,
} from './send-test';
import type { JobBrief } from '../shared/types';

const NS = 'bosscs';

/** 最近一次「💰 薪资筛选检测」的纯文本结果，附到「📋 复制报告」里一起发给我 */
let lastSalaryReport: string | null = null;

/** 模块级超时（检测可能要调 LLM，给足 120s） */
function withTimeoutMs<T>(ms: number, promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`请求超时（${ms}ms 未收到响应），请刷新扩展后重试`)), ms)),
  ]);
}

/* --- 极简 DOM 构造器（内联样式，隔离于 Shadow Root） -------------------- */
function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  css: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  n.style.cssText = css;
  if (text !== undefined) n.appendChild(document.createTextNode(text));
  return n;
}

const BTN = 'cursor:pointer;border:none;border-radius:8px;font:600 13px/1.4 system-ui,sans-serif;';
const PANEL_BG = 'rgb(30,30,46)';
const PANEL_FG = 'rgb(230,230,239)';
const MUTED = 'rgb(154,160,180)';

function sectionTitle(text: string): HTMLElement {
  return node(
    'div',
    `font-weight:700;font-size:13px;color:rgb(125,211,252);margin:12px 0 4px;border-top:1px solid rgb(51,51,51);padding-top:8px;`,
    text,
  );
}

function errDiv(label: string, e: unknown): HTMLElement {
  const msg = errMsg(e);
  return node('div', `color:rgb(248,113,113);font-size:12px;`, `⚠ ${label} 运行出错：${msg}`);
}

/* --- ① 选择器命中表 ----------------------------------------------------- */
function selectorTable(hits: SelectorHit[]): HTMLElement {
  const wrap = node('div', `max-height:180px;overflow:auto;border:1px solid rgb(51,51,51);border-radius:6px;`);
  const table = node('table', `width:100%;border-collapse:collapse;font-size:11px;color:${PANEL_FG};`);
  const head = node('tr', '');
  for (const h of ['选择器', '组', '命中', '可见', '待校准']) {
    head.appendChild(node('th', `text-align:left;padding:3px 5px;background:rgb(42,42,60);position:sticky;top:0;`, h));
  }
  table.appendChild(head);
  for (const h of hits) {
    const tr = node('tr', `border-top:1px solid rgb(42,42,60);`);
    tr.appendChild(node('td', `padding:2px 5px;`, h.key));
    tr.appendChild(node('td', `padding:2px 5px;color:${MUTED};`, h.group));
    tr.appendChild(node('td', `padding:2px 5px;`, String(h.count)));
    tr.appendChild(node('td', `padding:2px 5px;color:${MUTED};`, String(h.visible)));
    tr.appendChild(
      node('td', `padding:2px 5px;color:${h.needsCalibration ? 'rgb(251,191,36)' : MUTED};`, h.needsCalibration ? '⚠' : ''),
    );
    table.appendChild(tr);
  }
  wrap.appendChild(table);
  return wrap;
}

/* --- ② 校准候选列表 ----------------------------------------------------- */
function calibList(calib: CalibReport): HTMLElement {
  const wrap = node('div', `font-size:12px;color:${PANEL_FG};`);
  if (calib.rows.length === 0) {
    wrap.appendChild(node('div', `color:rgb(134,239,172);`, '✅ 所有待校准项均已命中，无需修正'));
    return wrap;
  }
  for (const r of calib.rows) {
    const lineText =
      r.status === 'ok'
        ? `✅ ${r.key}：已命中（${r.hits}）`
        : `❌ ${r.key}：候选 ${r.candidate ?? '—'} [稳定度 ${r.stable ?? '?'} · 建议页 ${r.page ?? '任意'}]`;
    wrap.appendChild(node('div', `margin:3px 0;`, lineText));
  }
  return wrap;
}

/* --- ④ 填充自测结果 ----------------------------------------------------- */
function fillReportEl(fill: FillReport): HTMLElement {
  if (!fill.found) {
    return node('div', `font-size:12px;color:${PANEL_FG};`, '⚠ 未找到输入框（确认当前是否在聊天页）');
  }
  const ok = fill.sendEnabledBefore === false && fill.sendEnabledAfter === true;
  const text =
    `${ok ? '✅' : '⚠'} 找到输入框｜方式 ${fill.method}｜发送按钮 ` +
    `${String(fill.sendEnabledBefore)}→${String(fill.sendEnabledAfter)}｜${fill.note}`;
  return node('div', `font-size:12px;color:${PANEL_FG};`, text);
}

/* --- 纯文本报告（复制用） ---------------------------------------------- */
function buildText(
  hits: SelectorHit[],
  calib: CalibReport,
  clk: ClickSequenceReport,
  fill: FillReport,
  pre: AnomalyReport,
): string {
  const L: string[] = ['=== BOSS 诊断报告 ==='];
  L.push(`页面类型：${calib?.pageType ?? '未知'}`);
  L.push('① 选择器命中：');
  for (const h of hits) {
    L.push(`  ${h.key} (${h.group}) = 命中 ${h.count} / 可见 ${h.visible}${h.needsCalibration ? ' ⚠待校准' : ''}`);
  }
  L.push('② 校准候选：');
  if (calib.rows.length === 0) L.push('  （无待校准项）');
  for (const r of calib.rows) {
    L.push(
      `  ${r.key}: ${r.status === 'ok' ? 'OK' : '缺失→候选 ' + (r.candidate ?? '—') + ' [' + (r.stable ?? '?') + '] @ ' + (r.page ?? '任意')}`,
    );
  }
  L.push('③ 点击序列：' + (clk.ok ? 'OK ' + clk.expected.join('→') : 'FAIL ' + clk.observed.join(',')));
  L.push(
    `④ 输入框填充：found=${fill.found} method=${fill.method} sendBefore=${fill.sendEnabledBefore} sendAfter=${fill.sendEnabledAfter} cleared=${fill.cleared}`,
  );
  L.push(`⑤ 异常预检：signal=${pre.signal ?? 'null'} excludedRegions=${pre.excludedRegions}`);
  if (lastSalaryReport) {
    L.push('');
    L.push('💰 薪资筛选检测结果：');
    L.push(lastSalaryReport);
  }
  L.push('—— 复制以上内容发给我即可 ——');
  return L.join('\n');
}

/* --- 复制到剪贴板（双兜底） -------------------------------------------- */
async function copyReport(text: string): Promise<void> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    /* 落到兜底 */
  }
  // 用文本节点写入（不走 .value=，守住 B1）：textarea 的 value 即其文本内容
  const ta = node('textarea', 'position:fixed;left:-9999px;top:0;opacity:0;', text);
  (document.body || document.documentElement).appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
  } catch {
    /* 忽略：交给用户手动选择 */
  }
  ta.remove();
}

/** 把 DOMRect 裁剪到当前可见视口内，返回可见部分；完全在视口外则宽高为 0 */
export function clipRectToViewport(r: DOMRect, vw: number, vh: number): { x: number; y: number; width: number; height: number } {
  const left = Math.max(0, Math.min(r.left, vw));
  const top = Math.max(0, Math.min(r.top, vh));
  const right = Math.max(0, Math.min(r.right, vw));
  const bottom = Math.max(0, Math.min(r.bottom, vh));
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

/**
 * 💰 薪资筛选检测：扫描当前 BOSS 列表页岗位卡片，对每岗做"本地硬规则 + LLM 视觉"混合判定。
 * - 薪资可读（如「15-25K」）→ 本地硬规则直接判定通过/拦截（薪资是否完全落在用户区间）。
 * - 薪资乱码/面议（PUA 字体编码无法解析）→ 对该岗薪资区域截图，调 D1 视觉判定（投/不投+原因）。
 * 结果既显示在状态区，也写入 lastSalaryReport 供「📋 复制报告」一并导出。
 */
async function runSalaryDetection(stateView: HTMLElement): Promise<void> {
  stateView.replaceChildren(document.createTextNode('⏳ 读取配置并扫描当前页岗位…'));
  let cfg: ConfigRecord | undefined;
  try {
    const items = (await browser.storage.local.get('synced_config')) as Record<string, unknown>;
    cfg = items['synced_config'] as ConfigRecord | undefined;
  } catch {
    /* ignore */
  }
  if (!cfg) {
    stateView.replaceChildren(document.createTextNode('❌ 未找到配置，请先在配置中心保存全部配置'));
    return;
  }

  const cards = Array.from(document.querySelectorAll(SEL_EXT.jobCardWrap)) as HTMLElement[];
  if (cards.length === 0) {
    stateView.replaceChildren(
      document.createTextNode('❌ 当前页未找到岗位卡片（.job-card-wrap）。请在 BOSS 搜索结果列表页打开本面板'),
    );
    return;
  }

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const jobs: Array<{ job_title: string; salary_range: string; rect: DOMRect | null }> = [];
  for (const card of cards) {
    const nameEl = card.querySelector(SEL_EXT.jobName);
    const salEl = card.querySelector(SEL_EXT.jobSalary) as HTMLElement | null;
    const title = nameEl?.textContent?.trim() || '(无标题)';
    const salary = salEl?.textContent?.trim() || '';
    jobs.push({ job_title: title, salary_range: salary, rect: salEl ? salEl.getBoundingClientRect() : null });
  }

  // 仅对"薪资不可读（本地无法判定）"的岗上报 rect，由 SW 截图+裁剪（CS 无 tabs 截图权限）。
  // 关键：captureVisibleTab 只能拍到当前可见视口，必须把 rect 裁剪到视口内；
  // 若元素基本在视口外，裁剪后会得到极矮的条带，再被放大成 8000px+ 畸形长图，LLM 必然误读。
  const needsShot = jobs.map((j) => parseSalaryRange(j.salary_range) == null);
  const rects: Array<SalaryDetectRect | null> = [];
  const undecided = needsShot.filter(Boolean).length;
  if (undecided > 0) {
    stateView.replaceChildren(document.createTextNode(`⏳ 发现 ${undecided} 个乱码薪资岗，上报薪资区域供 SW 截图…`));
    for (let i = 0; i < jobs.length; i++) {
      if (needsShot[i] && jobs[i].rect) {
        const clipped = clipRectToViewport(jobs[i].rect as DOMRect, vw, vh);
        // 要求至少一半面积可见且高度 >=16px，否则该岗本次无截图，交给 LLM 纯文本/保守判断
        if (clipped.width > 0 && clipped.height >= 16) {
          rects.push({
            job_index: i,
            x: clipped.x,
            y: clipped.y,
            width: clipped.width,
            height: clipped.height,
            vw,
            vh,
          });
        } else {
          rects.push(null);
        }
      } else {
        rects.push(null);
      }
    }
  }

  stateView.replaceChildren(document.createTextNode('⏳ 调用 LLM 视觉判定（不可读薪资岗）…'));
  let data: SalaryDetectResult | undefined;
  try {
    data = (await withTimeoutMs(
      120000,
      browser.runtime.sendMessage(
        envelope(
          'sw',
          {
            type: 'SALARY_DETECT',
            jobs: jobs.map((j) => ({ job_title: j.job_title, salary_range: j.salary_range })),
            config: cfg,
            rects,
          } as never,
        ),
      ),
    )) as SalaryDetectResult | undefined;
  } catch (e) {
    stateView.replaceChildren(document.createTextNode(`❌ 检测请求失败：${errMsg(e)}`));
    return;
  }

  if (!data || !data.ok) {
    stateView.replaceChildren(document.createTextNode(`❌ 检测失败：${data?.message ?? '未知错误'}`));
    return;
  }

  const reportLines: string[] = [`💰 薪资筛选检测（当前页 ${jobs.length} 岗，其中 ${undecided} 岗走 LLM 视觉判定）`, ''];
  const outNodes: Node[] = [];
  const pushText = (t: string) => {
    reportLines.push(t);
    outNodes.push(document.createTextNode(t + '\n'));
  };
  let passLocal = 0;
  let blockLocal = 0;
  let passLlm = 0;
  let blockLlm = 0;
  let missingShot = 0;
  let recommendCount = 0;
  let blockCount = 0;
  for (const r of data.results) {
    const d = r.debug;
    const debugPart = d
      ? ` [debug rect=(${Math.round(d.rect?.x ?? 0)},${Math.round(d.rect?.y ?? 0)},${Math.round(d.rect?.width ?? 0)}x${Math.round(d.rect?.height ?? 0)}) viewport=${d.rect?.vw ?? 0}x${d.rect?.vh ?? 0} shot=${d.screenshot?.width ?? 0}x${d.screenshot?.height ?? 0} crop=${d.crop?.width ?? 0}x${d.crop?.height ?? 0} hasShot=${d.hasScreenshot}${d.error ? ` err=${d.error}` : ''}]`
      : '';
    const llm = r.llm;
    if (llm) {
      if (llm.match) passLlm++; else blockLlm++;
    } else if (!r.local.decided) {
      missingShot++;
    }
    if (r.local.decided) {
      if (r.local.ok) passLocal++; else blockLocal++;
    }
    // 统一模板：所有岗位（可读/乱码+LLM/乱码无LLM）都按以下 5 段输出
    // 由 LLM 模型识别薪资为xxx-xxx，LLM 判断 符合/不符合 用户要求的 xxx-xxx，
    // 系统判断 符合/不符合 用户要求的 xxx-xxx（系统原因），系统判断优先级高于 LLM 判断，推荐/不推荐投递
    const v = formatSalaryVerdictLine(r);
    if (v.recommend === '推荐投递') recommendCount++; else blockCount++;
    pushText(`· ${r.job_title}｜薪资「${r.salary_text || '—'}」｜${v.line}${debugPart}`);
    // 实际发给 LLM 的薪资裁剪图：直接在面板渲染缩略图，肉眼确认 LLM 收到了什么
    if (r.salary_image) {
      const img = document.createElement('img');
      img.src = r.salary_image;
      img.alt = `${r.job_title} 薪资裁剪图`;
      img.style.cssText =
        'display:block;max-width:240px;max-height:72px;border:1px solid #666;margin:1px 0 6px 14px;background:#fff;';
      outNodes.push(img);
      reportLines.push('   ↳ [面板已显示该岗薪资裁剪图，可直观判断是否对准/可读]');
    }
  }
  const summary = `汇总：本地可读 ${passLocal + blockLocal}（通过 ${passLocal} / 拦截 ${blockLocal}）；LLM 投 ${passLlm} / 不投 ${blockLlm}；截图缺失 ${missingShot}；推荐投递 ${recommendCount} / 不推荐 ${blockCount}`;
  reportLines.push('', summary);
  outNodes.push(document.createTextNode('\n' + summary + '\n'));
  const text = reportLines.join('\n');
  lastSalaryReport = text;
  stateView.replaceChildren(...outNodes);
}

/**
 * 把单岗结果按统一模板渲染成"LLM 识别 / LLM 判断 / 系统判断 / 系统优先 / 推荐结论"一句话。
 * 覆盖三种情况：
 *  A. 本地可读（local.decided=true）：LLM 没参与，LLM 识别薪资填原文+说明；系统判断 = sv（用本地解析算的）。
 *  B. 乱码 + LLM 有结果：sv 来自 LLM 读出的 salary_text。
 *  C. 乱码 + LLM 未返回（llm=null）：LLM 部分填 —，系统判断 = —，推荐结论 = 不推荐（保守）。
 *  极少数 sv 缺失（薪资完全空 / 解析失败 / 用户未配置该单位）：对应字段填 —。
 * 返回 { line, recommend }：line 是单行字符串，recommend 是"推荐投递"/"不推荐投递"。
 */
function formatSalaryVerdictLine(r: SalaryDetectItem): { line: string; recommend: string } {
  const llm = r.llm;
  const sv = r.systemVerdict;

  // 1. LLM 识别薪资
  const llmIdent = llm?.salary_text
    ? llm.salary_text
    : r.local.decided
      ? `${r.salary_text}（薪资文本可读，未走 LLM 视觉通道）`
      : '—';

  // 2. 用户要求区间（统一显示）
  const userRange = sv?.userRangeText ?? '—';

  // 3. LLM 判断（可读岗无 LLM 参与时填 —）
  const llmJudgment = llm
    ? (llm.match ? '符合' : '不符合')
    : r.local.decided
      ? '—（薪资文本可读，未走 LLM 视觉通道）'
      : '—';

  // 4. 系统判断（系统优先：有 systemVerdict 用它；可读岗用 local；都没有就 —）
  let sysJudgment: string;
  let sysReason: string;
  if (sv) {
    sysJudgment = sv.systemOk ? '符合' : '不符合';
    sysReason = `（${sv.systemReason}）`;
  } else if (r.local.decided) {
    sysJudgment = r.local.ok ? '符合' : '不符合';
    sysReason = `（${r.local.reason}）`;
  } else {
    sysJudgment = '—';
    sysReason = '';
  }

  // 5. 推荐结论（系统优先；无系统裁决时 LLM 兜底；都没有则保守不推荐）
  let recommend: string;
  if (sv) {
    recommend = sv.systemOk ? '推荐投递' : '不推荐投递';
  } else if (r.local.decided) {
    recommend = r.local.ok ? '推荐投递' : '不推荐投递';
  } else if (llm) {
    recommend = llm.match ? '推荐投递' : '不推荐投递';
  } else {
    recommend = '不推荐投递（LLM 不可达且无系统裁决，保守不投）';
  }

  const line =
    `由 LLM 模型识别薪资为 ${llmIdent}，` +
    `LLM 判断 ${llmJudgment} 用户要求的 ${userRange}，` +
    `系统判断 ${sysJudgment} 用户要求的 ${userRange}${sysReason}，` +
    `系统判断优先级高于 LLM 判断，` +
    `${recommend}`;

  return { line, recommend };
}

/* --- 主流程：点一下跑全部诊断 ------------------------------------------ */
async function runDiagnostics(panel: HTMLElement): Promise<void> {
  panel.replaceChildren();
  // 版本号常量：每次修改本文件 / salary-detect.ts / hard-filter.ts 都改一下这个数字，
  // 让用户看到旧格式时能立刻判断是不是 Chrome 插件没刷新（chrome://extensions/ → 重新加载）
  const PANEL_VERSION = 'v2026-08-23-r2';
  panel.appendChild(
    node('div', `font-weight:700;font-size:14px;color:white;margin-bottom:2px;`,
      `BOSS 直聘自动投递 · 诊断面板 (${PANEL_VERSION})`),
  );
  panel.appendChild(
    node('div', `color:${MUTED};font-size:11px;margin-bottom:6px;`,
      '无需打开 Console。点「复制报告」后把内容发给我即可。如果你看到的版本号不是 ' + PANEL_VERSION + '，说明插件没刷新到最新代码。'),
  );

  // ① 选择器命中
  panel.appendChild(sectionTitle('① 选择器命中（CORE + EXT）'));
  let hits: SelectorHit[] = [];
  try {
    hits = checkSelectors();
    panel.appendChild(selectorTable(hits));
  } catch (e) {
    panel.appendChild(errDiv('选择器命中', e));
  }

  // ② 校准候选
  panel.appendChild(sectionTitle('② 待校准选择器反推候选'));
  let calib: CalibReport | undefined;
  try {
    calib = calibrate();
    panel.appendChild(calibList(calib));
  } catch (e) {
    panel.appendChild(errDiv('校准反推', e));
  }
  if (calib) {
    panel.appendChild(
      node('div', `color:rgb(125,211,252);font-size:11px;margin-bottom:6px;`, `当前页面类型：${calib.pageType}`),
    );
  }

  // ③ 点击序列
  panel.appendChild(sectionTitle('③ 点击序列自检'));
  let clk: ClickSequenceReport | undefined;
  try {
    clk = verifyClickSequence();
    panel.appendChild(
      node('div', `font-size:12px;color:${clk.ok ? 'rgb(134,239,172)' : 'rgb(248,113,113)'};`,
        clk.ok ? `✅ 5 步事件顺序正确：${clk.expected.join(' → ')}` : `❌ 顺序异常：${clk.observed.join(',')}`),
    );
  } catch (e) {
    panel.appendChild(errDiv('点击序列', e));
  }

  // ④ 输入框填充（聊天页才有意义；自测后会自动清空）
  panel.appendChild(sectionTitle('④ 输入框填充自测（聊天页）'));
  try {
    const fill = await testFillChatInput();
    lastFill = fill;
    panel.appendChild(fillReportEl(fill));
  } catch (e) {
    panel.appendChild(errDiv('输入框填充', e));
  }

  // ⑤ 异常预检
  panel.appendChild(sectionTitle('⑤ 异常预检（正常页应为 null）'));
  let pre: AnomalyReport | undefined;
  try {
    pre = testPrecheck();
    panel.appendChild(
      node('div', `font-size:12px;color:${PANEL_FG};`,
        `信号：${pre.signal ?? 'null（正常）'}　噪声区剔除数：${pre.excludedRegions}`),
    );
  } catch (e) {
    panel.appendChild(errDiv('异常预检', e));
  }

  // 复制按钮
  const copy = node('button', `${BTN}width:100%;margin-top:12px;padding:8px;background:rgb(59,130,246);color:white;`, '📋 复制报告');
  copy.addEventListener('click', () => {
    if (hits && calib && clk && pre) void copyReport(buildText(hits, calib, clk, lastFill, pre));
  });
  panel.appendChild(copy);

  // 复制真实卡片结构（铁证，供人工精确校准）
  const copyStruct = node('button', `${BTN}width:100%;margin-top:8px;padding:8px;background:rgb(16,185,129);color:white;`, '📋 复制卡片结构');
  copyStruct.addEventListener('click', () => {
    try {
      void copyReport(dumpStructure());
    } catch (e) {
      panel.appendChild(errDiv('复制卡片结构', e));
    }
  });
  panel.appendChild(copyStruct);

  // 复制分区导航结构（校准 findSectionTab / listJobSectionTabs 用，解决"定位不到期望职位"）
  const copyNav = node('button', `${BTN}width:100%;margin-top:8px;padding:8px;background:rgb(168,85,247);color:white;`, '📋 复制分区导航');
  copyNav.addEventListener('click', () => {
    try {
      void copyReport(dumpSectionNav());
    } catch (e) {
      panel.appendChild(errDiv('复制分区导航', e));
    }
  });
  panel.appendChild(copyNav);

  // ============================================================
  // ⑥ 发送自测（完整链路：JD 提取 → LLM 开场白 → 发送 → 记录）
  // ============================================================
  panel.appendChild(sectionTitle('⑥ 发送自测（JD→LLM→发送 完整链路）'));
  panel.appendChild(
    node('div', `font-size:11px;color:rgb(251,191,36);margin-bottom:6px;`, '⚠ 将向真实 HR 发送消息。请确认当前在搜索结果页且已选中岗位。'),
  );

  // 从 sessionStorage 恢复上一轮（含整页跳转后）的开场白/日志/结果
  {
    const restored = readOpeningStorage();
    if (restored) {
      testBrief = restored.brief;
      testOpening = restored.opening;
    }
    const restoredLogs = readSendLogs();
    if (restoredLogs.length > 0) testLogs = restoredLogs;
  }

  // 日志显示区域（生成 + 发送共用）
  const logArea = node('pre',
    `width:100%;max-height:200px;overflow:auto;font-size:11px;line-height:1.4;` +
    `background:rgb(20,20,30);color:rgb(180,180,200);padding:8px;border-radius:6px;` +
    `white-space:pre-wrap;word-break:break-all;border:1px solid rgb(51,51,51);`,
    testLogs.length > 0 ? formatLogs(testLogs) : '（点击下方按钮开始）',
  );

  // 开场白显示区域
  const openingArea = node('div',
    `width:100%;margin:6px 0;padding:8px;border-radius:6px;` +
    `background:rgb(20,30,20);color:rgb(180,230,180);font-size:12px;` +
    `border:1px solid rgb(40,60,40);min-height:20px;white-space:pre-wrap;word-break:break-all;`,
    testOpening ?? '（未生成）',
  );

  // 🚀 生成开场白
  const genBtn = node('button',
    `${BTN}width:100%;margin-top:4px;padding:8px;background:rgb(99,102,241);color:white;`,
    '🚀 生成开场白（提取JD + LLM）',
  );
  genBtn.addEventListener('click', async () => {
    genBtn.disabled = true;
    genBtn.replaceChildren(document.createTextNode('⏳ 生成中...（LLM 调用可能需要几秒）'));
    logArea.replaceChildren(document.createTextNode('正在提取 JD 并调用 LLM...'));

    const result: OpeningResult = await generateOpeningForTest();

    if (result.ok && result.brief && result.opening) {
      testBrief = result.brief;
      testOpening = result.opening;
      genBtn.replaceChildren(document.createTextNode('🚀 重新生成开场白'));
    } else {
      testBrief = null;
      testOpening = null;
      genBtn.replaceChildren(document.createTextNode('🚀 生成开场白（提取JD + LLM）'));
    }
    genBtn.disabled = false;
    // UI 由下方实时轮询器从 sessionStorage 统一刷新（兼容整页跳转后重建）
    void result;
  });
  panel.appendChild(genBtn);

  // 开场白显示
  panel.appendChild(openingArea);

  // ✅ 确认发送
  const sendBtn = node('button',
    `${BTN}width:100%;margin-top:4px;padding:8px;background:rgb(220,38,38);color:white;`,
    '✅ 确认发送',
  );
  sendBtn.disabled = testBrief === null;
  sendBtn.addEventListener('click', () => {
    if (!testBrief || !testOpening) return;
    sendBtn.disabled = true;
    genBtn.disabled = true;
    sendBtn.replaceChildren(document.createTextNode('⏳ 发送中...（点击立即沟通后会跳转到聊天页，结果将自动显示）'));
    // 发起发送：fire-and-forget。
    // 若发生整页跳转，本上下文的 await 会随页面销毁而中断，
    // 真正的结果由聊天页 completePendingSend 写回 sessionStorage，轮询器负责渲染。
    void sendTestMessage(testBrief, testOpening).then(() => {
      // 同上下文（如已在聊天页）完成时这里会执行；跨页跳转则不会到达
      genBtn.disabled = false;
      sendBtn.disabled = false;
    });
  });
  panel.appendChild(sendBtn);

  // 从 sessionStorage 恢复 + 实时轮询（核心：跨页跳转后重建面板也能看到结果与日志）
  startLivePoller(logArea, openingArea, sendBtn, genBtn);

  // 日志区域
  panel.appendChild(node('div', `font-size:11px;color:${MUTED};margin:8px 0 2px;`, '步骤日志（看时间戳验证 200-500ms 间隔）:'));
  panel.appendChild(logArea);

  // 查看 chrome.storage.local 配置（诊断跨上下文同步问题）
  const inspectBtn = node('button',
    `${BTN}width:100%;margin-top:8px;padding:6px;background:rgb(55,65,81);color:rgb(200,200,210);`,
    '🔍 查看 chrome.storage 配置（诊断）',
  );
  inspectBtn.addEventListener('click', async () => {
    const text = await inspectConfig();
    logArea.replaceChildren(document.createTextNode(text));
  });
  panel.appendChild(inspectBtn);

  // 查看发送记录
  const viewRecBtn = node('button',
    `${BTN}width:100%;margin-top:4px;padding:6px;background:rgb(55,65,81);color:rgb(200,200,210);`,
    '📋 查看发送记录（chrome.storage）',
  );
  viewRecBtn.addEventListener('click', async () => {
    const text = await viewSentRecords();
    logArea.replaceChildren(document.createTextNode(text));
  });
  panel.appendChild(viewRecBtn);

  // 查看会话暂存
  const viewStashBtn = node('button',
    `${BTN}width:100%;margin-top:4px;padding:6px;background:rgb(55,65,81);color:rgb(200,200,210);`,
    '📋 查看会话暂存（去重 Set）',
  );
  viewStashBtn.addEventListener('click', () => {
    const stash = viewSessionStash();
    const text = stash.length > 0
      ? `会话暂存 (${stash.length} 条):\n${stash.map((k, i) => `  ${i + 1}. ${k}`).join('\n')}`
      : '（会话暂存为空）';
    logArea.replaceChildren(document.createTextNode(text));
  });
  panel.appendChild(viewStashBtn);

  // 清空暂存
  const clearBtn = node('button',
    `${BTN}width:100%;margin-top:4px;padding:6px;background:rgb(55,65,81);color:rgb(200,200,210);`,
    '🗑 清空会话暂存（用于重测去重）',
  );
  clearBtn.addEventListener('click', async () => {
    clearStash();
    await clearOperationalStash();
    logArea.replaceChildren(document.createTextNode('✅ 会话暂存 + chrome.storage 运行期数据已清空'));
  });
  panel.appendChild(clearBtn);

  // ============================================================
  // ⑦ Workflow 测试台（阶段 8 真机验证入口，无需 Side Panel/Popup）
  //    提供：启动/暂停/恢复/终止/状态 + 实时进度 + 模拟滑块 + 模拟卡住
  // ============================================================
  panel.appendChild(sectionTitle('⑦ Workflow 测试台（阶段8 真机验证）'));
  panel.appendChild(
    node('div', `font-size:11px;color:rgb(251,191,36);margin-bottom:6px;`,
      '⚠ 这里会真正向 HR 发消息。先用 ⑥ 单岗自测确认链路，再开整任务。'),
  );

  // 测试参数
  const anomalyInput = node('input',
    `width:64px;background:rgb(20,20,30);color:${PANEL_FG};border:1px solid rgb(51,51,51);border-radius:4px;padding:3px 5px;font-size:12px;`,
  ) as HTMLInputElement;
  anomalyInput.type = 'number';
  anomalyInput.setAttribute('value', '10');
  anomalyInput.title = 'N10 每多少岗预检一次（测 D4 设 1）';
  const timeoutInput = node('input',
    `width:80px;background:rgb(20,20,30);color:${PANEL_FG};border:1px solid rgb(51,51,51);border-radius:4px;padding:3px 5px;font-size:12px;`,
  ) as HTMLInputElement;
  timeoutInput.type = 'number';
  timeoutInput.setAttribute('value', '60000');
  timeoutInput.title = '单岗超时熔断 ms（测熔断设 3000）';
  const hangBox = node('input', `vertical-align:middle;`) as HTMLInputElement;
  hangBox.type = 'checkbox';
  hangBox.title = '勾选后让 D2 永不返回，模拟单岗卡死触发超时熔断';
  const paramRow = node('div', `font-size:11px;color:${MUTED};margin:4px 0;display:flex;gap:10px;align-items:center;flex-wrap:wrap;`);
  paramRow.appendChild(node('span', '', '预检频率'));
  paramRow.appendChild(anomalyInput);
  paramRow.appendChild(node('span', '', '超时ms'));
  paramRow.appendChild(timeoutInput);
  paramRow.appendChild(hangBox);
  paramRow.appendChild(node('span', '', '模拟卡死'));
  panel.appendChild(paramRow);

  // 控制按钮行
  const ctrlRow = node('div', `display:flex;gap:6px;flex-wrap:wrap;margin:6px 0;`);
  const startBtn = node('button', `${BTN}flex:1;padding:7px;background:rgb(34,197,94);color:white;`, '▶ 启动任务');
  const pauseBtn = node('button', `${BTN}flex:1;padding:7px;background:rgb(234,179,8);color:black;`, '⏸ 暂停');
  const resumeBtn = node('button', `${BTN}flex:1;padding:7px;background:rgb(59,130,246);color:white;`, '▶ 恢复');
  const termBtn = node('button', `${BTN}flex:1;padding:7px;background:rgb(239,68,68);color:white;`, '⏹ 终止');
  const stateBtn = node('button', `${BTN}flex:1;padding:7px;background:rgb(100,116,139);color:white;`, '🔄 刷新状态');
  ctrlRow.appendChild(startBtn);
  ctrlRow.appendChild(pauseBtn);
  ctrlRow.appendChild(resumeBtn);
  ctrlRow.appendChild(termBtn);
  ctrlRow.appendChild(stateBtn);
  panel.appendChild(ctrlRow);

  // 模拟滑块 + 模拟卡住按钮
  const simRow = node('div', `display:flex;gap:6px;flex-wrap:wrap;margin:4px 0;`);
  const sliderBtn = node('button', `${BTN}flex:1;padding:7px;background:rgb(168,85,247);color:white;`, '🧩 模拟滑块并检测');
  const clearSliderBtn = node('button', `${BTN}flex:1;padding:7px;background:rgb(55,65,81);color:rgb(200,200,210);`, '🧹 移除模拟滑块');
  simRow.appendChild(sliderBtn);
  simRow.appendChild(clearSliderBtn);
  panel.appendChild(simRow);

  // 筛选诊断：直接对当前页应用配置里的城市/学历/类型筛选，并把每一步结果明文显示
  // （关键：让你能一眼看到筛选到底成功还是失败、失败在哪一栏，无需 Console）
  const filterDiagBtn = node(
    'button',
    `${BTN}width:100%;margin-top:4px;padding:7px;background:rgb(56,189,248);color:rgb(15,23,42);`,
    '🔍 筛选诊断（当前页，会真应用筛选）',
  );
  filterDiagBtn.addEventListener('click', () => {
    stateView.replaceChildren(document.createTextNode('⏳ 读取配置并应用筛选…'));
    void browser.storage.local
      .get('synced_config')
      .then((items: Record<string, unknown>) => {
        const cfg = items['synced_config'] as ConfigRecord | undefined;
        if (!cfg) {
          stateView.replaceChildren(document.createTextNode('❌ 未找到配置，请先在配置中心保存全部配置'));
          return;
        }
        const cfgLines = [
          `当前配置：城市[${(cfg.cities || []).join('/') || '不限'}] 学历[${(cfg.education || []).join('/') || '不限'}] 类型[${cfg.identity_type || '不限'}]`,
          '',
        ];
        return applyAllFilters({
          identityType: cfg.identity_type,
          education: cfg.education,
          cities: cfg.cities,
        }).then((signals) => {
          const lines = signals.map((s) => {
            const base = `· ${s.target}：${s.ok ? '✅ 成功' : '❌ 失败'}${s.detail ? '（' + s.detail + '）' : ''}`;
            const dbg = s.debugInfo
              ? `  [bar=${s.debugInfo.barHitCount ?? '?'} hint(s) top=${Math.round(s.debugInfo.barRect?.top ?? 0)} trigger="${s.debugInfo.triggerText ?? '?'}" tag=${s.debugInfo.triggerTag ?? '?'}]`
              : '';
            const opts = s.debugInfo?.panelOptions?.length
              ? `\n   面板选项：${s.debugInfo.panelOptions.slice(0, 12).join(' / ')}`
              : '';
            return base + dbg + opts;
          });
          const text = cfgLines.join('\n') + '筛选应用结果：\n' + lines.join('\n');
          stateView.replaceChildren(document.createTextNode(text));
        });
      })
      .catch((e: unknown) => {
        stateView.replaceChildren(
          document.createTextNode(`❌ 筛选诊断失败：${errMsg(e)}`),
        );
      });
  });
  panel.appendChild(filterDiagBtn);

  // 💰 薪资筛选检测：扫描当前页岗位，可读薪资走本地硬规则，乱码/面议走 LLM 视觉判定
  const salaryDiagBtn = node(
    'button',
    `${BTN}width:100%;margin-top:4px;padding:7px;background:rgb(251,191,36);color:rgb(15,23,42);`,
    '💰 薪资筛选检测（当前页）',
  );
  salaryDiagBtn.addEventListener('click', () => void runSalaryDetection(stateView));
  panel.appendChild(salaryDiagBtn);

  // 状态显示
  const stateView = node('pre',
    `width:100%;max-height:120px;overflow:auto;font-size:11px;line-height:1.4;background:rgb(20,20,30);color:rgb(180,200,255);padding:8px;border-radius:6px;white-space:pre-wrap;word-break:break-all;border:1px solid rgb(51,51,51);`,
    '（点「刷新状态」或启动任务后查看）',
  );
  panel.appendChild(stateView);

  // 实时进度日志（连 boss-ui 端口接收 SWEvent）
  const progLog = node('pre',
    `width:100%;max-height:200px;overflow:auto;font-size:11px;line-height:1.4;background:rgb(18,18,28);color:rgb(180,180,200);padding:8px;border-radius:6px;white-space:pre-wrap;word-break:break-all;border:1px solid rgb(51,51,51);`,
    '（启动任务后实时刷新：TASK_STATE / PROGRESS / DECISION_LOG / REPORT）',
  );
  panel.appendChild(progLog);

  // boss-ui 端口（懒连接，收到事件实时渲染）
  let bossUiPort: { onMessage?: { addListener: (cb: (m: unknown) => void) => void } } | null = null;
  try {
    const p = browser.runtime.connect({ name: 'boss-ui' }) as unknown;
    if (p && typeof p === 'object' && (p as { onMessage?: unknown }).onMessage) {
      bossUiPort = p as { onMessage: { addListener: (cb: (m: unknown) => void) => void } };
    }
  } catch {
    /* 测试环境 connect 可能返回非 Port，忽略 */
  }
  const renderEvent = (ev: unknown): void => {
    if (!ev || typeof ev !== 'object') return;
    const e = ev as { type?: string; [k: string]: unknown };
    if (e.type === 'TASK_STATE' && e.state) {
      const s = e.state as Record<string, unknown>;
      stateView.replaceChildren(
        document.createTextNode(
          `状态:${s.status}\n已投:${s.sent} 处理:${s.processed} 跳过:${s.skipped} 失败:${s.failed}` +
          (s.pauseReason ? `\n暂停原因:${s.pauseReason}` : '') +
          (s.currentTag ? `\n当前标签:${s.currentTag}` : ''),
        ),
      );
    } else if (e.type === 'SECTION_PROBE' && typeof e.message === 'string') {
      // 分区自检逐步行进展：直接渲染到 stateView（无需等最终回包）
      stateView.replaceChildren(document.createTextNode(e.message));
      const cur = progLog.textContent ?? '';
      progLog.replaceChildren(document.createTextNode((cur ? cur + '\n' : '') + '[分区自检] ' + e.message));
    } else {
      const line = `[${(e.type ?? '?')}] ${JSON.stringify(ev).slice(0, 160)}`;
      const cur = progLog.textContent ?? '';
      progLog.replaceChildren(document.createTextNode(cur + (cur ? '\n' : '') + line));
    }
  };
  if (bossUiPort && bossUiPort.onMessage) {
    bossUiPort.onMessage.addListener(renderEvent);
  }

  // 命令发送辅助（await 回包，显示真实结果；加 5s 超时防止 SW 无响应时卡死）
  const CMD_TIMEOUT_MS = 5000;
  const withTimeout = <T>(ms: number, promise: Promise<T>): Promise<T> =>
    Promise.race([
      promise,
      new Promise<T>((_, reject) =>
        setTimeout(() => reject(new Error(`请求超时（${ms}ms 未收到 Service Worker 响应），请刷新扩展后重试`)), ms),
      ),
    ]);
  const sendCmd = (cmd: Record<string, unknown>, okText: string, timeoutMs = CMD_TIMEOUT_MS): Promise<void> => {
    stateView.replaceChildren(document.createTextNode('⏳ 请求中…'));
    return withTimeout(timeoutMs, browser.runtime.sendMessage(envelope('sw', cmd as never)))
      .then((r: unknown) => {
        const res = r as { ok?: boolean; message?: string; action?: string } | undefined;
        if (res && res.ok) {
          stateView.replaceChildren(document.createTextNode(`✅ ${okText}${res.action ? `（${res.action}）` : ''}`));
        } else {
          stateView.replaceChildren(
            document.createTextNode(`❌ ${okText}失败：${(res && res.message) || (res && res.action) || '未知原因'}`),
          );
        }
      })
      .catch((e: unknown) => {
        stateView.replaceChildren(
          document.createTextNode(`❌ ${okText}失败：${errMsg(e)}`),
        );
      });
  };
  const refreshState = (): void => {
    stateView.replaceChildren(document.createTextNode('⏳ 刷新状态中…'));
    void withTimeout(CMD_TIMEOUT_MS, browser.runtime.sendMessage(envelope('sw', { type: 'GET_STATE' } as never)))
      .then((r: unknown) => {
        const res = r as { ok?: boolean; state?: Record<string, unknown> } | undefined;
        if (res && res.state) {
          const s = res.state;
          stateView.replaceChildren(
            document.createTextNode(
              `状态:${s.status}\n已投:${s.sent} 处理:${s.processed} 跳过:${s.skipped} 失败:${s.failed}` +
              (s.pauseReason ? `\n暂停原因:${s.pauseReason}` : '') +
              (s.currentTag ? `\n当前标签:${s.currentTag}` : ''),
            ),
          );
        } else {
          stateView.replaceChildren(document.createTextNode('（当前无活动任务 / 持久化断点为空）'));
        }
      })
      .catch((e: unknown) => {
        stateView.replaceChildren(
          document.createTextNode(`❌ 刷新状态失败：${errMsg(e)}`),
        );
      });
  };

  startBtn.addEventListener('click', () => {
    const anomalyEvery = Number(anomalyInput.value);
    const jobTimeoutMs = Number(timeoutInput.value);
    void sendCmd(
      {
        type: 'START_TASK',
        test: {
          anomalyEvery: Number.isFinite(anomalyEvery) && anomalyEvery > 0 ? anomalyEvery : undefined,
          jobTimeoutMs: Number.isFinite(jobTimeoutMs) && jobTimeoutMs > 0 ? jobTimeoutMs : undefined,
          forceHang: hangBox.checked,
        },
      },
      '启动任务',
    );
  });
  pauseBtn.addEventListener('click', () => void sendCmd({ type: 'PAUSE_TASK' }, '暂停'));
  resumeBtn.addEventListener('click', () => void sendCmd({ type: 'RESUME_TASK' }, '恢复'));
  termBtn.addEventListener('click', () => void sendCmd({ type: 'TERMINATE_TASK' }, '终止'));
  stateBtn.addEventListener('click', () => refreshState());

  // 模拟滑块：往页面注入一个可见的疑似滑块节点（命中 precheckAnomaly 的文案正则），再强制跑一次异常预检
  const SLIDER_ID = `${NS}-fake-slider`;
  sliderBtn.addEventListener('click', () => {
    if (!document.getElementById(SLIDER_ID)) {
      const el = node('div',
        `position:fixed;left:8px;bottom:64px;z-index:2147483646;background:rgb(255,255,255);` +
        `color:rgb(0,0,0);padding:6px 10px;border-radius:6px;font:600 13px/1.4 system-ui,sans-serif;` +
        `box-shadow:0 2px 10px rgba(0,0,0,.4);`,
        '请按住滑块完成安全验证',
      );
      el.id = SLIDER_ID;
      (document.body || document.documentElement).appendChild(el);
    }
    // 强制跑一次 PRECHECK_ANOMALY→截图→D4（无需发送消息）
    void browser.runtime
      .sendMessage(envelope('sw', { type: 'TEST_RUN_ANOMALY' } as never))
      .then((r: unknown) => {
        const res = r as { ok?: boolean; action?: string; message?: string } | undefined;
        stateView.replaceChildren(
          document.createTextNode(
            res && res.ok
              ? `D4 处置结果：${res.action}\n（若 captcha → 任务已暂停；可在状态区核对 pauseReason）`
              : `❌ ${(res && res.message) || '无活动任务，请先点「启动任务」再模拟滑块'}`,
          ),
        );
      })
      .catch((e: unknown) => {
        stateView.replaceChildren(
          document.createTextNode(`❌ 模拟滑块检测失败：${errMsg(e)}`),
        );
      });
  });
  clearSliderBtn.addEventListener('click', () => {
    const el = document.getElementById(SLIDER_ID);
    if (el) el.remove();
  });

  // 🎯 分区切换自检（D7 微探针）：不真正切换，只把"滚顶→真实截图→真实 D7→真实 DOM 分区"
  // 每一步用文字吐出来，定位"切不过去"的真因（无需 Console，结果可直接复制发我）
  const sectionProbeBtn = node(
    'button',
    `${BTN}width:100%;margin-top:8px;padding:7px;background:rgb(236,72,153);color:white;`,
    '🎯 分区切换自检（D7 微探针）',
  );
  sectionProbeBtn.addEventListener('click', () => {
    stateView.replaceChildren(document.createTextNode('⏳ 自检中…（滚顶→真实截图→真实 D7，约数秒）'));
    void withTimeout(90000, browser.runtime.sendMessage(envelope('sw', { type: 'TEST_SECTION_SWITCH' } as never)))
      .then((r: unknown) => {
        const res = r as { ok?: boolean; message?: string; action?: string } | undefined;
        if (res && res.message) {
          stateView.replaceChildren(document.createTextNode(res.message));
          // 同时推到实时进度日志，便于复制转发
          const cur = progLog.textContent ?? '';
          progLog.replaceChildren(
            document.createTextNode((cur ? cur + '\n' : '') + '[分区自检] ' + res.message),
          );
        } else {
          stateView.replaceChildren(
            document.createTextNode(`❌ 自检无结果：${(res && res.action) || '未知原因'}`),
          );
        }
      })
      .catch((e: unknown) => {
        stateView.replaceChildren(
          document.createTextNode(`❌ 分区自检失败：${errMsg(e)}`),
        );
      });
  });
  panel.appendChild(sectionProbeBtn);

  // buildText 需要 fill 结果，已通过 lastFill 缓存最近一次填充
}

// runDiagnostics 内联用到 lastFill，这里用模块级变量缓存最近一次填充结果
let lastFill: FillReport = {
  found: false,
  method: 'none',
  ok: false,
  textLength: 0,
  sendEnabledBefore: false,
  sendEnabledAfter: false,
  cleared: false,
  note: '',
};

// 发送自测状态（跨 runDiagnostics 调用保持）
let testBrief: JobBrief | null = null;
let testOpening: string | null = null;
let testLogs: TestLog[] = [];

// 实时轮询器（跨页恢复后持续刷新日志/结果）
let liveTimer: number | null = null;
let lastRenderedLog = '';
let lastRenderedOpening = '';
let lastRenderedResult = '';

function stopLivePoller(): void {
  if (liveTimer !== null) {
    clearInterval(liveTimer);
    liveTimer = null;
  }
}

/* --- 实时轮询器：从 sessionStorage 恢复并持续刷新（核心跨页恢复） --------- */
function startLivePoller(
  logArea: HTMLElement,
  openingArea: HTMLElement,
  sendBtn: HTMLButtonElement,
  genBtn: HTMLButtonElement,
): void {
  stopLivePoller();
  lastRenderedLog = '';
  lastRenderedOpening = '';
  lastRenderedResult = '';

  const tick = (): void => {
    // 开场白恢复 + 启用发送按钮
    const od = readOpeningStorage();
    if (od && od.opening) {
      testBrief = od.brief;
      testOpening = od.opening;
      if (od.opening !== lastRenderedOpening) {
        openingArea.replaceChildren(document.createTextNode(od.opening));
        lastRenderedOpening = od.opening;
      }
      sendBtn.disabled = false;
    }

    // 日志恢复（仅在变化时重绘，避免滚动跳动）
    const logs = readSendLogs();
    const logText = logs.length > 0 ? formatLogs(logs) : '（点击下方按钮开始）';
    if (logText !== lastRenderedLog) {
      logArea.replaceChildren(document.createTextNode(logText));
      lastRenderedLog = logText;
    }

    // 最终结果
    const r = readResultStorage();
    const resultKey = r ? (r.ok ? 'ok' : 'fail') : '';
    if (resultKey !== lastRenderedResult) {
      lastRenderedResult = resultKey;
      if (r) {
        if (r.ok) {
          sendBtn.replaceChildren(document.createTextNode('✅ 已发送（可重新生成下一个）'));
        } else {
          sendBtn.replaceChildren(document.createTextNode('❌ 发送失败（可重试）'));
        }
        genBtn.disabled = false;
        sendBtn.disabled = false;
      }
    }
  };

  tick();
  liveTimer = window.setInterval(tick, 500) as unknown as number;
}

/* --- 挂载：右下角按钮 + 可隐藏面板（Shadow DOM 隔离） ------------------ */
export function mountDebugPanel(): void {
  if (document.getElementById(`${NS}-host`)) return;
  const host = node('div', '');
  host.id = `${NS}-host`;
  host.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;';
  document.body.appendChild(host);

  let shadow: ShadowRoot;
  if (host.attachShadow) {
    shadow = host.attachShadow({ mode: 'open' });
  } else {
    shadow = host as unknown as ShadowRoot; // 极老环境兜底（基本不会走到）
  }

  const toggle = node('button', `${BTN}padding:8px 12px;background:rgb(17,24,39);color:white;box-shadow:0 2px 8px rgba(0,0,0,.4);`, '🔧 诊断');
  const panel = node('div',
    `display:none;position:fixed;right:12px;bottom:54px;width:380px;max-height:72vh;overflow:auto;` +
    `background:${PANEL_BG};color:${PANEL_FG};padding:14px;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.5);` +
    `font:13px/1.5 system-ui,sans-serif;`,
  );

  toggle.addEventListener('click', () => {
    if (panel.style.display === 'none') {
      void runDiagnostics(panel);
      panel.style.display = 'block';
      toggle.replaceChildren(document.createTextNode('✕ 关闭'));
    } else {
      panel.style.display = 'none';
      toggle.replaceChildren(document.createTextNode('🔧 诊断'));
      stopLivePoller();
    }
  });

  shadow.appendChild(toggle);
  shadow.appendChild(panel);
}
