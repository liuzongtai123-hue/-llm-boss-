// ============================================================================
// workflow.test.ts —— 固化 Workflow 编排器测试
//
// 全部走依赖注入：FakeAgent（D1-D5 假实现）+ FakeBridge（CSCommand→CSResult 映射）
// + MemoryStatePersistence。覆盖：
//   1) 完整跑 5 个岗位不中断（达成目标数 → done）
//   2) N10 异常检查：命中疑似信号 → D4 → pause_and_notify → 任务暂停
//   3) N11 标签切换：候选耗尽 → D7 视觉优先，漏看转 DOM+D5 兜底 → 切标签；切标签后已投不重复
//   4) 单岗 60 秒超时熔断：卡住的岗位被跳过，继续下一岗，任务不挂死
// ============================================================================
import { describe, it, expect, vi } from 'vitest';

// webextension-polyfill 在 Node 下会因"非扩展环境"抛错；测试用假实现替换
vi.mock('webextension-polyfill', () => ({
  default: {
    runtime: {
      sendMessage: vi.fn(),
      onMessage: { addListener: vi.fn() },
      onConnect: { addListener: vi.fn() },
      connect: vi.fn(),
    },
    tabs: {
      sendMessage: vi.fn(),
      query: vi.fn(async () => [] as unknown[]),
      // N7 新标签页详情投递依赖
      create: vi.fn(async (opts: { url?: string }) => ({ id: 999, url: opts?.url, status: 'complete' })),
      get: vi.fn(async (tabId: number) => ({ id: tabId, status: 'complete' })),
      remove: vi.fn(),
      update: vi.fn(),
    },
    alarms: { create: vi.fn(), onAlarm: { addListener: vi.fn() } },
  },
}));

import {
  WorkflowOrchestrator,
  type DecisionAgent,
  type ContentScriptBridge,
  type OrchestratorDeps,
} from './workflow';
import { LLMUnavailableError } from '../llm/adapter';
import { TaskStateMachine, MemoryStatePersistence } from './task-state';
import type {
  CSCommand,
  CSResult,
} from '../shared/messaging';
import type {
  D1Input,
  D1Output,
  D4Output,
  D6Input,
  JobBrief,
  ConfigRecord,
  ResumeFacts,
  DecisionResult,
} from '../shared/types';

/* ---------- 工具 ---------- */
function dec<T>(node: any, data: T): DecisionResult<T> {
  return { node, data, raw: '', latencyMs: 1, fromCache: false };
}

function makeCandidates(n: number, prefix = 'cand'): JobBrief[] {
  return Array.from({ length: n }, (_, i) => ({
    job_index: i,
    job_key: `${prefix}_${i}`,
    url: `http://x/${prefix}_${i}`,
    job_title: `岗位${i}`,
    company_name: 'C',
    salary_range: '15-25K',
    city: '北京',
    boss_active: '活跃',
    jd_text: '',
    jd_fingerprint: '',
  }));
}

/* ---------- 假决策层 ---------- */
class FakeAgent implements DecisionAgent {
  matchAll = true;
  d4: D4Output = { is_risk: false, type: 'false_alarm', action: 'continue' };
  /** D4 风控判定抛错（模拟 LLM 挂了、看不出是不是真风控） */
  d4Throw = false;
  d5NextTag: string | null = null;
  /** D5 决策抛错（模拟 LLM 不可用） */
  d5Throw = false;
  /** D1 整批筛选抛 LLMUnavailableError（模拟 LLM 连接不稳定导致整批跳过） */
  d1Throw = false;
  hangGenerate = false;
  /** D2 生成开场白抛 LLMUnavailableError（模拟 LLM 连接不稳定） */
  d2Throw = false;
  /** 2026-08-24 新增：第 1 步「模型握手」返回什么结果（默认成功 true） */
  pingLlmResult: boolean = true;
  /** D6 页面操作决策：默认一次 done（带完成证据） */
  d6Action: 'done' | 'fail' = 'done';
  /** done 时附带的完成证据文本；置 null 模拟"无证据宣称完成"（应被编排器驳回） */
  d6Evidence: string | null = '实习';
  /** D6 操作计划：按调用顺序逐次返回（如先 hover 入口再 done）；耗尽后回落到 done */
  d6Plan: Array<{ action: string; target_text?: string; evidence_text?: string }> = [];
  calls: Record<string, number> = {};

  async screenJobs(input: D1Input): Promise<DecisionResult<D1Output>> {
    this.calls['D1'] = (this.calls['D1'] ?? 0) + 1;
    // d1Throw=true 模拟 D1 整批筛选连续抛 LLMUnavailableError（截图 2026-08-23 真实场景：
    // qwen-vl-plus 在多图+长 JD 复合任务中常返回 JSON `{}` → LLMParseError/ContractError），
    // 用于验证 D1 失败连续计数升级 NOTIFY 错误级 + 跳过本批续跑逻辑。
    if (this.d1Throw) throw new LLMUnavailableError('D1 simulate LLM unavailable');
    const results = input.jobs.map((_, i) => ({ job_index: i, match: this.matchAll, reason: 'ok', confidence: 0.9 }));
    return dec('D1', { results });
  }
  async generateOpening(): Promise<DecisionResult<string>> {
    this.calls['D2'] = (this.calls['D2'] ?? 0) + 1;
    if (this.hangGenerate) return new Promise<DecisionResult<string>>(() => {}); // 永不 resolve（模拟卡死）
    if (this.d2Throw) throw new LLMUnavailableError('D2 simulate LLM unavailable');
    return dec('D2', '您好，我是候选人');
  }
  async verifySend(): Promise<DecisionResult<any>> {
    return dec('D3', { sent: true, error_type: null });
  }
  async detectAnomaly(): Promise<DecisionResult<D4Output>> {
    this.calls['D4'] = (this.calls['D4'] ?? 0) + 1;
    if (this.d4Throw) throw new LLMUnavailableError('D4 simulate LLM unavailable');
    return dec('D4', this.d4);
  }
  async switchTag(): Promise<DecisionResult<any>> {
    this.calls['D5'] = (this.calls['D5'] ?? 0) + 1;
    if (this.d5Throw) throw new Error('D5 simulate LLM unavailable');
    return dec('D5', { next_tag: this.d5NextTag, reason: 'ok' });
  }
  /** D7 视觉定位结果；d7Throw=true 模拟视觉不可用/失败 */
  d7Result: any = null;
  d7Throw = false;
  /** D7 结果序列：按调用次数依次返回，用尽后固定返回最后一项。
   *  用于模拟「决策调用 → 确认调用」两次 D7 交互（纯视觉切换路径） */
  d7Sequence: any[] | null = null;
  d7SeqIdx = 0;
  async locateSectionTab(): Promise<DecisionResult<any>> {
    this.calls['D7'] = (this.calls['D7'] ?? 0) + 1;
    if (this.d7Throw) throw new Error('vision unavailable');
    if (this.d7Sequence && this.d7Sequence.length > 0) {
      const item = this.d7Sequence[Math.min(this.d7SeqIdx, this.d7Sequence.length - 1)];
      this.d7SeqIdx += 1;
      return dec('D7', item);
    }
    return dec(
      'D7',
      this.d7Result ?? { found: false, current_label: null, next_label: null, bbox_frac: null, reason: 'no section found' },
    );
  }
  /** 2026-08-24 新增：第 1 步「模型握手」返回 pingLlmResult（默认 true） */
  async pingLlm(): Promise<boolean> {
    return this.pingLlmResult;
  }
  async decidePageAction(input: D6Input): Promise<DecisionResult<any>> {
    this.calls['D6'] = (this.calls['D6'] ?? 0) + 1;
    if (this.d6Action === 'fail') {
      return dec('D6', { action: 'fail', reason: '目标无法达成' });
    }
    const plan = this.d6Plan[this.calls['D6'] - 1];
    if (plan) {
      return dec('D6', { ...plan, reason: '按计划执行' });
    }
    return dec('D6', {
      action: 'done',
      reason: '已选中目标',
      evidence_text: this.d6Evidence ?? undefined,
    });
  }
}

/* ---------- 假桥接 ---------- */
class FakeBridge implements ContentScriptBridge {
  sentCommands: CSCommand[] = [];
  discoverCalls: Array<{ communicatedToday?: string[] }> = [];
  spontaneous: any[] = [];

  constructor(private responder: (cmd: CSCommand) => CSResult) {}

  async send<T extends CSResult = CSResult>(cmd: CSCommand): Promise<T> {
    this.sentCommands.push(cmd);
    const r = this.responder(cmd);
    if (r.type === 'CS_ERROR') throw new Error(`CS_ERROR: ${r.message}`);
    return r as T;
  }
  async sendToTab<T extends CSResult = CSResult>(_tabId: number, cmd: CSCommand): Promise<T> {
    return this.send(cmd);
  }
  async sendWithHandoff(
    cmd: Extract<CSCommand, { type: 'SEND' | 'SEND_DETAIL_TAB' }>,
    _targetTabId?: number,
  ): Promise<Extract<CSResult, { type: 'SEND_RESULT' }>> {
    this.sentCommands.push(cmd);
    const r = this.responder(cmd);
    return r as Extract<CSResult, { type: 'SEND_RESULT' }>;
  }
  async getActiveTabId(): Promise<number | null> {
    return 1;
  }
  acceptSpontaneousSendResult(res: any): void {
    this.spontaneous.push(res);
  }
}

/* ---------- 配置 / deps 构造 ---------- */
function makeConfig(over: Partial<ConfigRecord> = {}): ConfigRecord {
  return {
    id: 'default',
    // 注：编排器流程测试默认不限关键词，避免本地硬校验（hard-filter）干扰主流程；
    // 硬校验拦截行为由 hard-filter.test.ts 与 workflow 测试 7 专门覆盖。
    job_keywords: [],
    blocked_keywords: [],
    salary_ranges: {},
    experience_years: -1,
    boss_active_filter: [],
    identity_type: 'intern',
    education: ['本科'],
    cities: ['北京'],
    target_count: 5,
    daily_limit: 150,
    llm: { protocol: 'openai', baseUrl: 'x', encryptedApiKey: 'y', model: 'm', supportsVision: true, temperature: 0.7, maxTokens: 500, timeoutMs: 30000 } as any,
    updatedAt: 0,
    ...over,
  };
}

function buildDeps(opts: {
  agent: FakeAgent;
  bridge: FakeBridge;
  config?: ConfigRecord;
  anomalyEvery?: number;
  jobTimeoutMs?: number;
  /** 共享持久化（跨 run 模拟 SW 重启 / 任务重启） */
  persistence?: InstanceType<typeof MemoryStatePersistence>;
}): OrchestratorDeps {
  return {
    agent: opts.agent,
    bridge: opts.bridge,
    state: new TaskStateMachine(opts.persistence ?? new MemoryStatePersistence()),
    captureScreenshot: async () => 'data:image/jpeg;base64,xxx',
    emit: () => {},
    config: opts.config ?? makeConfig(),
    resumeFacts: { raw_text: '', identity_type: 'intern', summary: '', highlights: [] } as ResumeFacts,
    listUrl: 'https://www.zhipin.com/web/geek/job',
    today: '2026-08-12',
    anomalyEvery: opts.anomalyEvery ?? 10,
    jobTimeoutMs: opts.jobTimeoutMs ?? 60000,
    postReturnDelayMs: 0,
    navigateDelayMs: 0,
  };
}

/** 默认 responder：DISCOVER 按 communicatedToday 过滤（模拟第三重去重），其余正常 */
function defaultResponder(opts: { discoverCount?: number; precheckSignal?: string | null } = {}) {
  let discoverCalls = 0;
  return (cmd: CSCommand): CSResult => {
    switch (cmd.type) {
      case 'PING':
        return { type: 'PONG', url: 'https://www.zhipin.com/job_detail/xxx.html', readyState: 'complete' };
      case 'DISCOVER_JOBS': {
        discoverCalls += 1;
        const comm = new Set(cmd.communicatedToday ?? []);
        const session = new Set(cmd.sessionSeenKeys ?? []);
        // 限制前 N 次返回 5 个（用于超时测试的"首轮后无候选"边界）
        const cap = opts.discoverCount != null && discoverCalls > opts.discoverCount ? 0 : 5;
        const cands = makeCandidates(cap).filter(
          (c) => !comm.has(c.job_key) && !session.has(c.job_key),
        );
        return {
          type: 'JOBS_DISCOVERED',
          candidates: cands,
          stats: { scrollCount: 1, totalSeen: cap, matched: cap, deduped: 0, exitReason: 'candidates_full' },
          dedupLogs: [],
        };
      }
      case 'EXTRACT_JD':
        return {
          type: 'JD_EXTRACTED',
          brief: {
            job_index: 0,
            job_key: cmd.jobKey || 'jk',
            url: cmd.url,
            job_title: '岗位',
            company_name: 'C',
            salary_range: '',
            city: '',
            boss_active: '',
            // 非空 JD（≥20 字），避免触发 JD 过短降级模板干扰主流程测试
            jd_text: '负责前端开发工作，要求本科及以上学历，有相关项目经验。',
            jd_fingerprint: '',
            // 模拟 N4 正常缓存 detail_url（2026-08-21 起缺失时不再回退面板，直接跳过）
            detail_url: 'https://www.zhipin.com/job_detail/cached_default.html?securityId=DEFAULT&ka=company_more_job_default',
          },
        };
      case 'NAVIGATE_LIST':
        return { type: 'PONG', url: 'https://www.zhipin.com/web/geek/job', readyState: 'complete' };
      case 'SET_BOSS_FILTERS':
        return { type: 'FILTERS_APPLIED', signals: [] };
      case 'RETURN_TO_LIST':
        // 模拟「立即沟通」触发的整页跳转：真的发生了导航，编排器应继续恢复进度
        return { type: 'RETURNED', navigated: true };
      case 'RESTORE_LIST_PROGRESS':
        // 模拟 CS 按保存的进度把懒加载卡片补回并复位滚动条
        return {
          type: 'LIST_PROGRESS_RESTORED',
          restored: true,
          reason: 'ok',
          scrolls: 1,
          cardCount: 5,
          targetCardCount: 5,
          scrollY: 100,
          targetScrollY: 100,
        };
      case 'LIST_JOB_SECTIONS':
        return { type: 'JOB_SECTIONS_LISTED', sections: ['推荐', '后端开发'], current: '推荐' };
      case 'CHECK_LIST_READY':
        // 模拟列表已就绪（测试环境固定返回就绪，避免轮询空转）
        return { type: 'LIST_READY', ready: true, cardCount: 5 };
      case 'SWITCH_TAG':
        return { type: 'TAG_SWITCHED', url: 'https://www.zhipin.com/web/geek/job', readyState: 'complete' };
      case 'SCROLL_TO_TOP':
        return { type: 'SCROLLED_TOP' };
      case 'PRECHECK_ANOMALY':
        return {
          type: 'ANOMALY_SIGNAL',
          signal: (opts.precheckSignal ?? null) as any,
          detail: { matchedText: null, matchedBy: null, excludedRegions: 0 },
        };
      case 'GET_UI_SNAPSHOT':
        return {
          type: 'UI_SNAPSHOT',
          // 模拟"目标值已选中"：含实习(selected=true)，供 D6 done 证据校验通过
          items: [
            { index: 0, text: '筛选', tag: 'DIV', selected: false },
            { index: 1, text: '实习', tag: 'LI', selected: true },
          ],
          count: 2,
        };
      case 'EXEC_UI_ACTION':
        return { type: 'UI_ACTION_DONE', ok: true, selected: false, detail: 'ok' };
      case 'GET_DETAIL_URL':
        return {
          type: 'DETAIL_URL',
          url: 'https://www.zhipin.com/job_detail/xxx.html?securityId=FAKE&ka=company_more_job_xxx',
        };
      case 'SEND':
      case 'SEND_DETAIL_TAB':
        return { type: 'SEND_RESULT', jobKey: cmd.job.job_key, sent: true, errorType: null };
      default:
        return { type: 'CS_ERROR', command: cmd.type, message: '?' };
    }
  };
}

/* ===========================================================================
 * 测试
 * =========================================================================== */
describe('WorkflowOrchestrator', () => {
  it('1) 完整跑 5 个岗位不中断（达成目标数 → paused）', async () => {
    const agent = new FakeAgent();
    const bridge = new FakeBridge(defaultResponder());
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 5 }) });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_1');

    expect(deps.state.status).toBe('paused');
    expect(deps.state.sent).toBe(5);
    expect(agent.calls['D1']).toBeGreaterThanOrEqual(1);
    // 导航发生一次；页面筛选走 D6 LLM 循环（GET_UI_SNAPSHOT ≥1），不再用规则式 SET_BOSS_FILTERS
    expect(bridge.sentCommands.filter((c) => c.type === 'NAVIGATE_LIST').length).toBe(1);
    expect(bridge.sentCommands.filter((c) => c.type === 'SET_BOSS_FILTERS').length).toBe(0);
    expect(bridge.sentCommands.filter((c) => c.type === 'GET_UI_SNAPSHOT').length).toBeGreaterThanOrEqual(1);
    expect(agent.calls['D6']).toBeGreaterThanOrEqual(1);
    // 恰好 5 次发送；每岗 SEND 前都会回列表（防发错会话），故 RETURN_TO_LIST ≥5 次
    expect(bridge.sentCommands.filter((c) => (c.type === 'SEND' || c.type === 'SEND_DETAIL_TAB')).length).toBe(5);
    const retCmds = bridge.sentCommands.filter((c) => c.type === 'RETURN_TO_LIST');
    expect(retCmds.length).toBeGreaterThanOrEqual(5);
    // 关键：RETURN_TO_LIST 必须带筛选参数 URL（回到筛选页而非默认列表）
    const retFirst = retCmds[0] as any;
    expect(retFirst.url).toContain('city=101010100');
    expect(retFirst.url).toContain('jobType=1902');
    expect(retFirst.url).toContain('degree=203');
    // 关键：每个 SEND 命令之前都必须有 RETURN_TO_LIST（防把开场白发进上一岗的会话）
    const types = bridge.sentCommands.map((c) => c.type);
    let sawReturn = 0;
    for (const t of types) {
      if (t === 'RETURN_TO_LIST') sawReturn += 1;
      if (t === 'SEND') expect(sawReturn).toBeGreaterThan(0);
    }
  });

  it('2) N10 异常检查：命中疑似信号 → D4 → pause_and_notify → 暂停', async () => {
    const agent = new FakeAgent();
    agent.d4 = { is_risk: true, type: 'captcha', action: 'pause_and_notify' };
    const bridge = new FakeBridge(defaultResponder({ precheckSignal: 'suspected_captcha' }));
    // anomalyEvery=1：每个岗位后都预检，首个岗位即触发
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 1 });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_2');

    expect(deps.state.status).toBe('paused');
    expect(deps.state.pauseReason).toBe('captcha');
    expect(agent.calls['D4']).toBeGreaterThanOrEqual(1);
    expect(agent.calls['D1']).toBeGreaterThanOrEqual(1);
  });

  it('3b) N11 切换：D7 给出下一分区 → 文本精准点击（EXEC_UI_ACTION click target_text）→ 确认切成功返回 true', async () => {
    const agent = new FakeAgent();
    // 第一次 D7 = 决策（切到后端开发）；第二次 D7 = 确认（已切到后端开发）
    agent.d7Sequence = [
      { found: true, current_label: '推荐', next_label: '后端开发', bbox_frac: { x: 0.2, y: 0.05, w: 0.12, h: 0.04 }, reason: '视觉决策切后端开发' },
      { found: true, current_label: '后端开发', next_label: null, bbox_frac: null, reason: '确认已切到后端开发' },
    ];
    // 默认 responder 让 EXEC_UI_ACTION ok:true → 走文本点击主路径，不回退 CLICK_AT
    const bridge = new FakeBridge(defaultResponder());
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    const ok = await (orch as any).trySwitchTag(new Set());

    expect(ok).toBe(true);
    expect(agent.calls['D7']).toBe(2); // 决策 + 确认
    const execClicks = bridge.sentCommands.filter((c) => c.type === 'EXEC_UI_ACTION' && c.action === 'click');
    expect(execClicks.length).toBeGreaterThanOrEqual(1);
    expect(execClicks[0]).toMatchObject({ type: 'EXEC_UI_ACTION', action: 'click', target_text: '后端开发' });
    // 主路径成功：不应回退到坐标点击
    expect(bridge.sentCommands.some((c) => c.type === 'CLICK_AT')).toBe(false);
  });

  it('3c) D7 视觉决策：定位到用户自定义分区名（互联网产品）并文本点击切换', async () => {
    const agent = new FakeAgent();
    agent.d7Sequence = [
      { found: true, current_label: '推荐', next_label: '互联网产品', bbox_frac: { x: 0.2, y: 0.05, w: 0.12, h: 0.04 }, reason: '视觉找到自定义分区' },
      { found: true, current_label: '互联网产品', next_label: null, bbox_frac: null, reason: '确认已切到互联网产品' },
    ];
    const bridge = new FakeBridge(defaultResponder());
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    const ok = await (orch as any).trySwitchTag(new Set());

    expect(ok).toBe(true);
    expect(agent.calls['D7']).toBe(2); // 决策 + 确认
    // 不再依赖任何写死的标签名；用户自定义分区"互联网产品"也能定位并切换
    expect(agent.calls['D5'] ?? 0).toBe(0); // 纯视觉路径不调 D5 文本决策
    const execClicks = bridge.sentCommands.filter((c) => c.type === 'EXEC_UI_ACTION' && c.action === 'click');
    expect(execClicks.length).toBeGreaterThanOrEqual(1);
    expect(execClicks[0]).toMatchObject({ type: 'EXEC_UI_ACTION', action: 'click', target_text: '互联网产品' });
    expect(bridge.sentCommands.some((c) => c.type === 'CLICK_AT')).toBe(false);
  });

  it('3d) D7 确认读不出当前分区（视觉盲区）→ 信任 LLM 决策继续，返回 true 不终止任务（2026-08-16 修复）', async () => {
    const agent = new FakeAgent();
    // 决策要切后端开发；点击后 confirm_only 读不出 current_label（空串=本套页面已知视觉盲区）
    agent.d7Sequence = [
      { found: true, current_label: '推荐', next_label: '后端开发', bbox_frac: { x: 0.2, y: 0.05, w: 0.12, h: 0.04 }, reason: '决策切后端开发' },
      { found: true, current_label: '', next_label: null, bbox_frac: null, reason: '确认：读不出当前分区（盲区）' },
    ];
    const bridge = new FakeBridge(defaultResponder());
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    const ok = await (orch as any).trySwitchTag(new Set());
    // 2026-08-16：D7 已决策 found=true next=X 且代码已按 X 点击 → 信任 LLM 决策继续，
    // 确认读不出只记日志，绝不因视觉盲区把任务判死（此前 return false 导致"到了 D7 就终止"）
    expect(ok).toBe(true);
    expect(agent.calls['D7']).toBe(2); // 决策 + 确认（确认仅观测）
    // 文本点击仍发生（主路径），不回退坐标点击
    const execClicks = bridge.sentCommands.filter((c) => c.type === 'EXEC_UI_ACTION' && c.action === 'click');
    expect(execClicks.length).toBeGreaterThanOrEqual(1);
    expect(bridge.sentCommands.some((c) => c.type === 'CLICK_AT')).toBe(false);
  });

  it('3g) D7 把「当前/已投分区」误当 next → 不点空操作，重试 D7 直到给出新分区（2026-08-16 修复，报告实证场景）', async () => {
    const agent = new FakeAgent();
    // 第一次 D7：把已投的「互联网产品经理」当 next（视觉分不清选中态）——正是报告第 4 轮场景；
    // 重试后才给出真正的未投分区「电气/自动化」；第三次是确认
    agent.d7Sequence = [
      { found: true, current_label: '互联网产品经理(北京)', next_label: '互联网产品经理(北京)', bbox_frac: { x: 0.2, y: 0.05, w: 0.12, h: 0.04 }, reason: '误把当前分区当 next' },
      { found: true, current_label: '互联网产品经理(北京)', next_label: '电气/自动化(北京)', bbox_frac: { x: 0.35, y: 0.05, w: 0.14, h: 0.04 }, reason: '重试后给出新分区' },
      { found: true, current_label: '电气/自动化(北京)', next_label: null, bbox_frac: null, reason: '确认已切到' },
    ];
    const bridge = new FakeBridge(defaultResponder());
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    // 传入已投集合（当前停在互联网产品经理(北京)）
    const ok = await (orch as any).trySwitchTag(new Set(['互联网产品经理(北京)']));
    expect(ok).toBe(true);
    expect(agent.calls['D7']).toBe(3); // 决策(误判) + 重试决策 + 确认
    // 绝不点空操作「互联网产品经理(北京)」；只点真正的新分区
    const execClicks = bridge.sentCommands.filter((c) => c.type === 'EXEC_UI_ACTION' && c.action === 'click');
    expect(execClicks.length).toBe(1);
    expect(execClicks[0]).toMatchObject({ type: 'EXEC_UI_ACTION', action: 'click', target_text: '电气/自动化(北京)' });
    expect(bridge.sentCommands.some((c) => c.type === 'CLICK_AT')).toBe(false);
  });

  it('3e) 文本点击失败 → 回退 CLICK_AT 坐标点击 → 确认切成功返回 true', async () => {
    const agent = new FakeAgent();
    agent.d7Sequence = [
      { found: true, current_label: '推荐', next_label: '后端开发', bbox_frac: { x: 0.2, y: 0.05, w: 0.12, h: 0.04 }, reason: '视觉决策切后端开发' },
      { found: true, current_label: '后端开发', next_label: null, bbox_frac: null, reason: '确认已切到后端开发' },
    ];
    const bridge = new FakeBridge((cmd): CSResult => {
      // 模拟"文本点击未命中"（如分区文本与 D7 标签不完全一致）→ 走坐标兜底
      if (cmd.type === 'EXEC_UI_ACTION') return { type: 'UI_ACTION_DONE', ok: false, selected: false, detail: '未找到可点击元素' };
      if (cmd.type === 'CLICK_AT') return { type: 'CLICKED_AT', ok: true };
      return defaultResponder()(cmd);
    });
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    const ok = await (orch as any).trySwitchTag(new Set());
    expect(ok).toBe(true);
    expect(agent.calls['D7']).toBe(2);
    // 文本点击失败 → 回退坐标点击，且坐标由 bbox_frac 中点换算
    const execClicks = bridge.sentCommands.filter((c) => c.type === 'EXEC_UI_ACTION' && c.action === 'click');
    expect(execClicks.length).toBeGreaterThanOrEqual(1);
    expect(execClicks[0]).toMatchObject({ type: 'EXEC_UI_ACTION', action: 'click', target_text: '后端开发' });
    const clicks = bridge.sentCommands.filter((c) => c.type === 'CLICK_AT');
    expect(clicks.length).toBe(1);
    // 中心点：xf = 0.2 + 0.12/2 = 0.26；yf = 0.05 + 0.04/2 = 0.07
    expect((clicks[0] as any).xf).toBeCloseTo(0.26, 2);
    expect((clicks[0] as any).yf).toBeCloseTo(0.07, 2);
  });

  it('3f) N11 兜底：D7 漏看(found=false) → LIST_JOB_SECTIONS + D5 → 强制按 DOM 顺序第一个分区文本点击切成功返回 true', async () => {
    const agent = new FakeAgent();
    // D7 视觉漏看 tab（found=false）——正是用户反馈的"截图拍到了期望职位却没点"场景
    agent.d7Result = { found: false, current_label: null, next_label: null, bbox_frac: null, reason: '视觉未识别到 tab 栏' };
    // D5 即便从 DOM 可投列表里挑了「后端开发」(在「前端开发」之后)，编排器也必须禁止跳序、
    // 强制取 DOM 顺序第一个「前端开发」——与 3i 的"禁止跳序"铁律一致（2026-08-19 用户报告）。
    agent.d5NextTag = '后端开发'; // 故意给一个跳过靠前分区的选择，验证编排器会回退到第一个
    let listCalls = 0;
    const bridge = new FakeBridge((cmd): CSResult => {
      if (cmd.type === 'LIST_JOB_SECTIONS') {
        listCalls += 1;
        // 第一次扫描：当前=推荐，可投=前端开发/后端开发；确认扫描：已切到后端开发
        if (listCalls === 1) return { type: 'JOB_SECTIONS_LISTED', sections: ['推荐', '前端开发', '后端开发'], current: '推荐' };
        return { type: 'JOB_SECTIONS_LISTED', sections: ['推荐', '前端开发', '后端开发'], current: '后端开发' };
      }
      return defaultResponder()(cmd);
    });
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    const ok = await (orch as any).trySwitchTag(new Set());

    expect(ok).toBe(true);
    expect(agent.calls['D7']).toBe(1); // 仅决策调用一次；视觉漏看后转 DOM 兜底（确认用 DOM 扫描，不再调 D7）
    expect(agent.calls['D5']).toBe(1); // 兜底路径调 D5 文本决策
    const allClicks = bridge.sentCommands.filter((c) => c.type === 'EXEC_UI_ACTION' && c.action === 'click');
    // 展开「更多」（mock 中无此按钮但 clickByText 会返回 ok），然后按 DOM 顺序切到第一个「前端开发」，再关闭「更多」
    // 关键：禁止跳序——即使 D5 给了「后端开发」，也必须点 DOM 顺序第一个「前端开发」
    const targetClicks = allClicks.filter((c) => (c as any).target_text === '前端开发');
    expect(targetClicks.length).toBe(1);
    expect(targetClicks[0]).toMatchObject({ type: 'EXEC_UI_ACTION', action: 'click', target_text: '前端开发' });
    // 绝不得跳序点到「后端开发」
    const skippedClicks = allClicks.filter((c) => (c as any).target_text === '后端开发');
    expect(skippedClicks.length).toBe(0);
    expect(bridge.sentCommands.some((c) => c.type === 'CLICK_AT')).toBe(false); // 文本精准点击，不回退坐标
  });

  /**
   * 回归：D5 自由推理曾幻觉"total_sent 接近 target_count 就 end"导致 1/30 sent 任务过早结束
   * （2026-08-19 用户报告）。此时 D5 返回 next_tag=null 是错的，编排器必须有硬兜底：
   * available_tags 非空且 total_sent < target_count 时强制取第一个，任务继续推进。
   */
  it('3h) N11 兜底防御：D5 幻觉返回 null 时不能提前结束，必须取 DOM 顺序第一个可用分区', async () => {
    const agent = new FakeAgent();
    agent.d7Result = { found: false, current_label: null, next_label: null, bbox_frac: null, reason: 'D7 漏看' };
    agent.d5NextTag = null; // D5 幻觉"今天差不多了，结束任务" ← 这就是 1/30 sent 的现场
    let listCalls = 0;
    const bridge = new FakeBridge((cmd): CSResult => {
      if (cmd.type === 'LIST_JOB_SECTIONS') {
        listCalls += 1;
        if (listCalls === 1) return { type: 'JOB_SECTIONS_LISTED', sections: ['推荐', '前端开发', '后端开发'], current: '推荐' };
        return { type: 'JOB_SECTIONS_LISTED', sections: ['推荐', '前端开发', '后端开发'], current: '前端开发' };
      }
      return defaultResponder()(cmd);
    });
    const deps = buildDeps({
      agent,
      bridge,
      config: makeConfig({ target_count: 100 }), // 关键：target=100 而 sent=0，D5 说不应结束
      anomalyEvery: 100,
    });
    const orch = new WorkflowOrchestrator(deps);

    const ok = await (orch as any).trySwitchTag(new Set());

    // 必须切成功：编排器不信任 D5 的 null，硬选第一个可用分区「前端开发」
    expect(ok).toBe(true);
    const targetClicks = bridge.sentCommands.filter(
      (c) => c.type === 'EXEC_UI_ACTION' && c.action === 'click' && (c as any).target_text === '前端开发',
    );
    expect(targetClicks.length).toBe(1);
    // 二次确认 DOM 也确实切到了
    expect(listCalls).toBeGreaterThanOrEqual(2);
  });

  /**
   * 回归：D5/D7 选了"更相关但跳序"的分区时，编排器强制回退到 DOM 顺序第一个（覆盖所有方向）
   * （2026-08-19 用户报告：「推荐流筛选完成后先转到了第二个期望岗位而不是第一个」）。
   */
  it('3i) N11 兜底防御：禁止跳序，D5 即便返回"更相关"也要回退到 DOM 顺序第一个分区', async () => {
    const agent = new FakeAgent();
    agent.d7Result = { found: false, current_label: null, next_label: null, bbox_frac: null, reason: 'D7 漏看' };
    agent.d5NextTag = '后端开发'; // D5 觉得「后端开发」更相关，跳过左边的「前端开发」
    let listCalls = 0;
    const bridge = new FakeBridge((cmd): CSResult => {
      if (cmd.type === 'LIST_JOB_SECTIONS') {
        listCalls += 1;
        if (listCalls === 1) return { type: 'JOB_SECTIONS_LISTED', sections: ['推荐', '前端开发', '后端开发'], current: '推荐' };
        return { type: 'JOB_SECTIONS_LISTED', sections: ['推荐', '前端开发', '后端开发'], current: '前端开发' };
      }
      return defaultResponder()(cmd);
    });
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    const ok = await (orch as any).trySwitchTag(new Set());

    // 必须切到「前端开发」（DOM 顺序的第一个），而不是 D5 给的「后端开发」
    expect(ok).toBe(true);
    const targetClicks = bridge.sentCommands.filter(
      (c) => c.type === 'EXEC_UI_ACTION' && c.action === 'click' && (c as any).target_text === '前端开发',
    );
    expect(targetClicks.length).toBe(1);
    // 不能切到「后端开发」（跳序）
    const skippedClicks = bridge.sentCommands.filter(
      (c) => c.type === 'EXEC_UI_ACTION' && c.action === 'click' && (c as any).target_text === '后端开发',
    );
    expect(skippedClicks.length).toBe(0);
  });

  /**
   * 回归（2026-08-25 修复）：D7 视觉路径的跳序守卫。
   * D7 在本页面读 tab 选中态有盲区，可能跳过靠左未投分区、直接建议靠右的（如「电气/自动化」跳过「互联网产品经理」）。
   * 用真实 DOM 顺序做硬基准：D7 建议的 next 必须是 DOM 从左到右第一个未投分区，否则拒绝并触发 retry。
   */
  it('3j) N11 跳序守卫（D7 视觉路径）：D7 误建议靠右分区时拒绝并纠正到最左未投分区', async () => {
    const agent = new FakeAgent();
    // D7 第一次决策**跳序误判**：当前=推荐，却建议靠右的「电气/自动化」（漏掉最左未投「互联网产品经理」）
    // D7 第二次（retry 重新决策）漏看 → 转 DOM+D5 兜底，按真实 DOM 顺序切到最左未投「互联网产品经理」
    agent.d7Sequence = [
      { found: true, current_label: '推荐', next_label: '电气/自动化', bbox_frac: { x: 0.4, y: 0.05, w: 0.12, h: 0.04 }, reason: '跳序误判靠右分区' },
      { found: false, current_label: null, next_label: null, bbox_frac: null, reason: '视觉漏看' },
    ];
    // 定制 LIST_JOB_SECTIONS：DOM 真实顺序，最左未投=互联网产品经理
    const base = defaultResponder();
    const bridge = new FakeBridge((cmd): CSResult => {
      if (cmd.type === 'LIST_JOB_SECTIONS') {
        return { type: 'JOB_SECTIONS_LISTED', sections: ['推荐', '互联网产品经理', '电气/自动化', '机械设计'], current: '推荐' };
      }
      return base(cmd);
    });
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    const ok = await (orch as any).trySwitchTag(new Set());

    expect(ok).toBe(true);
    // 实际点击的是最左未投分区，而非 D7 误跳的靠右分区
    const execClicks = bridge.sentCommands.filter(
      (c) => c.type === 'EXEC_UI_ACTION' && c.action === 'click',
    );
    expect(execClicks.some((c) => (c as any).target_text === '互联网产品经理')).toBe(true);
    expect(execClicks.some((c) => (c as any).target_text === '电气/自动化')).toBe(false);
    // D7 至少被调用 2 次（决策 + retry 重新决策）：证明跳序守卫确实拦截并触发了 retry
    expect(agent.calls['D7']).toBeGreaterThanOrEqual(2);
  });

  it('3) N11 标签切换：候选耗尽 → D7 视觉决策切下一分区 → 切完所有分区后结束（已投不重复）', async () => {
    const agent = new FakeAgent();
    // 第一次 trySwitchTag：D7 决策切「前端开发」+ 确认已切到；第二次（前端开发区也耗尽）：D7 判无更多分区
    agent.d7Sequence = [
      { found: true, current_label: '推荐', next_label: '前端开发', bbox_frac: { x: 0.2, y: 0.05, w: 0.12, h: 0.04 }, reason: '切前端开发' },
      { found: true, current_label: '前端开发', next_label: null, bbox_frac: null, reason: '确认切到前端开发' },
      { found: false, current_label: '前端开发', next_label: null, bbox_frac: null, reason: '都投过了' },
    ];
    let listSectionCalls = 0;
    const bridge = new FakeBridge((cmd): CSResult => {
      if (cmd.type === 'CLICK_AT') return { type: 'CLICKED_AT', ok: true };
      // 切到「前端开发」后 DOM 已无更多未投分区 → DOM 兜底校验判定"已遍历完"，不调 D5
      if (cmd.type === 'LIST_JOB_SECTIONS') {
        listSectionCalls += 1;
        // 首次扫描（ensureCurrentTagTracked）时页面还在「推荐」；后续扫描确认时已切到「前端开发」
        return listSectionCalls === 1
          ? { type: 'JOB_SECTIONS_LISTED', sections: ['推荐', '前端开发'], current: '推荐' }
          : { type: 'JOB_SECTIONS_LISTED', sections: ['前端开发'], current: '前端开发' };
      }
      return defaultResponder()(cmd);
    });
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_3');

    // 首轮 5 岗发出 → 候选耗尽 → D7 切前端开发（文本点击 + 确认）→ 仍无新候选（去重）→ D7 判无更多分区 → DOM 兜底确认"已遍历完" → 结束
    expect(deps.state.sent).toBe(5);
    expect(agent.calls['D7']).toBeGreaterThanOrEqual(2); // 至少决策+确认一次
    expect(agent.calls['D5'] ?? 0).toBe(0); // DOM 兜底校验为"无更多分区"时不调 D5 文本决策
    // 主路径：按文本精准点击（EXEC_UI_ACTION click target_text=前端开发）；坐标点击作兜底不再发送
    const textClicks = bridge.sentCommands.filter(
      (c) => c.type === 'EXEC_UI_ACTION' && c.action === 'click' && (c as any).target_text === '前端开发',
    );
    expect(textClicks.length).toBe(1); // 只切到前端开发一次
    expect(bridge.sentCommands.some((c) => c.type === 'CLICK_AT')).toBe(false);
    expect(bridge.sentCommands.filter((c) => (c.type === 'SEND' || c.type === 'SEND_DETAIL_TAB')).length).toBe(5);
    expect(bridge.sentCommands.filter((c) => c.type === 'RETURN_TO_LIST').length).toBeGreaterThanOrEqual(5);
    // 分区 tab 栏为固定栏（吸顶），滚动后始终在视口内，无需在 N11 决策前 SCROLL_TO_TOP
    // 把页面拉回顶部——旧的"滚顶才能拍到 tab"假设已不成立；去掉回顶后还能保留
    // RESTORE_LIST_PROGRESS 复位到的滚动位置，让下一轮 N3 接着往下扫而非从顶部重扫。
    // 因此这里不再要求发送 SCROLL_TO_TOP。
    // 跨标签去重：某次 DISCOVER_JOBS 的 communicatedToday 包含首批 5 个 key
    const discoverWithComm = bridge.sentCommands.filter(
      (c) => c.type === 'DISCOVER_JOBS' && (c as any).communicatedToday?.length,
    );
    const allKeys = discoverWithComm.flatMap((c) => (c as any).communicatedToday as string[]);
    expect(allKeys).toContain('cand_0');
    expect(allKeys).toContain('cand_4');
  });

  it('4) 单岗 60 秒超时熔断：卡住的岗位被跳过，任务不挂死', async () => {
    const agent = new FakeAgent();
    agent.hangGenerate = true; // generateOpening 永不返回
    // 首轮返回 5，之后返回 0（靠 discoverCount 边界），使循环在熔断后走向切标签→结束
    const bridge = new FakeBridge(defaultResponder({ discoverCount: 1 }));
    const deps = buildDeps({
      agent,
      bridge,
      config: makeConfig({ target_count: 100 }),
      anomalyEvery: 100,
      jobTimeoutMs: 30, // 缩短超时以加速测试
    });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_4');

    // 5 个岗位全部超时熔断 → 记为失败，未发送；任务正常结束（不挂死）
    expect(deps.state.failed).toBe(5);
    expect(deps.state.sent).toBe(0);
    expect(deps.state.status).toBe('done');
    // 超时发生在 D2（generateOpening 卡死），SEND 根本没有被调用到
    const sends = bridge.sentCommands.filter((c) => (c.type === 'SEND' || c.type === 'SEND_DETAIL_TAB'));
    expect(sends.length).toBe(0);
  });

  it('5) D4 terminate：命中 → 任务终止', async () => {
    const agent = new FakeAgent();
    agent.d4 = { is_risk: true, type: 'login_expired', action: 'terminate' };
    const bridge = new FakeBridge(defaultResponder({ precheckSignal: 'suspected_login_expired' }));
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 1 });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_5');

    expect(deps.state.status).toBe('terminated');
    expect(agent.calls['D4']).toBeGreaterThanOrEqual(1);
  });

  it('6) D4 pause 后再次 run() 续跑：不重置计数、去重集合保留、能继续投完', async () => {
    const agent = new FakeAgent();
    agent.d4 = { is_risk: true, type: 'captcha', action: 'pause_and_notify' };
    const bridge = new FakeBridge(defaultResponder({ precheckSignal: 'suspected_captcha' }));
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 1 });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_6');
    expect(deps.state.status).toBe('paused');
    expect(deps.state.sent).toBeGreaterThanOrEqual(1);
    const sentBefore = deps.state.sent;
    const commBefore = deps.state.communicated.size;

    // 模拟 UI 点「继续」：第二次 run() 应走续跑分支，不重置计数
    agent.d4 = { is_risk: false, type: 'false_alarm', action: 'continue' };
    await orch.run('task_6');

    expect(deps.state.status).toBe('done');
    // 续跑不清零：sent 只增不减，communicated 只增不减
    expect(deps.state.sent).toBeGreaterThanOrEqual(sentBefore);
    expect(deps.state.communicated.size).toBeGreaterThanOrEqual(commBefore);
    // 总共 5 个不同岗位（首轮 1 + 续跑 4，跨轮次未重复）
    expect(deps.state.sent).toBe(5);
    expect(bridge.sentCommands.filter((c) => (c.type === 'SEND' || c.type === 'SEND_DETAIL_TAB')).length).toBe(5);
  });

  it('7) 硬校验拦截：D1 判投但关键词不符 → 拦截不发送，且不重复发现（不死循环）', async () => {
    const agent = new FakeAgent();
    const bridge = new FakeBridge(defaultResponder());
    // 配置一个与 defaultResponder 返回的岗位标题（"岗位"）完全无关的关键词 → 全部被硬校验拦截
    const deps = buildDeps({
      agent,
      bridge,
      config: makeConfig({ target_count: 100, job_keywords: ['不存在的关键词'] }),
      anomalyEvery: 100,
    });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_7');

    // 5 岗全部被硬校验拦截：skipped=5、sent=0、一次未发送，且任务正常结束（无死循环）
    expect(deps.state.skipped).toBe(5);
    expect(deps.state.sent).toBe(0);
    expect(deps.state.status).toBe('done');
    expect(bridge.sentCommands.filter((c) => (c.type === 'SEND' || c.type === 'SEND_DETAIL_TAB')).length).toBe(0);
    // 被拦截的岗位已进入 communicated，下一轮 DISCOVER 不再返回（去重生效）
    expect(deps.state.communicated.has('cand_0')).toBe(true);
  });

  it('8) D6 页面筛选失败 → 静默降级，任务继续投递（不阻塞）', async () => {
    const agent = new FakeAgent();
    agent.d6Action = 'fail'; // D6 判定"目标无法达成"
    const bridge = new FakeBridge(defaultResponder());
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 5 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_8');

    // 页面筛选失败但任务继续：正常投满 5 岗
    expect(agent.calls['D6']).toBeGreaterThanOrEqual(1);
    expect(deps.state.sent).toBe(5);
    expect(deps.state.status).toBe('paused');
  });

  it('9) JD 过短（<20 字）→ 使用降级模板，不调 D2 LLM，仍正常发送', async () => {
    const agent = new FakeAgent();
    // responder 返回超短 JD
    const responder = (cmd: CSCommand): CSResult => {
      const base = defaultResponder();
      if (cmd.type === 'EXTRACT_JD') {
        return {
          type: 'JD_EXTRACTED',
          brief: {
            job_index: 0,
            job_key: cmd.jobKey || 'jk',
            url: cmd.url,
            job_title: '岗位',
            company_name: 'C',
            salary_range: '',
            city: '',
            boss_active: '',
            jd_text: '急招', // <20 字
            jd_fingerprint: '',
            // 模拟 N4 正常缓存 detail_url（缺 detail_url 会直接跳过，测不到降级模板路径）
            detail_url: 'https://www.zhipin.com/job_detail/cached_short.html?securityId=SHORT&ka=company_more_job_short',
          },
        };
      }
      return base(cmd);
    };
    const bridge = new FakeBridge(responder);
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 1 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_9');

    // 降级模板发送成功，D2 LLM 未被调用
    expect(deps.state.sent).toBe(1);
    expect(deps.state.status).toBe('paused');
    expect(agent.calls['D2']).toBeUndefined();
  });

  it('10) D6 done 无证据 → 编排器驳回 → 目标降级，任务仍继续投递', async () => {
    const agent = new FakeAgent();
    agent.d6Evidence = null; // LLM 宣称 done 但不给任何已选中的证据
    const bridge = new FakeBridge(defaultResponder());
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 5 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_10');

    // 三个筛选目标都因 done 无证据被驳回（每目标 8 步内未完成 → 降级），
    // 但任务不阻塞、仍正常投满 5 岗（D1 + 硬校验兜底）
    expect(agent.calls['D6']).toBeGreaterThanOrEqual(3);
    expect(deps.state.sent).toBe(5);
    expect(deps.state.status).toBe('paused');
  }, 30000);

  it('11) D6 hover 展开菜单 → CS 收到 hover 命令 → 再 done 完成目标', async () => {
    const agent = new FakeAgent();
    // 第一次决策：hover 入口（求职类型是"悬停展开"的菜单，click 打不开）；
    // 之后回落到 done（快照中"实习"已 selected=true，证据校验通过）
    agent.d6Plan = [{ action: 'hover', target_text: '求职类型' }];
    const bridge = new FakeBridge(defaultResponder());
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 5 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_11');

    // 编排器把 hover 命令透传给 CS
    const hoverCmds = bridge.sentCommands.filter(
      (c) => c.type === 'EXEC_UI_ACTION' && c.action === 'hover',
    );
    expect(hoverCmds.length).toBeGreaterThanOrEqual(1);
    expect(hoverCmds[0]).toMatchObject({ type: 'EXEC_UI_ACTION', action: 'hover', target_text: '求职类型' });
    // hover 之后 done 有证据 → 目标完成，任务正常投满
    expect(deps.state.sent).toBe(5);
    expect(deps.state.status).toBe('paused');
  }, 30000);

  it('12) N2 URL 参数导航：导航后地址栏含筛选参数 → 筛选生效，跳过 D6', async () => {
    const agent = new FakeAgent();
    // PING 返回带筛选参数的 URL（模拟 URL 导航成功）
    const responder = (cmd: CSCommand): CSResult => {
      if (cmd.type === 'NAVIGATE_LIST') {
        return { type: 'PONG', url: 'https://www.zhipin.com/web/geek/job?city=101010100&jobType=1902&degree=203', readyState: 'complete' };
      }
      if (cmd.type === 'PING') {
        return { type: 'PONG', url: 'https://www.zhipin.com/web/geek/jobs?city=101010100&jobType=1902&degree=203', readyState: 'complete' };
      }
      return defaultResponder()(cmd);
    };
    const bridge = new FakeBridge(responder);
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 5 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_12');

    // N1 的 NAVIGATE_LIST 必须带上从配置算出的筛选参数
    const nav = bridge.sentCommands.find((c) => c.type === 'NAVIGATE_LIST');
    expect(nav).toMatchObject({
      type: 'NAVIGATE_LIST',
      filters: { city: '101010100', jobType: '1902', degree: '203' },
    });
    // URL 导航生效 → D6 决策层完全不参与
    expect(agent.calls['D6']).toBeUndefined();
    expect(deps.state.sent).toBe(5);
    expect(deps.state.status).toBe('paused');
  }, 30000);

  it('13) SEND 返回 start_button_not_found → 视为不可恢复错误，标记已沟通，不重复发现', async () => {
    const agent = new FakeAgent();
    const responder = (cmd: CSCommand): CSResult => {
      if ((cmd.type === 'SEND' || cmd.type === 'SEND_DETAIL_TAB')) {
        return { type: 'SEND_RESULT', jobKey: cmd.job.job_key, sent: false, errorType: 'start_button_not_found' };
      }
      return defaultResponder()(cmd);
    };
    const bridge = new FakeBridge(responder);
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_13');

    // 5 岗全部因"找不到沟通按钮"被标记为 skipped（不可恢复），未发送
    expect(deps.state.sent).toBe(0);
    expect(deps.state.skipped).toBe(5);
    expect(deps.state.status).toBe('done');
    // 关键：首轮失败后 markCommunicated，第二轮 DISCOVER_JOBS 的 communicatedToday 包含首轮 key
    const discoverCalls = bridge.sentCommands.filter((c) => c.type === 'DISCOVER_JOBS');
    expect(discoverCalls.length).toBeGreaterThanOrEqual(2);
    const second = discoverCalls[1] as any;
    expect(second.communicatedToday).toContain('cand_0');
    expect(second.communicatedToday).toContain('cand_4');
  }, 30000);

  it('14) 发送可恢复失败 → sessionSeenKeys 防止反复发现同一批岗位', async () => {
    const agent = new FakeAgent();
    const responder = (cmd: CSCommand): CSResult => {
      if ((cmd.type === 'SEND' || cmd.type === 'SEND_DETAIL_TAB')) {
        return { type: 'SEND_RESULT', jobKey: cmd.job.job_key, sent: false, errorType: 'chat_input_timeout' };
      }
      return defaultResponder()(cmd);
    };
    const bridge = new FakeBridge(responder);
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 100 });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_14');

    // 5 岗全部可恢复失败，记为 failed；因 sessionSeenKeys 去重，不会反复发现
    expect(deps.state.sent).toBe(0);
    expect(deps.state.failed).toBe(5);
    expect(deps.state.status).toBe('done');
    // 关键：第二轮 DISCOVER_JOBS 的 sessionSeenKeys 包含首轮失败的 jobKey
    const discoverCalls = bridge.sentCommands.filter((c) => c.type === 'DISCOVER_JOBS');
    expect(discoverCalls.length).toBeGreaterThanOrEqual(2);
    const second = discoverCalls[1] as any;
    expect(second.sessionSeenKeys).toContain('cand_0');
    expect(second.sessionSeenKeys).toContain('cand_4');
  }, 30000);

  it('15) 回列表后恢复发现进度（每岗 SEND 前发 RETURN_TO_LIST → RESTORE_LIST_PROGRESS）', async () => {
    const agent = new FakeAgent();
    const bridge = new FakeBridge(defaultResponder());
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 5 }) });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_15');

    expect(deps.state.status).toBe('paused');
    expect(deps.state.sent).toBe(5);

    const restores = bridge.sentCommands.filter((c) => c.type === 'RESTORE_LIST_PROGRESS');
    // 整页跳转后都该尝试恢复进度；每岗 SEND 前回列表一次 → 至少 5 次
    expect(restores.length).toBeGreaterThanOrEqual(5);

    // 顺序契约：每个 RESTORE 都必须夹在对应的 RETURN_TO_LIST 与 SEND 之间
    const types = bridge.sentCommands.map((c) => c.type);
    let sawReturn = 0;
    for (const t of types) {
      if (t === 'RETURN_TO_LIST') sawReturn += 1;
      if (t === 'RESTORE_LIST_PROGRESS') expect(sawReturn).toBeGreaterThan(0);
    }
  });

  it('16) 新标签页详情投递：优先使用 N4 缓存的 detail_url，不再实时读右侧面板', async () => {
    const agent = new FakeAgent();
    const cachedDetailUrl =
      'https://www.zhipin.com/job_detail/cached_xxx.html?securityId=CACHED&ka=company_more_job_cached';
    const responder = (cmd: CSCommand): CSResult => {
      const base = defaultResponder();
      if (cmd.type === 'EXTRACT_JD') {
        return {
          type: 'JD_EXTRACTED',
          brief: {
            job_index: 0,
            job_key: cmd.jobKey || 'jk',
            url: cmd.url,
            job_title: '岗位',
            company_name: 'C',
            salary_range: '',
            city: '',
            boss_active: '',
            jd_text: '负责前端开发工作，要求本科及以上学历，有相关项目经验。',
            jd_fingerprint: '',
            detail_url: cachedDetailUrl,
          },
        };
      }
      return base(cmd);
    };
    const bridge = new FakeBridge(responder);
    const browser = await import('webextension-polyfill');
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 1 }) });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_detail_tab');

    expect(deps.state.status).toBe('paused');
    expect(deps.state.sent).toBe(1);

    // 有缓存 detail_url 时，不应再调用 GET_DETAIL_URL（避免 stale 面板导致 URL 错位）
    expect(bridge.sentCommands.some((c) => c.type === 'GET_DETAIL_URL')).toBe(false);

    const createCalls = (browser.default.tabs.create as any).mock?.calls ?? [];
    expect(createCalls.length).toBeGreaterThanOrEqual(1);
    // mock 在测试间不重置，过滤出本测试创建的 URL
    const matched = createCalls.find((call: any) => call[0]?.url === cachedDetailUrl);
    expect(matched).toBeTruthy();
  });

  it('16b) 新标签页详情投递：N4 未缓存 detail_url → 不回退面板（防发错目标），跳过该岗', async () => {
    const agent = new FakeAgent();
    // EXTRACT_JD 不带 detail_url（模拟 N4 未提取到含 securityId 的链接）
    const base = defaultResponder();
    const responder = (cmd: CSCommand): CSResult => {
      if (cmd.type === 'EXTRACT_JD') {
        return {
          type: 'JD_EXTRACTED',
          brief: {
            job_index: 0,
            job_key: cmd.jobKey || 'jk',
            url: cmd.url,
            job_title: '岗位',
            company_name: 'C',
            salary_range: '',
            city: '',
            boss_active: '',
            jd_text: '负责前端开发工作，要求本科及以上学历，有相关项目经验。',
            jd_fingerprint: '',
          },
        };
      }
      return base(cmd);
    };
    const bridge = new FakeBridge(responder);
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 1 }) });
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_detail_tab_no_fallback');

    // 2026-08-21 新契约：detail_url 缺失 → 跳过该岗（记 failed），绝不再回退面板
    expect(deps.state.sent).toBe(0);
    expect(deps.state.failed).toBeGreaterThanOrEqual(1);
    expect(deps.state.status).toBe('done');

    // 关键：不再调用 GET_DETAIL_URL（面板可能停在其它岗位，回退=发错目标）
    expect(bridge.sentCommands.some((c) => c.type === 'GET_DETAIL_URL')).toBe(false);
    // SEND_DETAIL_TAB 从未发出（发送前已因缺 detail_url 跳过）
    expect(bridge.sentCommands.some((c) => c.type === 'SEND_DETAIL_TAB')).toBe(false);
  });

  it('17) 阶段11·D5 决策失败 → 只提示不暂停：任务以 llm_blocked 结束（2026-08-30 口径变更）', async () => {
    // 场景：候选耗尽 → D7 视觉漏看 → DOM 兜底 → D5 文本决策也失败（LLM 挂了）。
    // 历史：return false（误报"所有分区已投递完毕"）→ 阶段 11 改成抛错暂停
    //       → 2026-08-30 用户要求 LLM 不稳不再暂停，改成「提示 + 结束但报真实原因」。
    // 关键：绝不能报 all_exhausted（那会让用户以为岗位都投完了）。
    const agent = new FakeAgent();
    agent.d7Result = { found: false, current_label: null, next_label: null, bbox_frac: null, reason: 'no' };
    agent.d5Throw = true;
    const bridge = new FakeBridge(defaultResponder({ discoverCount: 1 }));
    const events: any[] = [];
    const deps = buildDeps({
      agent,
      bridge,
      config: makeConfig({ target_count: 100 }),
      anomalyEvery: 100,
    });
    deps.emit = (e: any) => {
      events.push(e);
    };
    const orch = new WorkflowOrchestrator(deps);

    // 不再 reject：任务自行收尾
    await orch.run('task_17');
    // 也不是暂停态（用户要求：LLM 不稳不给暂停态）
    expect(deps.state.status).not.toBe('paused');
    expect(deps.state.status).toBe('done');
    expect(agent.calls['D5'] ?? 0).toBeGreaterThanOrEqual(1);

    // 结束原因必须明确是「模型不可用」而不是「都投完了」
    const end = events.find((e) => e.type === 'TASK_END');
    expect(end).toBeTruthy();
    expect(end.reason).toBe('llm_blocked');
    expect(end.message).toContain('模型持续不可用');
    expect(end.message).not.toContain('已投递完毕');
    // 给用户可见的提示（warn 级，不是把任务打成异常终止）
    const notifies = events.filter((e) => e.type === 'NOTIFY');
    expect(notifies.some((e) => String(e.message).includes('模型持续不可用'))).toBe(true);
  });

  it('18) 发送失败岗位持久化 failedKeys：任务重启（新 run）后不再被反复发现、反复 D2', async () => {
    // 场景复现：某岗位缺 detail_url → 每次发送都失败。旧实现失败集合只在 run() 内存，
    // 任务 done 后重启即丢失 → 同一岗位被反复发现、反复 D2（用户实测 D2 触发 11 次）。
    const persistence = new MemoryStatePersistence();
    // responder：DISCOVER 只返回 1 个候选（cand_0）；EXTRACT_JD 不带 detail_url（模拟 N4 未提取到，发送必然失败）
    const base = defaultResponder();
    const responder = (cmd: CSCommand): CSResult => {
      if (cmd.type === 'DISCOVER_JOBS') {
        const comm = new Set(cmd.communicatedToday ?? []);
        const session = new Set(cmd.sessionSeenKeys ?? []);
        const cands = makeCandidates(1).filter(
          (c) => !comm.has(c.job_key) && !session.has(c.job_key),
        );
        return {
          type: 'JOBS_DISCOVERED',
          candidates: cands,
          stats: { scrollCount: 1, totalSeen: 1, matched: cands.length, deduped: 0, exitReason: 'candidates_full' },
          dedupLogs: [],
        };
      }
      if (cmd.type === 'EXTRACT_JD') {
        return {
          type: 'JD_EXTRACTED',
          brief: {
            job_index: 0,
            job_key: cmd.jobKey || 'jk',
            url: cmd.url,
            job_title: '岗位',
            company_name: 'C',
            salary_range: '',
            city: '',
            boss_active: '',
            jd_text: '负责前端开发工作，要求本科及以上学历，有相关项目经验。',
            jd_fingerprint: '',
          },
        };
      }
      return base(cmd);
    };

    // ---- 第一次运行：岗位失败并写入 failedKeys ----
    const agent1 = new FakeAgent();
    const bridge1 = new FakeBridge(responder);
    const deps1 = buildDeps({ agent: agent1, bridge: bridge1, config: makeConfig({ target_count: 1 }), persistence });
    const orch1 = new WorkflowOrchestrator(deps1);
    await orch1.run('task_18_run1');

    expect(deps1.state.sent).toBe(0);
    expect(deps1.state.failed).toBeGreaterThanOrEqual(1);
    expect(deps1.state.failedKeys.has('cand_0')).toBe(true);
    // 同一次运行内失败后不再重复 D2（防重检查生效：失败进集合后逐岗循环跳过）
    expect(agent1.calls['D2'] ?? 0).toBeLessThanOrEqual(1);

    // ---- 第二次运行：共享同一 persistence（模拟任务重启）----
    const agent2 = new FakeAgent();
    const bridge2 = new FakeBridge(responder);
    const deps2 = buildDeps({ agent: agent2, bridge: bridge2, config: makeConfig({ target_count: 1 }), persistence });
    const orch2 = new WorkflowOrchestrator(deps2);
    await orch2.run('task_18_run2');

    // 失败岗位从 persisted failedKeys 恢复 → DISCOVER 直接过滤 → 无候选 → done
    expect(deps2.state.sent).toBe(0);
    expect(deps2.state.failed).toBe(0);
    // run2 不应再产生任何 D2 / 任何 SEND_DETAIL_TAB（失败岗位没有被再次捞起）
    expect(agent2.calls['D2'] ?? 0).toBe(0);
    expect(bridge2.sentCommands.some((c) => c.type === 'SEND_DETAIL_TAB')).toBe(false);
  });

  it('19) D2 LLM 连接不稳定：不再暂停整个任务，跳过本岗续跑并弹友好提示', async () => {
    const agent = new FakeAgent();
    agent.d2Throw = true; // 每个岗位 D2 都抛 LLMUnavailableError
    const bridge = new FakeBridge(defaultResponder());
    const events: any[] = [];
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 1 }) });
    deps.emit = (e: any) => {
      events.push(e);
    };
    const orch = new WorkflowOrchestrator(deps);
    await orch.run('task_19');

    // 取消「3 次重试后自动结束」：D1 全匹配 → 每岗 D2 失败 → 全部跳过 → 候选耗尽 → done（非暂停）
    expect(deps.state.status).toBe('done');
    expect(deps.state.sent).toBe(0);
    // 失败岗位被记录，避免反复发现
    expect(deps.state.failed).toBeGreaterThanOrEqual(1);
    // 友好提示：NOTIFY warn 且文案含「LLM 连接不稳定」
    const notifies = events.filter((e) => e.type === 'NOTIFY' && e.level === 'warn');
    expect(notifies.length).toBeGreaterThanOrEqual(1);
    expect(notifies[0].message).toContain('LLM 连接不稳定');
    // 7 步进度事件确有发出（进度条可见性，含「编辑开场白」这一步）
    const steps = events.filter((e) => e.type === 'STEP_PROGRESS');
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.some((e) => e.payload.label === '编辑开场白')).toBe(true);
  });

  it('20) emitLlmUnstable 节流去重：连续多次同 detail → NOTIFY / REPORT 不爆栈（2026-08-23 修复）', async () => {
    // 验证：5 个岗位 D2 失败 → NOTIFY 应被 8s 节流（毫秒级 5 次调用只放首条）；
    // REPORT 同 detail 30s 内只首推。本测试时间标度极短（毫秒级），所以全部 NOTIFY 都被吞掉，
    // 只在第一次时推一条；REPORT 同理只在第一次推「本任务已 1 次」。
    // 注：「已 N 次」文案累计逻辑需要 8s 跨度的 mock 时钟，单测层面通过 test 22/23
    // 覆盖了「异常累计次数」语义，本测试聚焦"不爆栈"。
    const agent = new FakeAgent();
    agent.d2Throw = true;
    const bridge = new FakeBridge(defaultResponder());
    const events: any[] = [];
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 5 }) });
    deps.emit = (e: any) => {
      events.push(e);
    };
    const orch = new WorkflowOrchestrator(deps);
    await orch.run('task_20');

    // 任务终态：因 D2 全失败 → done
    expect(deps.state.status).toBe('done');
    // NOTIFY warn：5 个岗位 5 次失败，但 8s 节流 → 实际只看到 ≤ 1 条
    // （毫秒级 5 次调用，间隔 < 8s，throttle 只放第一条）
    const notifies = events.filter((e) => e.type === 'NOTIFY' && e.level === 'warn');
    expect(notifies.length).toBeLessThanOrEqual(1);
    // REPORT：虽然 D2 失败 5 次，但同 detail 30s 内去重 → 不会刷 5 条 report
    const reports = events.filter((e) => e.type === 'REPORT');
    const llmInstabilityReports = reports.filter((r) => /LLM 连接不稳定/.test(r.message));
    expect(llmInstabilityReports.length).toBeLessThanOrEqual(2);
    // 终态为 done → 9 步进度条应全部置为 task_done（emitTaskEnd 的 !isPauseEnd 分支，与暂停终态区分）
    const taskDoneSteps = events.filter(
      (e) => e.type === 'STEP_PROGRESS' && e.payload.status === 'task_done',
    );
    expect(taskDoneSteps.length).toBe(9);
  });

  it('21) 暂停终态：达成目标数→pause，UI 进度条保留上一岗状态而非冒进"全部完成"（2026-08-25 暂停语义）', async () => {
    const agent = new FakeAgent();
    const bridge = new FakeBridge(defaultResponder());
    const events: any[] = [];
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 1 }) });
    deps.emit = (e: any) => {
      events.push(e);
    };
    const orch = new WorkflowOrchestrator(deps);
    await orch.run('task_21');

    expect(deps.state.status).toBe('paused');
    // 暂停终态【不】刷 9 步全 done：暂停要等用户点继续，UI 进度条保留上一岗状态，
    // 而非冒进显示"全部完成"（见 workflow.ts emitTaskEnd 的 if (!isPauseEnd) 守卫）。
    const taskDoneSteps = events.filter(
      (e) => e.type === 'STEP_PROGRESS' && e.payload.status === 'task_done',
    );
    expect(taskDoneSteps.length).toBe(0);
    // 真实流水线步骤的 STEP_PROGRESS 仍正常推送（只差"终态全绿"那一下）
    const steps = events.filter((e) => e.type === 'STEP_PROGRESS');
    expect(steps.length).toBeGreaterThan(0);
  });

  it('22) D1 连续失败 ≥3 次升级 NOTIFY error 级 + 报告区强提示（2026-08-23 修复）', async () => {
    // D1 整批失败连续多批：模拟用户在用不稳定模型（如免费档智谱 glm-4.6v-flash / qwen-vl-plus 高并发），
    // 每批 20 岗全跳过。>=3 批时应升级红色强提示，让用户主动决策「暂停换模型」，
    // 不再依赖 throttling 推送汇总。
    const agent = new FakeAgent();
    agent.d1Throw = true;
    // discoverCount: 5 → DISCOVER_JOBS 调用 >5 次返回 0 候选，
    // 否则 D1 持续 throw 会让主循环无限续跑（continue 重新发现）→ 测试超时。
    const bridge = new FakeBridge(defaultResponder({ discoverCount: 5 }));
    const events: any[] = [];
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 100 });
    deps.emit = (e: any) => {
      events.push(e);
    };
    const orch = new WorkflowOrchestrator(deps);
    await orch.run('task_22');

    // 关键：应见到 at least 1 条 error 级 NOTIFY（D1 连续 3 批失败时升级）
    const errorNotifies = events.filter((e) => e.type === 'NOTIFY' && e.level === 'error');
    expect(errorNotifies.length).toBeGreaterThanOrEqual(1);
    // 强提示文案至少包含「连续」+「批筛选」
    expect(errorNotifies[0].message).toContain('连续');
    expect(errorNotifies[0].message).toContain('批筛选');
    // 同理，REPORT 区应见到「D1 连续失败」汇总（REPORT 消息在 e.report.message 中）
    const upgradeReports = events.filter(
      (e) => e.type === 'REPORT' && /D1 连续失败/.test((e as any).report?.message ?? ''),
    );
    expect(upgradeReports.length).toBeGreaterThanOrEqual(1);
  });

  it('23) emitLlmUnstable 计数器在任务重新启动时被清零（避免跨任务污染，2026-08-23 修复）', async () => {
    // 第一次运行：D1 多次失败，d1BatchFailureStreak 累计到 ≥3
    const agent = new FakeAgent();
    agent.d1Throw = true;
    const bridge = new FakeBridge(defaultResponder({ discoverCount: 5 }));
    const events: any[] = [];
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 100 }), anomalyEvery: 100 });
    deps.emit = (e: any) => {
      events.push(e);
    };
    const orch = new WorkflowOrchestrator(deps);

    await orch.run('task_23_run1');
    const errorInRun1 = events.filter((e) => e.type === 'NOTIFY' && e.level === 'error');
    expect(errorInRun1.length).toBeGreaterThanOrEqual(1);

    // 第二次 run：把 D1 切回正常（d1Throw=false）→ d1BatchFailureStreak 应被清零，
    // 不应该再升级 error 级（即便之前的失败还残留）。
    agent.d1Throw = false;
    events.length = 0;
    await orch.run('task_23_run2');

    // run2 不应再产生 error 级 NOTIFY（D1 恢复正常后无 streak 累计）
    const errorInRun2 = events.filter((e) => e.type === 'NOTIFY' && e.level === 'error');
    expect(errorInRun2.length).toBe(0);
  });

  it('24) 9 步进度条：run() 启动阶段 emitStep(0..1) 完成「加载配置 + 模型握手」（2026-08-24 新增环节）', async () => {
    // 任务一开始 → 应先推 step 0「加载配置」+ step 1「模型握手」的 running → done，
    // 证明用户在 chrome 上点了「开始」按钮后立即有视觉反馈（不再"点了没反应"）。
    const agent = new FakeAgent();
    agent.pingLlmResult = true; // 走"模型就绪"分支
    const bridge = new FakeBridge(defaultResponder({ discoverCount: 0 })); // 0 候选 → 直接 all_exhausted
    const events: any[] = [];
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 5 }) });
    deps.emit = (e: any) => {
      events.push(e);
    };
    const orch = new WorkflowOrchestrator(deps);
    await orch.run('task_24');

    // 进度条前 2 步必须出现过「running → done」各 1 次
    const step0 = events.filter((e) => e.type === 'STEP_PROGRESS' && e.payload.index === 0);
    const step1 = events.filter((e) => e.type === 'STEP_PROGRESS' && e.payload.index === 1);
    expect(step0.some((e) => e.payload.status === 'running')).toBe(true);
    expect(step0.some((e) => e.payload.status === 'done')).toBe(true);
    expect(step0.find((e) => e.payload.status === 'done')?.payload.label).toBe('加载配置');
    expect(step1.some((e) => e.payload.status === 'running')).toBe(true);
    expect(step1.some((e) => e.payload.status === 'done')).toBe(true);
    expect(step1.find((e) => e.payload.status === 'done')?.payload.label).toBe('模型握手');
  });

  it('25) 任务终态推 TASK_TICK 心跳（含 sent/target）：让 BOSS 浮层 ctxEl 显示「总用时 X 分｜已发 N/M」（2026-08-24 终态修复）', async () => {
    // 老 bug：任务结束后 ctxEl 残留"投递进行中…"——CS 不听 TASK_END → 进度条最后一帧凝固。
    // 新流程：emitTaskEnd 末尾推一次 TASK_TICK（finalTick=true），CS 据此把 ctxEl 切到终态文案。
    const agent = new FakeAgent();
    const bridge = new FakeBridge(defaultResponder());
    const events: any[] = [];
    const deps = buildDeps({ agent, bridge, config: makeConfig({ target_count: 3 }) });
    deps.emit = (e: any) => {
      events.push(e);
    };
    const orch = new WorkflowOrchestrator(deps);
    await orch.run('task_25');

    // emit 顺序：所有 emitStep(i, 'task_done') 之后 → TASK_END → 末尾 finalTick TASK_TICK
    const taskTickEvent = events.find((e) => e.type === 'TASK_TICK');
    expect(taskTickEvent).toBeDefined();
    // finalTick 应该含 sent/target（来自 state.sent / config.target_count）
    expect(typeof taskTickEvent.sent).toBe('number');
    expect(typeof taskTickEvent.target).toBe('number');
    expect(taskTickEvent.target).toBe(3);
    // 用时应 ≥ 0
    expect(taskTickEvent.elapsedSec).toBeGreaterThanOrEqual(0);
  });

  it('26) 暂停终态不推 TASK_TICK finalTick（避免误判"全部完成"——保留 resume 入口清晰）', async () => {
    // 暂停（user_paused / anomaly_paused）下，progress bar 不切终态 visual，
    // 同样不应推 finalTick（让续跑时仍能基于最新用时继续推进）。
    // 这里用 D4 异常 pause 路径触发：每 1 岗检查一次 + 模拟疑似 captcha 信号 → pause。
    const agent = new FakeAgent();
    agent.d4 = { is_risk: true, type: 'captcha', action: 'pause_and_notify' };
    // precheckSignal 必须传 'suspected_captcha'，否则 PRECHECK_ANOMALY 返回 null → continue。
    // target=5：保持检查 anomaly 的空间（target=1 时会先命中 target_reached 跳出，根本走不到 anomaly check）。
    const bridge = new FakeBridge(defaultResponder({ precheckSignal: 'suspected_captcha' }));
    const events: any[] = [];
    const deps = buildDeps({
      agent,
      bridge,
      config: makeConfig({ target_count: 5 }),
      anomalyEvery: 1, // 每 1 岗查一次 → 第 1 岗完成后触发 D4 pause
    });
    deps.emit = (e: any) => {
      events.push(e);
    };
    const orch = new WorkflowOrchestrator(deps);
    await orch.run('task_26');

    // 任务暂停时（isPauseEnd=true），emitTaskEnd 末尾不推 finalTick。
    const taskEndEvent = events.find((e) => e.type === 'TASK_END');
    expect(taskEndEvent?.reason).toBe('anomaly_paused');
    const tickEvents = events.filter((e) => e.type === 'TASK_TICK');
    // 周期性 setInterval 在 run() 启动后按 1s 节奏推心跳；pause 触发很快（~250ms 内），
    // 通常 0~1 个周期性 TASK_TICK 残留。最终心跳 setInterval 句柄已清。
    expect(tickEvents.length).toBeLessThanOrEqual(2);
    expect((orch as any).tickTimer).toBeNull();
  });

  it('27) D2 的 LLM 类失败不写持久化 failedKeys：换模型续跑还能把岗位捞回来（2026-08-30 修复）', async () => {
    // 老行为：单岗失败一律 state.markFailed()（"今日内不再碰"的强去重，跨 run 生效）。
    // 对页面卡死类失败是对的，但 LLM 抖动时岗位本身没问题——一旦落盘，
    // 用户换个好模型再点开始，这批岗位今天内再也投不出去，等于把"模型抽风"变成"永久漏投"。
    const persistence = new MemoryStatePersistence();
    const responder = (cmd: CSCommand): CSResult => {
      if (cmd.type === 'DISCOVER_JOBS') {
        const comm = new Set(cmd.communicatedToday ?? []);
        const session = new Set(cmd.sessionSeenKeys ?? []);
        // 只给 1 个候选，且发现次数用尽后返回空（避免无限续跑）
        const cands = makeCandidates(1).filter((c) => !comm.has(c.job_key) && !session.has(c.job_key));
        return {
          type: 'JOBS_DISCOVERED',
          candidates: cands,
          stats: { scrollCount: 1, totalSeen: 1, matched: cands.length, deduped: 0, exitReason: 'candidates_full' },
          dedupLogs: [],
        };
      }
      return defaultResponder()(cmd);
    };

    // ---- run1：D2 全程抛 LLMUnavailableError（模拟模型挂了）----
    const agent1 = new FakeAgent();
    agent1.d2Throw = true;
    const deps1 = buildDeps({
      agent: agent1,
      bridge: new FakeBridge(responder),
      config: makeConfig({ target_count: 1 }),
      persistence,
    });
    await new WorkflowOrchestrator(deps1).run('task_27_run1');

    expect(deps1.state.failed).toBeGreaterThanOrEqual(1); // 失败计数照常
    // 关键：不能落进持久化失败集合
    expect(deps1.state.failedKeys.has('cand_0')).toBe(false);

    // ---- run2：模型恢复（D2 正常），共享同一 persistence ----
    const agent2 = new FakeAgent();
    const bridge2 = new FakeBridge(responder);
    const deps2 = buildDeps({
      agent: agent2,
      bridge: bridge2,
      config: makeConfig({ target_count: 1 }),
      persistence,
    });
    await new WorkflowOrchestrator(deps2).run('task_27_run2');

    // 岗位被重新捞起并成功发出（换模型续跑不再漏投）
    expect(agent2.calls['D2'] ?? 0).toBeGreaterThanOrEqual(1);
    expect(deps2.state.sent).toBe(1);
  });

  it('28) D7 视觉决策失败 → 转 DOM+D5 兜底，任务不暂停（2026-08-30 口径变更）', async () => {
    // 老行为：D7 调用失败直接抛 LLMUnavailableError → 冒泡 handleRunFailure → 任务暂停。
    // 新行为：弹提示 + 转 DOM 兜底（"切哪个分区"仍由 D5 这个 LLM 节点决定，不是代码规则顶替）。
    const agent = new FakeAgent();
    agent.d7Throw = true; // D7 视觉调用失败
    agent.d5NextTag = '前端'; // DOM 兜底的 D5 决策成功
    const events: any[] = [];
    const deps = buildDeps({ agent, bridge: new FakeBridge(defaultResponder({ discoverCount: 0 })) });
    deps.emit = (e: any) => {
      events.push(e);
    };
    const orch = new WorkflowOrchestrator(deps);
    await orch.run('task_28');

    // 不该抛错、不该进暂停态
    expect(deps.state.status).not.toBe('paused');
    // 有 LLM 不稳定提示
    const notifies = events.filter((e) => e.type === 'NOTIFY' && e.level === 'warn');
    expect(notifies.some((e) => String(e.message).includes('LLM 连接不稳定'))).toBe(true);
    // D7 失败后确实转到了 DOM 兜底：LIST_JOB_SECTIONS 被扫过、D5 被调用过
    expect((deps.bridge as any).sentCommands.some((c: any) => c.type === 'LIST_JOB_SECTIONS')).toBe(true);
    expect(agent.calls['D5'] ?? 0).toBeGreaterThanOrEqual(1);
    // 最终正常结束（真实原因由具体分支给：这里分区切换成功后续无候选 → all_exhausted）
    const end = events.find((e) => e.type === 'TASK_END');
    expect(end).toBeTruthy();
    expect(end.reason).not.toBe('exception');
  });

  it('29) D4 风控判定失败仍暂停（安全优先，用户 2026-08-30 明确要求）', async () => {
    // D1/D2/D5/D7 已全部改成"只提示不暂停"，唯独 D4 保留暂停：
    // D4 出错意味着"看不出账号是不是已经被风控"，继续盲投可能把滑块/登录失效越捅越严重。
    const agent = new FakeAgent();
    agent.d4Throw = true;
    const events: any[] = [];
    const deps = buildDeps({
      agent,
      bridge: new FakeBridge(defaultResponder({ precheckSignal: 'suspected_captcha' })),
      config: makeConfig({ target_count: 5 }),
      anomalyEvery: 1,
    });
    deps.emit = (e: any) => {
      events.push(e);
    };
    const orch = new WorkflowOrchestrator(deps);
    await orch.run('task_29');

    expect(deps.state.status).toBe('paused');
    expect(deps.state.pauseReason).toBe('llm_error');
    const end = events.find((e) => e.type === 'TASK_END');
    expect(end?.reason).toBe('llm_error');
    // 提示要说明是"为安全起见暂停"，而不是含糊的"任务异常"
    const errNotify = events.filter((e) => e.type === 'NOTIFY' && e.level === 'error');
    expect(errNotify.some((e) => String(e.message).includes('风控判定'))).toBe(true);
  });

  /**
   * 计数口径回归（2026-08-30 修复）。
   *
   * 最终报告展示「已处理 X | 发送 Y | 跳过 Z | 失败 W」，用户默认这四个数能对上：
   *     X === Y + Z + W
   * 历史上两处漏洞会让等式崩掉，用户看到的就是"显示投了 31 个，实际只送到 9 个"：
   *   1. D1 结果越界 / 防重跳过：只记 processed，没记 skipped → 已处理虚高
   *   2. 前置硬校验拦截：只记 skipped，没记 processed → 跳过反过来超过已处理
   * 本用例把两个场景都跑一遍，锁死等式，防止后续改动悄悄破坏。
   */
  describe('30) 计数口径：已处理 === 发送 + 跳过 + 失败', () => {
    it('30a) 正常投递场景：全部发送成功', async () => {
      const agent = new FakeAgent();
      const deps = buildDeps({
        agent,
        bridge: new FakeBridge(defaultResponder()),
        config: makeConfig({ target_count: 5 }),
      });
      const orch = new WorkflowOrchestrator(deps);

      await orch.run('task_30a');

      const s = deps.state;
      expect(s.sent).toBe(5);
      // 核心不变量：四个计数必须闭合
      expect(s.processed).toBe(s.sent + s.skipped + s.failed);
    });

    it('30b) 前置硬校验全拦截场景：跳过数不得超过已处理数（历史漏洞）', async () => {
      // 修复前：preHardFilter 只调 recordSkipped 不调 recordProcessed，
      // 结果是 processed=0 而 skipped=5，报告出现「已处理 0 | 跳过 5」这种说不通的数字。
      const agent = new FakeAgent();
      const deps = buildDeps({
        agent,
        bridge: new FakeBridge(defaultResponder()),
        config: makeConfig({ target_count: 100, job_keywords: ['不存在的关键词'] }),
        anomalyEvery: 100,
      });
      const orch = new WorkflowOrchestrator(deps);

      await orch.run('task_30b');

      const s = deps.state;
      expect(s.sent).toBe(0);
      expect(s.skipped).toBe(5);
      // 被硬校验拦截的岗位也确实"处理过"（提取过 JD、截过薪资图），必须计入已处理
      expect(s.processed).toBe(5);
      expect(s.processed).toBe(s.sent + s.skipped + s.failed);
    });
  });
});
