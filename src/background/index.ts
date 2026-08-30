// ============================================================================
// Service Worker 入口（阶段 8 接线）
//
// 职责：
//  - 注册三重保活（keepalive）
//  - 接收 UI（侧边栏/popup）的 SWCommand：START / PAUSE / RESUME / TERMINATE / GET_STATE
//  - 接收 CS 的 D3_VERIFY_REQUEST（截图 + verifySend）与自发 SEND_RESULT（交给桥接器解析）
//  - 组装 ContentScriptBridge + 状态机 + 决策层，启动 WorkflowOrchestrator
//
// 注意：编排器的 run() 是长任务，靠 keepalive 保活；状态机每节点持久化到
// chrome.storage.local，SW 被回收也能恢复断点。
// ============================================================================
import browser from 'webextension-polyfill';
import type { CSCommand, CSResult, SWCommand, SWEvent, Enveloped, SalaryDetectResult, SalaryDetectItem, SalaryDetectRect } from '../shared/messaging';
import { envelope } from '../shared/messaging';
import type { ConfigRecord, ResumeRecord, ResumeFacts, JobBrief, TaskRecord } from '../shared/types';
import { LIST_URL } from '../shared/constants';
import { todayLocalStr, errMsg } from '../shared/utils';
import {
  registerKeepalive,
  pushUiEvent,
  queryActiveBossTabId,
} from './keepalive';
import {
  TaskStateMachine,
  ChromeStorageStatePersistence,
} from './task-state';
import {
  WorkflowOrchestrator,
  ChromeContentScriptBridge,
  type DecisionAgent,
  type OrchestratorDeps,
} from './workflow';
import { buildDecisionManager } from './agent';
import { captureTabScreenshot, cropImage } from '../agent/screenshot';
import {
  localSalaryVerdict,
  buildSalaryDetectionResults,
  type LlmSalaryResult,
  type SalaryDetectDebugInfo,
} from './salary-detect';
import { LLMError, LLMUnavailableError } from '../llm/adapter';
import { LLMParseError, LLMContractError } from '../agent/errors';
import {
  loadConfigFromChromeStorage,
  loadResumeFromChromeStorage,
} from '../storage/chrome-storage';
import type { WfTestFlags } from '../shared/messaging';

const TAG = '[BOSS SW]';

/* 模块级单例（保活期间常驻；SW 被回收后由持久化状态恢复） */
let activeOrchestrator: WorkflowOrchestrator | null = null;
let activeAgent: DecisionAgent | null = null;
let activeBridge: ChromeContentScriptBridge | null = null;
let activeConfig: ConfigRecord | null = null;

function todayStr(): string {
  // 本地时区日期（与 task-state / sender 的跨天归零口径一致，避免 UTC 差一天）
  return todayLocalStr();
}

function buildResumeFacts(resume: ResumeRecord | undefined, config: ConfigRecord): ResumeFacts {
  if (resume) {
    return {
      raw_text: resume.raw_text,
      identity_type: config.identity_type,
      summary: resume.summary,
      highlights: resume.highlights,
    };
  }
  return {
    raw_text: '',
    identity_type: config.identity_type,
    summary: '',
    highlights: [],
  };
}

/**
 * 从 chrome.storage 恢复持久化任务断点（SW 被回收重启、内存态丢失时使用）。
 * 返回 null = 无可用断点（从未启动过，或记录为空）。
 */
async function loadPersistedState(): Promise<TaskStateMachine | null> {
  const st = new TaskStateMachine(new ChromeStorageStatePersistence());
  const loaded = await st.loadPersisted();
  return loaded ? st : null;
}

/**
 * 任务异常统一处理：LLM 类错误 → 暂停（PRD 2.3"报错暂停"，可点继续续跑）；
 * 其他错误 → 终止。UI 计时停止、徽章变色、报告显示原因。
 *
 * ⚠️ 2026-08-17 实测修复：必须同步传入的 orchestrator 的【内存】状态机，而不是
 * 另建 TaskStateMachine 只改持久化。原实现只改持久化，导致 activeOrchestrator.state
 * 停留在 running，出现三个连锁问题（用户实测触发）：
 *   1) 「继续」判断 state.status==='paused' 失败 → 假成功、实际不续跑；
 *   2) 「开始」防重入（running）拒绝 → 任务永远无法重启；
 *   3) 唯一出路是重载扩展（清 SW 内存），但 keepalive alarms 每 30s 保活又让
 *      SW 永不回收 → 用户被彻底卡死。
 */
async function handleRunFailure(e: unknown, orchestrator?: WorkflowOrchestrator | null): Promise<void> {
  const msg = errMsg(e);
  console.error(TAG, 'run failed', msg);
  // LLM 不可用/调用失败/解析失败/合约违约 → 暂停（保留断点，用户检查配置后可「继续」续跑）；其余 → 终止
  // 注意：正则只匹配 LLM 专有特征词。原含「接口|请求」过宽（如"该请求被拒绝"会被误判为
  // LLM 错误而暂停而非终止）。
  // LLMParseError / LLMContractError 也归为 LLM 错误：错误注释明言"编排器应据此暂停任务、提示用户"。
  const isLLMError =
    e instanceof LLMUnavailableError ||
    e instanceof LLMError ||
    e instanceof LLMParseError ||
    e instanceof LLMContractError ||
    (e instanceof Error &&
      /LLM|模型|API Key|Base URL|超时|预算|重试|JSON 解析|合约|频率限制|限流|配额|429|rate limit|quota/i.test(e.message));

  // 给用户的「可读」提示：网络类错误单独加引导，避免只甩底层 Failed to fetch。
  // ⚠️ 2026-08-30 修订：侧边栏会拼上「任务已结束 · 」前缀，所以正文里不再写"已结束"，
  // 否则会出现"任务已结束 · 任务已结束 …"的重复；动作按钮也从「继续」改回「开始」，
  // 因为本轮以 done 收尾，没有暂停态可续。
  const netHint = /Failed to fetch|无法连接|网络|network|ECONN|ENOTFOUND/i.test(msg)
    ? '（可能网络已断开或未授予该域名权限，恢复后再点「开始」即可续投）'
    : '';
  // 2026-08-30 口径变更：LLM 连接不稳定**不再暂停任务**（用户明确要求）。
  // D1/D2/D5/D7 的 LLM 失败已在编排器内部就地处理（提示 + 跳过 + 继续跑），
  // 能冒泡到这里的只剩极少数未覆盖路径；对这些也一视同仁：
  // 给足提示、把任务正常收尾（done），用户想继续就再点一次「开始」，
  // 不再丢一个需要手动点「继续」的暂停态给用户。
  // 唯一例外是 D4 风控判定失败——它在编排器内部自己 pause，走不到这里。
  const human =
    (isLLMError
      ? '模型暂时连不上，本轮没投完。请稍等或换个通畅的模型（如豆包 doubao-seed-2-1-turbo / 通义 qwen-vl-plus），再点「开始」可继续投，已发过的不会重复'
      : '任务异常终止') +
    `：${msg}${netHint}`;

  try {
    if (orchestrator) {
      // 同步编排器自身的内存状态机（含持久化 checkpoint），保证 UI 后续
      // 「继续 / 开始 / 终止」判断与真实状态一致。
      if (isLLMError) {
        await orchestrator.state.done();
      } else {
        await orchestrator.state.terminate();
      }
      pushUiEvent({ type: 'TASK_STATE', state: orchestrator.getStateRecord() });
    } else {
      // 无编排器引用（SW 重启后残留）时，回退到只改持久化状态
      const st = await loadPersistedState();
      if (st && (st.status === 'running' || st.status === 'paused')) {
        if (isLLMError) {
          await st.done();
        } else {
          await st.terminate();
        }
        pushUiEvent({ type: 'TASK_STATE', state: st.toTaskRecord() });
      }
    }
  } catch {
    /* 持久化清理失败不阻塞报告 */
  }
  // 通知（Side Panel / Popup 顶部横幅）：LLM 类用 warn（可恢复，别吓人），其它用 error
  pushUiEvent({
    type: 'NOTIFY',
    level: isLLMError ? 'warn' : 'error',
    message: human,
    at: Date.now(),
  });
  pushUiEvent({
    type: 'REPORT',
    report: { message: human, at: Date.now() },
  });
  // 任务结束事件：异常路径。让 UI 明确知道「为什么结束」。
  pushUiEvent({
    type: 'TASK_END',
    status: isLLMError ? 'done' : 'terminated',
    reason: isLLMError ? 'llm_blocked' : 'exception',
    message: human,
    at: Date.now(),
  });
}

/* ---------------------------------------------------------------------------
 * 启动一次任务
 * 返回 { ok, message }：面板据此显示真实成败原因（不再静默失败）
 * ------------------------------------------------------------------------- */
async function startTask(test?: WfTestFlags): Promise<{ ok: boolean; message: string }> {
  // 防重入：已有运行/暂停中的任务时，拒绝二次启动，避免两个 run() 并发串计数
  if (activeOrchestrator) {
    const st = activeOrchestrator.getStateRecord();
    if (st.status === 'running' || st.status === 'paused') {
      return {
        ok: false,
        message: `已有任务在运行（状态：${st.status}，已投 ${st.sent}）。请先点「终止」再启动`,
      };
    }
  }
  let config: ConfigRecord | null | undefined;
  try {
    config = await loadConfigFromChromeStorage();
  } catch (e) {
    return { ok: false, message: `读取配置失败：${errMsg(e)}` };
  }
  if (!config) {
    const msg = '未找到配置，请先在配置中心填写并点「保存全部配置」（需写入 chrome.storage）';
    pushUiEvent({ type: 'REPORT', report: { message: msg, at: Date.now() } });
    return { ok: false, message: msg };
  }
  const resume = await loadResumeFromChromeStorage();
  const resumeFacts = buildResumeFacts(resume, config);

  let agent: DecisionAgent;
  try {
    agent = await buildDecisionManager(config);
  } catch (e) {
    const msg = `决策层初始化失败：${errMsg(e)}`;
    pushUiEvent({ type: 'REPORT', report: { message: msg, at: Date.now() } });
    return { ok: false, message: msg };
  }
  // 预检 BOSS 标签页是否可通信，避免启动后第一包就报 "Receiving end does not exist"
  const tabId = await queryActiveBossTabId();
  if (tabId == null) {
    const msg = '未找到可通信的 BOSS 标签页。请先打开 BOSS 直聘搜索页（zhipin.com），刷新页面后再点「开始」';
    pushUiEvent({ type: 'REPORT', report: { message: msg, at: Date.now() } });
    return { ok: false, message: msg };
  }

  const bridge = new ChromeContentScriptBridge(queryActiveBossTabId);
  const state = new TaskStateMachine(new ChromeStorageStatePersistence());

  activeAgent = agent;
  activeBridge = bridge;
  activeConfig = config;

  const taskId = `task_${Date.now()}`;

  const deps: OrchestratorDeps = {
    agent,
    bridge,
    state,
    // 截图必须指向当前 BOSS 标签页，而不是用户此刻聚焦的标签页：
    // captureVisibleTab 不带 tabId 时截的是「活动标签页」，用户切走会截错页面，
    // 导致薪资视觉判定 / D4 异常判定全部失效。
    // 工作流薪资截图：提高分辨率，确保反爬字体数字被 LLM 正确识别
    captureScreenshot: async () =>
      captureTabScreenshot((await queryActiveBossTabId()) ?? undefined, { maxWidth: 1920, quality: 0.85 }),
    emit: pushUiEvent,
    config,
    resumeFacts,
    listUrl: LIST_URL,
    today: todayStr(),
  };
  // 测试钩子：诊断面板「Workflow 测试台」可临时调整预检频率 / 超时 / 模拟卡死
  if (test) {
    if (typeof test.anomalyEvery === 'number') deps.anomalyEvery = test.anomalyEvery;
    if (typeof test.jobTimeoutMs === 'number') deps.jobTimeoutMs = test.jobTimeoutMs;
    if (test.forceHang) deps.testForceHang = true;
  }

  const orchestrator = new WorkflowOrchestrator(deps);
  activeOrchestrator = orchestrator;
  void orchestrator
    .run(taskId)
    .then(() => {
      // 任务结束（done / terminated）：置空引用，UI 的 GET_STATE 改从持久化读终态。
      // 若为 D4 暂停（paused 待续跑），保留引用供 RESUME_TASK 重启 run() 续跑。
      if (activeOrchestrator === orchestrator && orchestrator.getStateRecord().status !== 'paused') {
        activeOrchestrator = null;
      }
    })
    .catch((e) => handleRunFailure(e, orchestrator));
  return { ok: true, message: '任务已启动' };
}

/* ---------------------------------------------------------------------------
 * D3 截图 + LLM 校验（CS 在 DOM 校验失败时请求）
 * ------------------------------------------------------------------------- */
async function handleD3Verify(context: {
  bubble_count_before: number;
  opening_prefix: string;
}): Promise<unknown> {
  if (!activeAgent) {
    return { type: 'CS_ERROR', command: 'D3_VERIFY_REQUEST', message: '决策层未初始化' };
  }
  const tabId = await queryActiveBossTabId();
  try {
    const shot = await captureTabScreenshot(tabId ?? undefined);
    const d3 = await activeAgent.verifySend({ screenshot: shot, context });
    return d3.data; // { sent, error_type }
  } catch (e) {
    const msg = errMsg(e);
    console.warn(TAG, 'D3 verify failed', msg);
    return { sent: false, error_type: 'unknown' };
  }
}

/* ---------------------------------------------------------------------------
 * 单步超时：防止某一步（滚顶/截图/D7/DOM）挂死导致整个探针卡在"自检中"。
 * 超时即抛错，由调用处捕获并写入可见的失败行，而不是无限冻结 UI。
 * ------------------------------------------------------------------------- */
function withStepTimeout<T>(ms: number, label: string, p: Promise<T>): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`第[${label}]步超时（${ms}ms 无响应）`)), ms),
    ),
  ]);
}

/* ---------------------------------------------------------------------------
 * 分区切换自检（D7 微探针）：不真正切换，只把"真实环境每一步"用文字吐出来，
 * 让你无需 Console 即可定位"切不过去"的真因。
 * 关键改进：每一步都通过 SECTION_PROBE 事件实时推送到 🔧 面板（stateView 即时
 * 刷新），并给每步加单步超时——任何一步挂死都会立刻变成可见的"❌ 第X步超时"，
 * 不再出现"一直卡在自检中、毫无变化"的死寂。流程：决策层→定位标签→滚顶
 * →真实截图→真实 D7→真实 DOM 分区文本对照。
 * ------------------------------------------------------------------------- */
async function testSectionSwitchProbe(): Promise<{ ok: boolean; message: string; action?: string }> {
  const STEP_MS = 15000;
  const L: string[] = ['=== 分区切换自检（D7 微探针）==='];
  const emit = (): void => { pushUiEvent({ type: 'SECTION_PROBE', message: L.join('\n'), at: Date.now() }); };
  const step = (line: string): void => { L.push(line); emit(); };

  // 0) 启动即告知，避免面板停在"自检中"毫无反馈
  emit();

  // 1) 决策层（懒初始化，与 startTask 同路径；未启动任务也能用）
  let agent = activeAgent;
  if (!agent) {
    try {
      const cfg = await loadConfigFromChromeStorage();
      if (!cfg) {
        step('决策层：❌ 未找到配置，请先在配置中心保存全部配置');
        return { ok: false, action: 'no_config', message: L.join('\n') };
      }
      agent = await buildDecisionManager(cfg);
      activeAgent = agent;
      step('决策层：✅ 已初始化（从 chrome.storage 载入配置）');
    } catch (e) {
      step(`决策层：❌ 初始化失败（${errMsg(e)}）`);
      return { ok: false, action: 'agent_init_failed', message: L.join('\n') };
    }
  } else {
    step('决策层：✅ 已就绪（复用运行中实例）');
  }

  // 2) BOSS 标签页 + 桥
  let tabId: number | null = null;
  try {
    tabId = await withStepTimeout(STEP_MS, '查找BOSS标签', queryActiveBossTabId());
  } catch (e) {
    step(`查找 BOSS 标签：❌ 失败（${errMsg(e)}）`);
    tabId = null;
  }
  if (tabId == null) {
    step('BOSS 标签：❌ 未找到可通信的 BOSS 标签页。请打开 zhipin.com 搜索页并刷新后再试');
    return { ok: false, action: 'no_boss_tab', message: L.join('\n') };
  }
  const bridge = activeBridge ?? new ChromeContentScriptBridge(queryActiveBossTabId);
  step(`BOSS 标签：✅ 已定位（tabId=${tabId}）`);

  // 3) 分区 tab 为固定栏（吸顶），滚动后始终在视口内，无需滚回顶部，直接截图
  // 4) 真实截图
  let shot: string | null = null;
  try {
    shot = await withStepTimeout(STEP_MS, '截图', captureTabScreenshot(tabId ?? undefined));
    step(`② 截图：✅ 已截得可见视口（dataURL 长度 ${shot.length}）`);
  } catch (e) {
    step(`② 截图：❌ 失败（${errMsg(e)}）`);
  }
  if (!shot) {
    return { ok: false, action: 'screenshot_failed', message: L.join('\n') };
  }

  // 5) 真实 D7 视觉决策
  let out: { found: boolean; current_label?: string | null; next_label?: string | null; bbox_frac?: { x: number; y: number; w: number; h: number } | null; reason?: string } | null = null;
  try {
    const d7 = await withStepTimeout(STEP_MS, 'D7视觉决策', agent.locateSectionTab({ screenshot: shot, switched_tags: [] }));
    out = d7.data;
    L.push('③ D7 视觉决策（真实模型）：');
    L.push(`   found=${out.found}`);
    L.push(`   current_label=${out.current_label ?? 'null'}（模型识别的"当前选中分区"）`);
    L.push(`   next_label=${out.next_label ?? 'null'}（模型建议切到的"下一分区"）`);
    L.push(`   reason=${out.reason ?? 'null'}（模型判定依据）`);
    if (out.bbox_frac) {
      const b = out.bbox_frac;
      const xf = Math.min(0.999, Math.max(0, b.x + b.w / 2));
      const yf = Math.min(0.999, Math.max(0, b.y + b.h / 2));
      L.push(`   bbox_frac=(${b.x.toFixed(3)},${b.y.toFixed(3)},${b.w.toFixed(3)},${b.h.toFixed(3)})`);
      L.push(`   → 计算点击坐标 (xf=${xf.toFixed(3)}, yf=${yf.toFixed(3)})`);
    } else {
      L.push('   bbox_frac=null（模型未给出分区位置）');
    }
    emit();
  } catch (e) {
    step(`③ D7 视觉决策：❌ 失败（${errMsg(e)}）—— 可能未开启视觉能力 supportsVision`);
    return { ok: false, action: 'd7_failed', message: L.join('\n') };
  }

  // 6) CS 侧真实 DOM 分区文本（与模型结果对照，验证 clickByText 能否匹配到）
  try {
    const secRes = await withStepTimeout(STEP_MS, 'DOM分区读取', bridge.send({ type: 'LIST_JOB_SECTIONS' }));
    if (secRes.type === 'JOB_SECTIONS_LISTED') {
      L.push('④ 真实 DOM 分区文本（clickByText 可匹配的范围）：');
      L.push(`   当前=${secRes.current ?? 'null'}`);
      L.push(`   全部[${secRes.sections.length}]：${secRes.sections.join(' / ') || '（空）'}`);
      // 文本点击能否命中：next_label 是否在真实 DOM 分区里
      if (out?.next_label) {
        const hit = secRes.sections.some((s) => s === out!.next_label || s.includes(out!.next_label!) || out!.next_label!.includes(s));
        L.push(`   文本点击命中预测：${hit ? '✅ next_label 在真实分区中，clickByText 可点到' : '⚠ next_label 与真实分区文本不符，将回退坐标点击'}`);
      }
      // D7 漏看 tab（found=false）时，自动转 DOM+D5 兜底——这里用真实 D5 预测一次，证明兜底会切哪个
      if (out && !out.found) {
        const domCurrent = secRes.current ?? '';
        const domAvailable = secRes.sections.filter((s) => !!s && s !== domCurrent);
        if (domAvailable.length > 0) {
          try {
            const d5 = await withStepTimeout(STEP_MS, 'D5文本兜底', agent.switchTag({
              current_tag: domCurrent,
              stats: { scanned: secRes.sections.length, matched: 0, sent: 0, skipped: 0 },
              available_tags: domAvailable,
              user_config: { job_keywords: [], target_count: 0, total_sent: 0 },
            }));
            L.push('⑤ DOM+D5 兜底预测（视觉漏看时自动启用，不依赖视觉）：');
            L.push(`   可投分区[${domAvailable.length}]：${domAvailable.join(' / ')}`);
            L.push(`   D5 决定切到：${d5.data.next_tag ?? 'null'}（${d5.data.reason ?? ''}）`);
            emit();
          } catch (e) {
            L.push(`⑤ DOM+D5 兜底：⚠ D5 调用失败（${errMsg(e)}）`);
            emit();
          }
        } else {
          L.push('⑤ DOM 也无更多分区 → 与 D7 一致判定"已遍历完"');
          emit();
        }
      }
      emit();
    } else {
      step(`④ 真实 DOM 分区文本：⚠ 返回非预期类型（${secRes.type}）`);
    }
  } catch (e) {
    step(`④ 真实 DOM 分区文本：❌ 读取失败（${errMsg(e)}）`);
  }

  L.push('');
  L.push('判读：');
  L.push('  · 若 D7 found=true 且 next_label 在真实 DOM 分区中 → 自动切换会去点它（文本优先，坐标兜底）');
  L.push('  · 若 D7 found=false 但真实 DOM 还有未投分区 → 已自动转 DOM+D5 兜底（见 ⑤），按真实文本点击切换，不依赖视觉');
  L.push('  · 把本结果复制发给我，即可定位"切不过去"的真正原因');

  emit();
  return { ok: true, action: out?.found ? 'found_next' : 'no_next', message: L.join('\n') };
}

/* ---------------------------------------------------------------------------
 * 消息路由
 * ------------------------------------------------------------------------- */
function isSwEnvelope(raw: unknown): raw is Enveloped {
  const env = raw as { target?: unknown; msg?: unknown };
  return env.target === 'sw' && typeof env.msg === 'object' && env.msg !== null && 'type' in (env.msg as object);
}

async function handleSwCommand(cmd: SWCommand, sender?: browser.Runtime.MessageSender): Promise<unknown> {
  switch (cmd.type) {
    case 'START_TASK':
      return startTask(cmd.test);

    case 'TEST_RUN_ANOMALY': {
      if (!activeOrchestrator) {
        // 区分「从未启动」与「SW 重启丢了内存态但有持久化断点」
        const st = await loadPersistedState();
        if (st && st.status !== 'idle') {
          return {
            ok: false,
            action: 'sw_restarted_with_snapshot',
            message: `SW 已重启但任务断点仍在（${st.status}）。请重新点「启动任务」恢复，再模拟滑块`,
          };
        }
        return { ok: false, action: 'no_active_task', message: '当前没有运行中的任务。请先点「启动任务」，确认面板显示“启动成功”后再试' };
      }
      return { ok: true, action: await activeOrchestrator.forceAnomalyCheck() };
    }

    case 'TEST_SECTION_SWITCH': {
      return testSectionSwitchProbe();
    }

    case 'SALARY_DETECT': {
      return salaryDetect(cmd, sender);
    }

    case 'PAUSE_TASK': {
      if (activeOrchestrator) {
        activeOrchestrator.controller.paused = true;
        // ⚠️ 同步内存状态机（含持久化 checkpoint）：否则 GET_STATE 读到 running，
        // 「开始」防重入 / 「继续」判断都会错乱。
        await activeOrchestrator.state.pause('user_paused');
        // 立即推送 paused 状态：UI 计时立刻停止
        pushUiEvent({ type: 'TASK_STATE', state: activeOrchestrator.getStateRecord() });
        // 任务结束事件：用户主动暂停。编排器在轮询顶部见到 state.isPaused() 会再发一次，
        // 但 UI 这一刻就需要立即看到「为什么结束」，所以这里先推一条 user_paused，
        // 后续编排器再推时由 UI 覆盖（幂等）。
        pushUiEvent({
          type: 'TASK_END',
          status: 'paused',
          reason: 'user_paused',
          message: '用户已暂停任务',
          at: Date.now(),
        });
        return { ok: true, action: 'paused' };
      }
      // SW 重启丢内存态，但持久化断点仍是 running/paused：直接改持久化状态
      const st = await loadPersistedState();
      if (st && (st.status === 'running' || st.status === 'paused')) {
        await st.pause('sw_restarted');
        pushUiEvent({
          type: 'TASK_END',
          status: 'paused',
          reason: 'user_paused',
          message: '任务已标记暂停（后台重启后任务实际已停止，请点「开始」重新启动）',
          at: Date.now(),
        });
        return { ok: true, action: 'paused', message: '任务已标记暂停（后台重启后任务实际已停止，请点「开始」重新启动）' };
      }
      return { ok: false, action: 'no_active_task', message: '当前没有运行中的任务' };
    }

    case 'RESUME_TASK': {
      if (activeOrchestrator) {
        activeOrchestrator.controller.paused = false;
        // D4 pause（state.status=paused）时 run() 已提前返回，需要重新调用 run() 续跑
        if (activeOrchestrator.getStateRecord().status === 'paused') {
          const record = activeOrchestrator.getStateRecord();
          void activeOrchestrator
            .run(record.id)
            .then(() => {
              // 续跑结束：若终态非 paused 则清理引用（终态由持久化恢复显示）
              if (activeOrchestrator && activeOrchestrator.getStateRecord().status !== 'paused') {
                activeOrchestrator = null;
              }
            })
            .catch((e) => handleRunFailure(e, activeOrchestrator));
          return { ok: true, action: 'resumed', message: '已从暂停点继续运行' };
        }
        return { ok: true, action: 'resumed' };
      }
      const st = await loadPersistedState();
      if (st && (st.status === 'running' || st.status === 'paused')) {
        return { ok: false, action: 'sw_restarted', message: '任务已因后台重启中断，无法直接恢复，请点「开始」重新启动' };
      }
      return { ok: false, action: 'no_active_task', message: '当前没有运行中的任务' };
    }

    case 'TERMINATE_TASK': {
      if (activeOrchestrator) {
        activeOrchestrator.controller.terminated = true;
        // ⚠️ 同步内存状态机（含持久化 checkpoint）：否则 run() 返回后 .then 判断
        // status !== 'paused' 时内存仍是 running/paused，引用无法清空，任务无法重启。
        await activeOrchestrator.state.terminate();
        // 立即推送 terminated 状态（含 endedAt）：UI 计时立刻停止，不等 run() 收尾
        pushUiEvent({ type: 'TASK_STATE', state: activeOrchestrator.getStateRecord() });
        // 任务结束事件：用户主动终止。
        pushUiEvent({
          type: 'TASK_END',
          status: 'terminated',
          reason: 'user_terminated',
          message: '用户已终止任务',
          at: Date.now(),
        });
        return { ok: true, action: 'terminated' };
      }
      const st = await loadPersistedState();
      if (st && (st.status === 'running' || st.status === 'paused')) {
        await st.terminate();
        pushUiEvent({
          type: 'TASK_END',
          status: 'terminated',
          reason: 'user_terminated',
          message: '任务已终止（清理了后台重启遗留的状态）',
          at: Date.now(),
        });
        return { ok: true, action: 'terminated', message: '任务已终止（清理了后台重启遗留的状态）' };
      }
      return { ok: false, action: 'no_active_task', message: '当前没有运行中的任务' };
    }

    case 'GET_STATE': {
      if (activeOrchestrator) {
        return { ok: true, state: activeOrchestrator.getStateRecord(), persisted: false };
      }
      // 尝试从持久化读断点
      const st = await loadPersistedState();
      return {
        ok: true,
        state: st ? st.toTaskRecord() : null,
        persisted: !!st,
      };
    }

    case 'RESET_TASK': {
      // 1) 停掉活动编排器（若有），避免 reset 后 run() 的 loop 仍把计数写回持久化
      if (activeOrchestrator) {
        activeOrchestrator.controller.terminated = true;
        activeOrchestrator.controller.paused = false;
        try {
          await activeOrchestrator.state.reset();
        } catch {
          /* 内存态 reset 失败不阻塞清理 */
        }
        activeOrchestrator = null;
      }
      // 2) 彻底清除持久化的工作记录（已投递数 / 三层去重集合 / 报告）
      try {
        await new ChromeStorageStatePersistence().clear();
      } catch {
        /* 持久化清理失败不阻塞 */
      }
      // 3) 通知 BOSS 页面浮层隐藏并复位（不依赖用户从侧边栏点重置）
      const rt = await queryActiveBossTabId();
      if (rt != null) {
        try {
          await browser.tabs.sendMessage(rt, envelope('cs', { type: 'HIDE_OVERLAY' }));
        } catch {
          /* 浮层未挂载或标签页已关闭：忽略 */
        }
      }
      // 4) 推送 UI 事件：状态归零 + 清除「为什么结束」横幅 / 通知
      const idle: TaskRecord = {
        id: '',
        status: 'idle',
        startedAt: 0,
        endedAt: undefined,
        processed: 0,
        sent: 0,
        skipped: 0,
        failed: 0,
        current_tag: undefined,
        pause_reason: undefined,
        final_report: undefined,
      };
      pushUiEvent({ type: 'TASK_STATE', state: idle });
      pushUiEvent({ type: 'TASK_RESET', at: Date.now() });
      return {
        ok: true,
        action: 'reset',
        message: '工作记录已重置（已投递数 / 去重集合 / 报告均已清空，下次启动将重新开始）',
      };
    }

    default:
      return { ok: false, action: 'unknown_command' };
  }
}

/**
 * 薪资筛选检测（🔧 诊断面板「💰 薪资筛选检测」）：扫描当前页岗位，
 * 可读薪资走本地硬规则（仅薪资维度，屏蔽城市/学历/类型/关键词避免干扰结论），
 * 乱码/面议等不可读薪资由 D1 视觉判定（附薪资截图）。返回每岗的混合判定结果。
 */
async function salaryDetect(
  cmd: Extract<SWCommand, { type: 'SALARY_DETECT' }>,
  sender?: browser.Runtime.MessageSender,
): Promise<SalaryDetectResult> {
  const { jobs, config, rects } = cmd;
  if (!jobs || jobs.length === 0) {
    return { ok: true, results: [], message: '当前页未扫描到岗位' };
  }

  // 本地硬规则：仅看薪资（localSalaryVerdict 内部已屏蔽城市/学历/类型/关键词）
  const undecidedCount = jobs.filter((j) => !localSalaryVerdict(j, config).decided).length;

  // 截图裁剪：rects 由 content script 上报薪资元素视口位置，SW 有 tabs 权限可截图。
  // 用 sender.tab.id 明确截取发起请求的 BOSS 标签，避免截到其它窗口/标签。
  const screenshots: Array<{ job_index: number; data_url: string }> = [];
  const validRects = (rects || []).filter((r): r is SalaryDetectRect => r !== null);
  const debugMap: Record<number, SalaryDetectDebugInfo> = {};
  for (const r of validRects) {
    debugMap[r.job_index] = { rect: r, hasScreenshot: false };
  }

  if (undecidedCount > 0 && validRects.length > 0) {
    try {
      const tabId = typeof sender?.tab?.id === 'number' ? sender.tab.id : undefined;
      // 薪资检测对清晰度敏感：提高截图分辨率（1920 宽 / JPEG 0.85），避免 1024 压缩后薪资数字太小/模糊
      const fullShot = await captureTabScreenshot(tabId, { maxWidth: 1920, quality: 0.85 });
      const fullSize = await measureDataUrlSize(fullShot);
      for (const r of validRects) {
        try {
          // 薪资小图放大到 320x64 + 双线性平滑，保持原图颜色（grayscale 会抹掉细笔画导致 0/1/5 误读）
          const data_url = await cropImage(fullShot, r, {
            minOutputWidth: 320,
            minOutputHeight: 64,
            imageSmoothing: true,
            grayscale: false,
            quality: 0.9,
          });
          const cropSize = await measureDataUrlSize(data_url);
          screenshots.push({ job_index: r.job_index, data_url });
          debugMap[r.job_index] = {
            rect: r,
            screenshot: fullSize,
            crop: cropSize,
            hasScreenshot: true,
          };
        } catch (e) {
          const msg = errMsg(e);
          console.warn('[salaryDetect] 裁剪薪资区域失败', r.job_index, e);
          debugMap[r.job_index] = { rect: r, hasScreenshot: false, error: `裁剪失败：${msg}` };
        }
      }
    } catch (e) {
      const msg = errMsg(e);
      for (const r of validRects) {
        debugMap[r.job_index] = { rect: r, hasScreenshot: false, error: `截图失败：${msg}` };
      }
      return {
        ok: false,
        results: [],
        message: `截图失败：${msg}（content script 无截图权限，已改由 SW 截图；请确保扩展已授予"在所有网站上"权限，或先打开扩展侧边栏/控制台再试）`,
      };
    }
  }

  // LLM 视觉判定：仅对「本地不可读 + 有成功截图」的乱码岗调用 D1。
  // 关键修复：① 只挑有截图的岗（job_index 对齐，避免截图与岗位错位）；
  //          ② 分批≤5 调用，保证拼图清晰可读（之前 15 岗拼成一条长图，薪资被压成几像素→LLM 读不出→"无法确认"）。
  let llmResults: LlmSalaryResult[] | null = null;
  const cropByIndex: Record<number, string> = {};
  for (const s of screenshots) cropByIndex[s.job_index] = s.data_url;

  const undecidedWithShot = jobs
    .map((j, i) => ({ j, i }))
    .filter(({ j, i }) => !localSalaryVerdict(j, config).decided && cropByIndex[i] !== undefined);

  if (undecidedWithShot.length > 0) {
    let agent = activeAgent;
    if (!agent) {
      try {
        agent = await buildDecisionManager(config);
        activeAgent = agent;
      } catch (e) {
        return {
          ok: false,
          results: [],
          message: `薪资检测无法初始化 LLM：${errMsg(e)}（请先在配置中心填好 LLM Key 并连接测试通过）`,
        };
      }
    }
    const BATCH = 5;
    const collected: LlmSalaryResult[] = [];
    for (let b = 0; b < undecidedWithShot.length; b += BATCH) {
      const slice = undecidedWithShot.slice(b, b + BATCH);
      const batchJobs: JobBrief[] = slice.map(({ j }, k) => ({
        job_index: k,
        job_key: `det-${k}`,
        url: '',
        job_title: j.job_title,
        company_name: '',
        salary_range: j.salary_range,
        city: '',
        boss_active: '',
        jd_text: '',
        jd_fingerprint: '',
      }));
      const batchShots = slice.map(({ i }, k) => ({ job_index: k, data_url: cropByIndex[i] }));
      try {
        const d1 = await agent.screenJobs({
          user_config: {
            job_keywords: config.job_keywords ?? [],
            salary_ranges: config.salary_ranges,
            experience_years: config.experience_years ?? -1,
            boss_active_filter: config.boss_active_filter ?? [],
            cities: config.cities ?? [],
            education: config.education ?? [],
            identity_type: config.identity_type,
          },
          resume_summary: '',
          jobs: batchJobs,
          salary_screenshots: batchShots,
        });
        // 把局部 job_index 映射回全局 job_index
        const localResults = d1.data.results as LlmSalaryResult[];
        for (const r of localResults) {
          const globalIdx = slice[r.job_index]?.i;
          if (typeof globalIdx === 'number') {
            // 2026-08-23：把 D1 读出的 salary_text 一并带上，供薪资检测面板渲染"LLM 识别薪资"字段
            collected.push({ job_index: globalIdx, match: r.match, reason: r.reason, salary_text: r.salary_text });
          }
        }
      } catch (e) {
        return {
          ok: false,
          results: [],
          message: `LLM 视觉判定失败：${errMsg(e)}`,
        };
      }
    }
    llmResults = collected;
  }

  const results = buildSalaryDetectionResults(jobs, config, llmResults, debugMap, cropByIndex);
  return { ok: true, results };
}

/** 测量 dataURL 图片尺寸（用于 debug；Service Worker 无 Image，用 createImageBitmap） */
async function measureDataUrlSize(dataUrl: string): Promise<{ width: number; height: number }> {
  try {
    const resp = await fetch(dataUrl);
    const blob = await resp.blob();
    const bmp = await createImageBitmap(blob);
    const { width, height } = bmp;
    bmp.close?.();
    return { width, height };
  } catch {
    return { width: 0, height: 0 };
  }
}

browser.runtime.onMessage.addListener((raw: unknown, sender: browser.Runtime.MessageSender) => {
  if (!isSwEnvelope(raw)) return undefined;
  const msg = (raw as Enveloped).msg as
    | CSCommand
    | SWCommand
    | { type: 'D3_VERIFY_REQUEST'; context: { bubble_count_before: number; opening_prefix: string } }
    | { type: 'SEND_RESULT'; jobKey: string; sent: boolean; errorType?: string | null };

  // 来自 CS 的自发 SEND_RESULT（聊天页接管后回传）→ 交给桥接器解析 pending
  if (msg.type === 'SEND_RESULT') {
    activeBridge?.acceptSpontaneousSendResult(msg as Extract<CSResult, { type: 'SEND_RESULT' }>);
    return undefined;
  }

  // D3 截图 + LLM 校验请求（CS 发来，需返回 D3Output）
  if (msg.type === 'D3_VERIFY_REQUEST') {
    return handleD3Verify((msg as { context: { bubble_count_before: number; opening_prefix: string } }).context);
  }

  // UI 命令
  if (
    msg.type === 'START_TASK' ||
    msg.type === 'PAUSE_TASK' ||
    msg.type === 'RESUME_TASK' ||
    msg.type === 'TERMINATE_TASK' ||
    msg.type === 'GET_STATE' ||
    msg.type === 'RESET_TASK' ||
    msg.type === 'TEST_RUN_ANOMALY' ||
    msg.type === 'TEST_SECTION_SWITCH' ||
    msg.type === 'SALARY_DETECT'
  ) {
    return handleSwCommand(msg as SWCommand, sender);
  }

  return undefined;
});

/* ---------------------------------------------------------------------------
 * 启动
 * ------------------------------------------------------------------------- */
registerKeepalive();

// 点击工具栏图标 → 直接打开 Side Panel 控制台（而不是 popup 占位页）。
// Chrome 116+ 支持 openPanelOnActionClick；低版本静默跳过，用户可右键图标或
// 从扩展详情页「侧边栏」入口打开，或点 popup 里的「打开任务控制台」按钮。
try {
  const sp = (browser as unknown as { sidePanel?: { setPanelBehavior: (b: { openPanelOnActionClick: boolean }) => Promise<void> } })
    .sidePanel;
  if (sp && typeof sp.setPanelBehavior === 'function') {
    void sp.setPanelBehavior({ openPanelOnActionClick: true });
  }
} catch {
  /* 低版本 Chrome 无 sidePanel API，忽略 */
}
console.log(TAG, 'Service Worker loaded, keepalive registered');
