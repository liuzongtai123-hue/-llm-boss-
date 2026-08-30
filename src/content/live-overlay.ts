// ============================================================================
// 实时进度浮层（BOSS 页面底部）
//
// 把编排器发来的「9 步投递流水线」进度渲染成页面底部固定进度条，
// 用户不看侧边栏也能知道任务卡在哪一步；同时把 LLM 连接不稳定等通知
// 渲染成页面 toast。纯展示，不碰任何业务状态。
//
// 2026-08-25 需求变更：进度条从【顶部】改到【底部】，避免遮挡 BOSS 直聘页顶部
// 导航栏。同时新增「🔄 重置」按钮（pointer-events:auto），由用户手动点击触发
// RESET_TASK（清空工作记录）；不点击则工作记录持久化保留，关闭插件/浏览器/重启
// 电脑都不会重置。
//
// 2026-08-23 修复：
// · CS 同时监听 TASK_END / TASK_TICK：ctxEl 不再残留"投递进行中…"，任务结束后
//   自动切到「任务已结束 ✓ ｜ 用时 X 分 ｜ 已发 N/M」终态文案。
// · ctxEl 每秒由 SW 推送的 TASK_TICK 刷新，叠加「用时」「已发 / 目标」「当前岗位」。
// ============================================================================
import browser from 'webextension-polyfill';
import type { StepProgressPayload, StepProgressStatus, TaskEndReason } from '../shared/messaging';
import { envelope } from '../shared/messaging';

// 9 步必须与 workflow.ts STEP_LABELS 顺序严格一致；
// 不同步会导致 chip 标签错位（用户看到 step 3 是"筛选"实际跑到的是"浏览JD"）。
const STEPS = [
  '加载配置', // 0
  '模型握手', // 1
  '发现岗位', // 2
  '浏览JD', // 3
  '筛选岗位', // 4
  '点击沟通', // 5
  '编辑开场白', // 6
  '发送开场白', // 7
  '回到列表', // 8
];

const TAG = '[BOSS overlay]';

/** 任务结束原因 → 浮层展示用的中文标签（避免直接暴露枚举值如 target_reached） */
const END_REASON_LABEL: Record<string, string> = {
  target_reached: '已达目标投递数',
  user_paused: '用户已暂停',
  anomaly_paused: '风控暂停',
  daily_limit: '今日沟通上限',
  all_exhausted: '分区已投完',
  user_terminated: '用户已终止',
  anomaly_terminated: '风控终止',
  llm_error: 'LLM 异常',
  llm_blocked: '模型不可用，任务暂停投递',
  exception: '任务异常',
  completed: '任务完成',
};

let root: HTMLElement | null = null;
let bar: HTMLElement | null = null;
let chips: HTMLElement[] = [];
let ctxEl: HTMLElement | null = null;
let resetBtn: HTMLElement | null = null;
let toastWrap: HTMLElement | null = null;

// 任务级上下文（CS 局部状态，独立于 chrome.storage）；任务未跑时全 null/undefined。
interface TaskCtx {
  /** SW 已通过 TASK_TICK 推过的最新一次「已发 / 目标」，用于 ctxEl 实时刷新 */
  sent: number;
  target: number;
  /** 任务开始时间（首次 STEP_PROGRESS 出现时记录），用于 ctxEl 显示「用时 X 分 Y 秒」 */
  startedAt: number;
  /** 任务名（最新一次 STEP_PROGRESS 推过来的岗位名） */
  jobTitle: string;
  /** 已发累计（最近一次 TASK_TICK） */
  lastSent: number;
  /** 当前步骤索引 / label */
  currentIdx: number;
  currentLabel: string;
}
const taskCtx: TaskCtx = {
  sent: 0,
  target: 0,
  startedAt: 0,
  jobTitle: '',
  lastSent: 0,
  currentIdx: -1,
  currentLabel: '等待任务开始…',
};

/** 注入浮层 DOM（幂等，重复调用安全） */
export function mountLiveOverlay(): void {
  if (root) return;
  try {
    root = document.createElement('div');
    root.id = 'boss-live-overlay';
    // 2026-08-25：锚定到【底部】，不再遮挡 BOSS 直聘顶部导航栏
    root.style.cssText = [
      'position:fixed',
      'bottom:0',
      'left:0',
      'right:0',
      'z-index:2147483646',
      'display:flex',
      'flex-direction:column',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif',
      'pointer-events:none',
      'display:none',
    ].join(';');

    // 岗位上下文行（位于上方，紧邻页面内容）
    ctxEl = document.createElement('div');
    ctxEl.style.cssText = [
      'padding:4px 12px',
      'font-size:12px',
      'color:#b9c0cc',
      'background:rgba(20,22,28,0.94)',
      'border-top:1px solid #2c2f38',
      'backdrop-filter:blur(6px)',
    ].join(';');
    ctxEl.replaceChildren(document.createTextNode('等待任务开始…'));
    root.appendChild(ctxEl);

    // 进度条容器（位于底部边缘，9 步 chip 横排可滚动）
    bar = document.createElement('div');
    bar.style.cssText = [
      'display:flex',
      'align-items:center',
      'gap:6px',
      'padding:8px 12px',
      'background:rgba(20,22,28,0.94)',
      'border-top:1px solid #2c2f38',
      'box-shadow:0 -2px 10px rgba(0,0,0,0.35)',
      'backdrop-filter:blur(6px)',
      'overflow-x:auto',
      'white-space:nowrap',
    ].join(';');
    root.appendChild(bar);

    // 步骤 chip
    chips = STEPS.map((label, i) => {
      const chip = document.createElement('div');
      chip.dataset.idx = String(i);
      chip.style.cssText = chipCss('pending');
      chip.replaceChildren(document.createTextNode(`${i + 1}. ${label}`));
      bar!.appendChild(chip);
      return chip;
    });

    // 重置按钮（2026-08-25 新增）：用户手动点击 → 发送 RESET_TASK 清空工作记录。
    // 仅在点击时触发；关闭插件/浏览器/重启电脑都不会自动重置（记录持久化在 chrome.storage）。
    resetBtn = document.createElement('div');
    resetBtn.style.cssText = [
      'flex:0 0 auto',
      'display:flex',
      'justify-content:center',
      'align-items:center',
      'padding:7px 12px',
      'font-size:12px',
      'font-weight:600',
      'color:#fff',
      'background:rgba(56,118,245,0.92)',
      'border-top:1px solid #2c2f38',
      'cursor:pointer',
      'pointer-events:auto',
      'user-select:none',
      'backdrop-filter:blur(6px)',
    ].join(';');
    resetBtn.replaceChildren(document.createTextNode('🔄 重置工作记录'));
    resetBtn.addEventListener('click', () => {
      const ok = window.confirm(
        '确定重置工作记录吗？\n将清空已投递数、已沟通去重集合与报告；不点击则这些记录会一直保留（关闭插件/浏览器、重启电脑都不会自动重置）。',
      );
      if (!ok) return;
      // SW 端真正清空持久化的 task_state；本地立即隐藏浮层，给出即时反馈
      void browser.runtime.sendMessage(envelope('sw', { type: 'RESET_TASK' })).catch(() => undefined);
      clearOverlay();
    });
    root.appendChild(resetBtn);

    // toast 容器（保留在顶部，不遮挡顶部导航时的瞬时提示；进度条已移至底部）
    toastWrap = document.createElement('div');
    toastWrap.style.cssText = [
      'position:fixed',
      'top:64px',
      'left:50%',
      'transform:translateX(-50%)',
      'z-index:2147483647',
      'display:flex',
      'flex-direction:column',
      'gap:8px',
      'align-items:center',
      'pointer-events:none',
    ].join(';');
    document.body.appendChild(root);
    document.body.appendChild(toastWrap);
  } catch (e) {
    console.warn(TAG, 'mount failed', e);
  }
}

function chipCss(status: StepProgressStatus): string {
  const base = [
    'display:inline-flex',
    'align-items:center',
    'gap:4px',
    'padding:3px 9px',
    'border-radius:999px',
    'font-size:12px',
    'line-height:1.4',
    'border:1px solid transparent',
  ];
  if (status === 'task_done') {
    // 整条流水线已结束（任务进入 done/terminated）：所有 7 步置为「全完成」深绿色
    base.push('color:#7ee0a6', 'background:rgba(46,160,87,0.28)', 'border-color:rgba(46,160,87,0.85)', 'font-weight:600');
  } else if (status === 'done') {
    base.push('color:#7ee0a6', 'background:rgba(46,160,87,0.16)', 'border-color:rgba(46,160,87,0.5)');
  } else if (status === 'running') {
    base.push('color:#fff', 'background:rgba(56,118,245,0.22)', 'border-color:rgba(56,118,245,0.85)');
  } else if (status === 'waiting') {
    // LLM 熔断：这一步卡在等模型恢复（琥珀色，提示而非报错——任务仍在运行）
    base.push('color:#f5c451', 'background:rgba(224,160,32,0.18)', 'border-color:rgba(224,160,32,0.7)');
  } else {
    base.push('color:#8a909c', 'background:rgba(255,255,255,0.04)', 'border-color:#33363f');
  }
  return base.join(';');
}

/** 收到一步进度更新：重绘全部 chip + 上下文行 */
export function updateStepProgress(p: StepProgressPayload): void {
  mountLiveOverlay();
  if (!root || !bar) return;
  root.style.display = 'block';

  // 任务时间锚点：首次收到任何 progress 即"任务开始"。后续更新只刷新 taskCtx。
  if (taskCtx.startedAt === 0) {
    taskCtx.startedAt = Date.now();
  }
  if (p.jobTitle) taskCtx.jobTitle = p.jobTitle;
  if (p.label) {
    taskCtx.currentIdx = p.index;
    taskCtx.currentLabel = p.label;
  }

  // 越界保护：payload.index 可能超出本地 STEPS（版本不一致），用 label 兜底
  const labels = p.total === STEPS.length ? STEPS : STEPS.slice(0, p.total);

  // task_done 是任务结束的终态：把 9 个 step 都置为「全完成」视觉，
  // 即便中途 STEP_PROGRESS 因切窗口/cs 重载丢了几条，最终态也会把进度条完整点亮，
  // 不再让用户以为"任务结束后进度条一片空白"
  const allTaskDone = p.status === 'task_done';

  for (let i = 0; i < chips.length; i++) {
    const chip = chips[i];
    const status: StepProgressStatus = allTaskDone
      ? 'task_done'
      : i === p.index
        ? p.status
        : i < p.index
          ? 'done'
          : 'pending';
    chip.style.cssText = chipCss(status);
    if (allTaskDone) {
      chip.replaceChildren(document.createTextNode(`${i + 1}. ${labels[i] ?? p.label} ✓`));
    } else if (i === p.index && p.status === 'running') {
      chip.replaceChildren(document.createTextNode(`${i + 1}. ${p.label} ⟳`));
    } else {
      chip.replaceChildren(document.createTextNode(`${i + 1}. ${labels[i] ?? p.label}`));
    }
  }

    renderCtx({
      allTaskDone,
      detail: p.detail,
      jobTitle: p.jobTitle,
    });
}

/** 上下文行：根据当前 taskCtx + 入参渲染「用时 X 分 Y 秒 ｜ 已发 N/M ｜ 当前岗位 ｜ 步骤细节」 */
function renderCtx(args: { allTaskDone?: boolean; detail?: string; jobTitle?: string }): void {
  if (!ctxEl) return;
  if (args.allTaskDone) {
    // 任务已结束态由 endOverlay 接管（包含终态 reason / sent / target / 用时）。
    ctxEl.replaceChildren(document.createTextNode('任务已结束 ✓'));
    return;
  }
  const parts: string[] = [];
  // 用时
  if (taskCtx.startedAt > 0) {
    parts.push(`用时 ${formatElapsed(taskCtx.startedAt)}`);
  }
  // 已发 / 目标
  if (taskCtx.target > 0) {
    parts.push(`已发 ${taskCtx.lastSent}/${taskCtx.target}`);
  } else if (taskCtx.lastSent > 0) {
    parts.push(`已发 ${taskCtx.lastSent}`);
  }
  // 当前步骤 label
  if (taskCtx.currentLabel && taskCtx.currentLabel !== '等待任务开始…') {
    parts.push(`当前第 ${taskCtx.currentIdx + 1} 步：${taskCtx.currentLabel}`);
  }
  // 当前步骤细节（来自 payload.detail）和岗位名
  const tail: string[] = [];
  if (args.jobTitle) tail.push(`岗位：${args.jobTitle}`);
  if (args.detail) tail.push(args.detail);
  if (tail.length) parts.push(tail.join(' ｜ '));
  // 兜底：任务未正式启动（如 SW 还没发 STEP_PROGRESS）→ 显示静态文案
  if (parts.length === 0) {
    parts.push('等待任务开始…');
  }
  ctxEl.replaceChildren(document.createTextNode(parts.join(' ｜ ')));
}

/** 把毫秒时长格式化为「X 分 Y 秒」或「Y 秒」 */
function formatElapsed(startedAt: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m} 分 ${s} 秒`;
}

/**
 * 任务进入终态（done / terminated / paused）。由 content/index.ts 在收到 SW → CS 的 TASK_END 时调用。
 * 把 9 个 chip 全部切到「全完成」深绿 ✓ 视觉，并把 ctxEl 切换为包含 reason / sent / target / 用时的终态文案。
 */
export function endOverlay(reason: string, message: string, sent?: number, target?: number): void {
  mountLiveOverlay();
  if (!root) return;
  root.style.display = 'block';
  // chip 全亮
  for (let i = 0; i < chips.length; i++) {
    const chip = chips[i];
    chip.style.cssText = chipCss('task_done');
    chip.replaceChildren(document.createTextNode(`${i + 1}. ${STEPS[i]} ✓`));
  }
  // ctxEl 终态
  if (ctxEl) {
    const parts: string[] = [];
    parts.push('任务已结束 ✓');
    parts.push(`原因：${END_REASON_LABEL[reason] ?? reason}`);
    if (typeof sent === 'number' && typeof target === 'number' && target > 0) {
      parts.push(`已发 ${sent}/${target}`);
    } else if (typeof sent === 'number') {
      parts.push(`已发 ${sent}`);
    }
    if (taskCtx.startedAt > 0) {
      parts.push(`总用时 ${formatElapsed(taskCtx.startedAt)}`);
    }
    if (message) parts.push(message);
    ctxEl.replaceChildren(document.createTextNode(parts.join(' ｜ ')));
  }
}

/**
 * 隐藏并复位浮层（重置工作记录后调用）。
 * 仅隐藏 DOM 并清空本地 taskCtx / chip 视觉，业务状态由 SW 端 RESET_TASK 真正清除。
 * 由 content/index.ts 在收到 SW 的 HIDE_OVERLAY 命令、或浮层重置按钮本地点击后调用。
 */
export function clearOverlay(): void {
  if (root) root.style.display = 'none';
  // 复位本地上下文，下次任务从干净态开始
  taskCtx.sent = 0;
  taskCtx.target = 0;
  taskCtx.startedAt = 0;
  taskCtx.jobTitle = '';
  taskCtx.lastSent = 0;
  taskCtx.currentIdx = -1;
  taskCtx.currentLabel = '等待任务开始…';
  for (let i = 0; i < chips.length; i++) {
    const chip = chips[i];
    chip.style.cssText = chipCss('pending');
    chip.replaceChildren(document.createTextNode(`${i + 1}. ${STEPS[i]}`));
  }
  if (ctxEl) ctxEl.replaceChildren(document.createTextNode('等待任务开始…'));
}

/** SW 每秒推一次：ctxEl 上的「用时」自动刷新（已发累计 / 目标不需要本端心跳维护） */
export function updateTick(elapsedSec: number, sent: number, target: number): void {
  if (!ctxEl) return;
  taskCtx.lastSent = sent;
  taskCtx.target = target;
  // 已结束态不再覆盖 ctxEl（保留 endOverlay 写入的「任务已结束 ✓」终态）。
  if (ctxEl.firstChild && ctxEl.firstChild.nodeType === Node.TEXT_NODE) {
    const t = ctxEl.textContent ?? '';
    if (t.startsWith('任务已结束 ✓')) return;
  }
  // 用最新 elapsedSec 反推 startedAt，让 formatElapsed 跟 SW 心跳对齐
  if (elapsedSec >= 0) {
    taskCtx.startedAt = Date.now() - elapsedSec * 1000;
  }
  renderCtx({});
}

/** 页面 toast：用于 LLM 连接不稳定等提示 */
export function showToast(level: 'info' | 'warn' | 'error', message: string): void {
  mountLiveOverlay();
  if (!toastWrap) return;
  const el = document.createElement('div');
  const color =
    level === 'error'
      ? 'rgba(214,69,69,0.95)'
      : level === 'warn'
        ? 'rgba(214,158,46,0.96)'
        : 'rgba(56,118,245,0.95)';
  el.style.cssText = [
    'max-width:80vw',
    'padding:10px 16px',
    'border-radius:10px',
    'color:#fff',
    'font-size:13px',
    'line-height:1.5',
    'background:' + color,
    'box-shadow:0 4px 16px rgba(0,0,0,0.4)',
    'text-align:center',
    'pointer-events:auto',
  ].join(';');
  el.replaceChildren(document.createTextNode(message));
  toastWrap.appendChild(el);
  // 8 秒后淡出移除
  setTimeout(() => {
    el.style.transition = 'opacity 0.5s';
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 600);
  }, 8000);
}
