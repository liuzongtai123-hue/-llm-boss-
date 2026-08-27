// ============================================================================
// decision-nodes.ts —— DecisionNodeManager（阶段 4 核心）
//
// 五个决策节点收敛在一个类里，编排器不允许绕过它直接调 LLM（铁律 A7）。
// 每个方法：组装提示词 → 调 adapter → 三级解析 → 契约校验 → 包装成 DecisionResult。
// 依赖注入：llm / prompts / parser / cache 全部由外部传入，便于单测用假实现。
//
// 与本阶段任务对应的硬约束：
//  - screenJobs：D1 结果条数必须与输入岗位数一致，否则抛 LLMContractError
//  - generateOpening：先查缓存 → 命中做关联校验(相似度) → 不过则回炉重生成
//  - D1 必须批量（由编排器保证一次传 3-5 个）；D3/D4 仅条件触发（由编排器保证）
// ============================================================================
import type {
  DecisionResult,
  D1Input,
  D1Output,
  JobBrief,
  ResumeFacts,
  D3Input,
  D3Output,
  D4Input,
  D4Output,
  D5Input,
  D5Output,
  D6Input,
  D6Output,
  D7Input,
  D7Output,
  SalaryUnit,
  SalaryRange,
} from '../shared/types';
import { parseSalaryRange } from '../background/hard-filter';
import type { LLMAdapter, ChatMessage, ImageInput, GenerateOpts } from '../llm/adapter';
import { LLMError } from '../llm/adapter';
import { PromptManager } from './prompt-manager';
import { OutputParser } from './output-parser';
import { LLMParseError, LLMContractError } from './errors';
import type { CachePort } from './cache-port';
import { dataUrlToImage, mergeSalaryImages } from './screenshot';
import { similarity } from './opening-selfcheck';
import { jdFingerprint } from '../shared/utils';

/** 开场白禁止的开头（铁律：不以 BOSS 姓名/称呼开头；也不许模板化套话起手）。
 *  ⚠️ 关键约束收敛：只禁「您好/你好 + 称呼/姓名」的组合（如"您好张总""你好李经理"），
 *  不单独禁止"您好/你好"——后者是 BOSS 上正常的真人礼貌开头（如"您好看到贵司…"）。
 *  单独禁止"您好"会误伤大量自然表达，逼 LLM 反复重生成直至兜底模板，反而降低投递质量。 */
const SURNAMES = '张李王刘陈杨赵黄周吴徐孙马朱胡郭何高林郑谢罗梁宋唐许韩冯邓曹彭曾';
const HONORIFIC_AFTER_HELLO = `(?:[${SURNAMES}]总|先生|女士|老板|经理|总监|主管|老师)`;
const FORBIDDEN_OPENER_PATTERNS: RegExp[] = [
  // 红线1：直接以 BOSS 称呼/姓名开头（编造对方身份）
  new RegExp(`^[${SURNAMES}]总`),
  /^老板/,
  /^亲/,
  /^尊敬的/,
  /^在吗/,
  /^贵公司/i,
  /看到您在线/,
  // 红线2：您好/你好 + 称呼/姓名（"您好张总""你好李经理""您好先生"之类组合）
  new RegExp(`^您好?[\\s，,。！!]*${HONORIFIC_AFTER_HELLO}`),
  new RegExp(`^你好?[\\s，,。！!]*${HONORIFIC_AFTER_HELLO}`),
  // 西文称呼开头（BOSS 上偏机器人腔）
  /^hi[\s,!.]/i,
  /^hello/i,
];

const MAX_OPENING_LEN = 300;
/** 关联校验阈值：缓存命中后，开场白与「本岗JD+简历摘要」的相似度低于此值则视为雷同/错位，回炉 */
const RELEVANCE_THRESHOLD = 0.08;

/**
 * PRD 4.3 格式强调：JSON 解析失败重试时，追加到用户提示词末尾，强制模型只输出合法 JSON。
 */
const PARSE_EMPHASIS =
  '\n\n【重要】你上一次的输出不是合法 JSON，本次必须只输出一个合法 JSON 对象，直接以 { 开头，不要任何解释、前言或 markdown 代码块标记。';

/**
 * 薪资确定性裁决（adjudicateSalary）用到的语义词表。
 * 判断 LLM 是否因「薪资口算」误拒岗位时，必须「薪资语义词」与「区间比较语义词」同时命中
 * （详见 adjudicateSalary 的注释——2026-08-23 收窄正则，防止误撤销 LLM 的其它维度拒绝）。
 */
const SALARY_LEXICON = /薪资|薪酬|工资|月薪|日薪|时薪|年薪|元\/天|元\/月|元\/时|元\/小时|\d+\s*[kKＫ]|万/;
const RANGE_COMPARE = /超出|超过|高于|低于|上限|下限|区间|范围|预算|期望区间|期望薪资|期望范围/;

/** 计薪单位 → 中文标签（裁决报告文案用） */
const SALARY_UNIT_LABEL: Record<SalaryUnit, string> = {
  monthly: '元/月',
  daily: '元/天',
  hourly: '元/时',
};

export class DecisionNodeManager {
  constructor(
    private llm: LLMAdapter,
    private prompts: PromptManager,
    private parser: OutputParser,
    private cache: CachePort,
  ) {}

  /**
   * 轻握手：把 LLMAdapter.ping() 的成功/失败透出，供编排器在任务开始前做可视的「模型就绪」检查。
   * 失败不抛错，编排器据此切换 chip 文案（D1/D2 调用时还会自己再失败一次）。
   */
  async pingLlm(): Promise<boolean> {
    try {
      return await this.llm.ping();
    } catch {
      return false;
    }
  }

  /**
   * 统一的「调用 LLM → 三级解析」通道，内置 PRD 4.3 的 JSON 解析失败重试：
   * 第一次解析失败（LLMParseError）→ 提示词追加格式强调 → 重试 1 次；仍失败则上抛。
   * 契约错误（LLMContractError）与其它错误不重试（结构已解析成功，重试价值有限）。
   */
  private async callAndParse<T>(
    node: string,
    system: string,
    buildUser: (withEmphasis: boolean) => string,
    parse: (raw: string) => T,
    opts: GenerateOpts & { image?: ImageInput },
  ): Promise<{ raw: string; data: T }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const messages: ChatMessage[] = [
        { role: 'system', content: system },
        { role: 'user', content: buildUser(attempt === 1) },
      ];
      const raw = opts.image
        ? await this.llm.generateWithImage(messages, opts.image, opts)
        : await this.llm.generate(messages, opts);
      try {
        return { raw, data: parse(raw) };
      } catch (e) {
        if (!(e instanceof LLMParseError) || attempt === 1) throw e;
        console.warn(`[BOSS ${node}] LLM 输出解析失败，追加格式强调后重试 1 次`);
      }
    }
    throw new Error('unreachable');
  }

  /**
   * D1 专属调用入口：统一 temperature=0.2 / maxTokens=2000，可选附带薪资长图（视觉通道）。
   * screenJobs 的视觉 / 降级纯文本 / 常规纯文本三个分支复用同一通道，消除重复。
   */
  private callD1(system: string, user: string, image?: ImageInput): Promise<{ raw: string; data: D1Output }> {
    return this.callAndParse<D1Output>(
      'D1',
      system,
      (emphasis) => user + (emphasis ? PARSE_EMPHASIS : ''),
      (r) => this.parser.parse<D1Output>(r),
      image ? { temperature: 0.2, maxTokens: 2000, image } : { temperature: 0.2, maxTokens: 2000 },
    );
  }

  /**
   * 视觉能力探测（PRD 5.1.4）：未开启视觉时打印降级告警，返回是否可用视觉。
   * D3/D4 共用，避免「不看截图却让用户以为模型看过」的静默丢图。
   */
  private visionMode(node: string, actionLabel: string): boolean {
    const vision = this.llm.supportsVision ?? true;
    if (!vision) {
      console.warn(
        `[BOSS ${node}] LLM 未开启视觉能力：${actionLabel}降级为纯文本输入（不看截图），判定可能不准确`,
      );
    }
    return vision;
  }

  // -------------------------------------------------------------------------
  // D1 岗位筛选（批量，纯文本；有薪资截图时走视觉通道看真实薪资）
  // -------------------------------------------------------------------------
  async screenJobs(input: D1Input): Promise<DecisionResult<D1Output>> {
    const t0 = performance.now();
    const { system, user } = this.prompts.buildD1(input);
    const shots = input.salary_screenshots;
    let raw: string;
    let data: D1Output;
    if (shots && shots.length > 0) {
      // 多张薪资小图拼成一张长条图（顺序 = job_index），视觉模型看真实薪资（BOSS 字体编码反爬）
      try {
        // ⚠️ 关键修复：拼图是「一张」匿名长图，但 prompt 旧版只说"salary_screenshots 按 job_index 对应"，
        // 模型误以为有多张独立图，结果只输出有截图的那 1 个岗位 → 其余 job_index 被 normalizeD1 填成
        // "LLM 返回结果缺失，保守跳过"。这里显式声明长图从左到右第 k 块 = job_index=k 的薪资区域，
        // 并强制要求对每个 job_index 都输出一条结果。
        const indices = shots.map((s) => s.job_index);
        const hint =
          `\n\n[薪资视觉通道] 已附一张「薪资长图」（单张图片，非多张）：从左到右第 k 块` +
          `（k=0,1,2,…）依次对应 job_index = ${indices.join(', ')} 的岗位薪资区域截图。` +
          `请逐个读取每块中的真实薪资数字（BOSS 用字体编码，文本 salary_range 可能是乱码，必须以图为准）。` +
          `你必须为输入中的【每一个】job_index（0 到 ${Math.max(0, input.jobs.length - 1)}）都输出一条结果，` +
          `不得遗漏、不得错位、不得把没对应截图的岗位当成"无结果"。`;
        const grid = await mergeSalaryImages(shots.map((s) => s.data_url));
        const ret = await this.callD1(system, user + hint, dataUrlToImage(grid));
        raw = ret.raw;
        data = ret.data;
      } catch (e) {
        // ⚠️ 阶段 11 铁律：LLM 视觉调用失败（网络/超时/解析/契约）绝不能静默降级为纯文本继续判定——
        // 那等于「LLM 失败后返回规则/降级结果」，会让用户误以为模型看过真实薪资截图。
        // 只有「本地拼图失败」（mergeSalaryImages 抛错，非 LLM 问题，如单张截图损坏）才允许降级纯文本。
        if (!(e instanceof LLMParseError || e instanceof LLMContractError || e instanceof LLMError)) {
          // 拼图失败（本地工具问题）→ 降级纯文本（薪资可能乱码，D1 尽力判断）
          const ret = await this.callD1(system, user);
          raw = ret.raw;
          data = ret.data;
        } else {
          // LLM 调用失败 → 原样抛出，冒泡到 handleRunFailure → 任务暂停
          throw e;
        }
      }
    } else {
      const ret = await this.callD1(system, user);
      raw = ret.raw;
      data = ret.data;
    }
    // ⚠️ 智谱 glm-4v-flash 等免费视觉模型对 D1 的结构输出不稳定（顶层数组 /
    // results 单对象 / 结果被包在其它字段下等），先归一化为标准 {results:[...]}
    // 再交给 normalizeD1 校验与补齐，否则会直接抛「D1 返回结构异常：缺少 results 数组」。
    data = coerceD1Structure(data);
    this.normalizeD1(data, input.jobs.length);
    // ⚠️ 架构分层（2026-08-23）：LLM 只读字、代码做区间判断。
    // 对乱码岗位，LLM 输出的 salary_text 由代码做确定性区间裁决：
    // 越界一票否决（强制不投），合规则放行；读不出/没回则不误杀（保留 LLM 判断）。
    data.results = adjudicateSalary(data.results, input.user_config.salary_ranges);
    return {
      node: 'D1',
      data,
      raw,
      latencyMs: performance.now() - t0,
      fromCache: false,
    };
  }

  // -------------------------------------------------------------------------
  // D2 开场白（带缓存 + 关联校验 + 回炉）
  // -------------------------------------------------------------------------
  async generateOpening(
    job: JobBrief,
    resume: ResumeFacts,
    userInstruction?: string,
  ): Promise<DecisionResult<string>> {
    // 2026-08-24：把 userInstruction 纳入缓存键，避免「改了提示词但读到旧指令生成的缓存」。
    const key = openingCacheKey(job, resume, userInstruction);

    // ⚠️ 2026-08-21 修复（开场白串岗）：JD 正文为空时缓存键不可靠——
    // jdFingerprint('') 恒为同一值，多个 JD 提取失败的岗位会共享同一缓存键，
    // 导致第一个岗位的开场白被后续所有岗位复用（用户实测"发送的是其他岗位的开场白"）。
    // JD 为空时禁用缓存（不读不写），强制每岗实时生成，杜绝串岗。
    const jdHasText = (job.jd_text || '').trim().length > 0;

    // 1) 先查缓存（仅 JD 非空时）
    const hit = jdHasText ? await this.cache.get(key) : null;
    if (hit && this.isCacheValid(hit, job, resume)) {
      return {
        node: 'D2',
        data: hit,
        raw: hit,
        latencyMs: 0,
        fromCache: true,
      };
    }

    // 2) 缓存未命中 / 命中但关联校验不过 → 回炉重生成（最多 5 次，确保合规）
    const t0 = performance.now();
    const maxAttempts = 5;
    let text = '';
    let lastViolation: string | undefined;
    // v5 通用方案：用户提示词**原样、完整、最高优先级**交给 LLM（见 buildD2）；
    // 系统只保 SAFETY 底线，不对用户指令做「穷举式」机器解析改写。
    // 唯一保留的机器可判定硬格式 = 「以X开头」（X 任意 1-8 字，不穷举具体词），
    // 因为这是最常见的硬性格式要求，且 X 任意 → 不绑定到特定词 → 不会破坏别的提示词。
    const openerRule = this.extractOpenerRule(userInstruction);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const { system, user } = this.prompts.buildD2(job, resume, userInstruction, lastViolation);
      const raw = await this.llm.generate(
        [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        { temperature: 0.7, maxTokens: 500 },
      );
      const candidate = raw.trim();
      text = candidate;

      // 1) 自动后处理修复（去禁止前缀/超长截断）——只保 SAFETY，不改写用户内容
      const fixed = this.tryFixOpening(candidate, openerRule?.prefix);
      if (fixed) {
        text = fixed;
        // opener 硬格式保底：用户要求「以X开头」且修复后仍不满足 → 重试
        if (openerRule && !text.startsWith(openerRule.prefix)) {
          lastViolation = `请务必以"${openerRule.prefix}"开头（用户的硬性格式要求，必须遵守）`;
          continue;
        }
        break;
      }

      // 2) SAFETY 校验（不可破：禁具体人名/超长/空；用户显式要求的 opener 前缀在此豁免）
      const safetyViolation = this.getOpeningViolation(candidate, openerRule?.prefix);
      if (safetyViolation) {
        lastViolation = safetyViolation;
        continue;
      }

      // 3) 通用 opener 硬格式保底：用户明确要求「以X开头」且 LLM 没满足 → 重试
      if (openerRule && !candidate.startsWith(openerRule.prefix)) {
        lastViolation = `请务必以"${openerRule.prefix}"开头（用户明确要求，必须遵守）`;
        continue;
      }

      break; // 全部通过
    }

    // 3) 兜底：LLM 5 次主循环仍不达标 → 再让 LLM 基于用户指令生成一次
    //    （通用兜底，不套程序模板——旧版程序模板无法体现用户任意提示词，易与指令冲突）
    const openerFailed = !!openerRule && !text.startsWith(openerRule.prefix);
    if (!this.validateOpening(text) || openerFailed) {
      text = await this.buildFallbackOpening(job, resume, userInstruction);
      console.warn(
        `[BOSS D2] LLM ${maxAttempts} 次生成开场白仍不达标（最后问题：${
          lastViolation ?? '未知'
        }），已通过 LLM 兜底重新生成。`,
      );
    }

    // 3) 只有合规且 JD 非空才落缓存，避免把"以张总您好开头"的脏文本缓存住，
    //    也避免 JD 为空时把某一岗的开场白缓存成所有岗位的共享结果（串岗）。
    if (jdHasText) {
      await this.cache.set(key, text, 'D2');
    }

    return {
      node: 'D2',
      data: text,
      raw: text,
      latencyMs: performance.now() - t0,
      fromCache: false,
    };
  }

  // -------------------------------------------------------------------------
  // D3 发送校验（截图，仅 DOM 失败时调用）
  // -------------------------------------------------------------------------
  async verifySend(input: D3Input): Promise<DecisionResult<D3Output>> {
    const t0 = performance.now();
    const { system, user } = this.prompts.buildD3(input.context);
    const vision = this.visionMode('D3', '发送校验');
    const ret = await this.callAndParse<D3Output>(
      'D3',
      system,
      (emphasis) => user + (emphasis ? PARSE_EMPHASIS : ''),
      (r) => this.parser.parse<D3Output>(r),
      vision ? { temperature: 0, image: dataUrlToImage(input.screenshot) } : { temperature: 0 },
    );
    this.assertD3(ret.data);
    return { node: 'D3', data: ret.data, raw: ret.raw, latencyMs: performance.now() - t0, fromCache: false };
  }

  // -------------------------------------------------------------------------
  // D4 异常检测（截图，仅规则预检出信号时调用）
  // -------------------------------------------------------------------------
  async detectAnomaly(input: D4Input): Promise<DecisionResult<D4Output>> {
    const t0 = performance.now();
    const { system, user } = this.prompts.buildD4(input.signal);
    const vision = this.visionMode('D4', '异常检测');
    const ret = await this.callAndParse<D4Output>(
      'D4',
      system,
      (emphasis) => user + (emphasis ? PARSE_EMPHASIS : ''),
      (r) => this.parser.parse<D4Output>(r),
      vision ? { temperature: 0, image: dataUrlToImage(input.screenshot) } : { temperature: 0 },
    );
    this.assertD4(ret.data);
    return { node: 'D4', data: ret.data, raw: ret.raw, latencyMs: performance.now() - t0, fromCache: false };
  }

  // -------------------------------------------------------------------------
  // D5 标签切换（纯文本，极少调用）
  // -------------------------------------------------------------------------
  async switchTag(input: D5Input): Promise<DecisionResult<D5Output>> {
    const t0 = performance.now();
    const { system, user } = this.prompts.buildD5(input);
    const ret = await this.callAndParse<D5Output>(
      'D5',
      system,
      (emphasis) => user + (emphasis ? PARSE_EMPHASIS : ''),
      (r) => this.parser.parse<D5Output>(r),
      { temperature: 0.3, maxTokens: 200 },
    );
    this.assertD5(ret.data);
    return { node: 'D5', data: ret.data, raw: ret.raw, latencyMs: performance.now() - t0, fromCache: false };
  }

  // -------------------------------------------------------------------------
  // D6 页面操作决策（LLM 决定"点哪里、怎么点"，N2 页面筛选用）
  // -------------------------------------------------------------------------
  async decidePageAction(input: D6Input): Promise<DecisionResult<D6Output>> {
    const t0 = performance.now();
    const { system, user } = this.prompts.buildD6(input);
    const ret = await this.callAndParse<D6Output>(
      'D6',
      system,
      (emphasis) => user + (emphasis ? PARSE_EMPHASIS : ''),
      (r) => this.parser.parse<D6Output>(r),
      { temperature: 0, maxTokens: 300 },
    );
    this.assertD6(ret.data, input.snapshot);
    return { node: 'D6', data: ret.data, raw: ret.raw, latencyMs: performance.now() - t0, fromCache: false };
  }

  // -------------------------------------------------------------------------
  // D7 分区标签视觉定位（截图 + 视觉模型，文本扫描全部失败时的兜底）
  // -------------------------------------------------------------------------
  async locateSectionTab(input: D7Input): Promise<DecisionResult<D7Output>> {
    const t0 = performance.now();
    const vision = this.llm.supportsVision ?? true;
    if (!vision) {
      throw new LLMError('当前 LLM 未开启视觉能力（supportsVision=false），无法做分区标签视觉定位', {
        retryable: false,
      });
    }
    const { system, user } = this.prompts.buildD7(input);
    const ret = await this.callAndParse<D7Output>(
      'D7',
      system,
      (emphasis) => user + (emphasis ? PARSE_EMPHASIS : ''),
      (r) => this.parser.parse<D7Output>(r),
      { temperature: 0, maxTokens: 300, image: dataUrlToImage(input.screenshot) },
    );
    this.assertD7(ret.data);
    return { node: 'D7', data: ret.data, raw: ret.raw, latencyMs: performance.now() - t0, fromCache: false };
  }

  // =========================================================================
  // 私有工具
  // =========================================================================

  /** D2 缓存键：必须含 JD 指纹 + 简历指纹 + 身份（铁律 C2） */
  private isCacheValid(cached: string, job: JobBrief, resume: ResumeFacts): boolean {
    if (!this.validateOpening(cached)) return false;
    // 关联校验（C2）：缓存文本必须确实与"本岗 JD + 简历摘要"相关，否则视为错位/雷同，回炉
    const corpus = `${job.jd_text} ${resume.summary}`;
    return similarity(cached, corpus) >= RELEVANCE_THRESHOLD;
  }

  /** 开场白合规校验：非空、≤300 字、不以禁止称呼开头。
   *  allowedPrefix：用户明确要求的「以X开头」前缀——文本以它开头时，该前缀不按 SAFETY 红线否决。 */
  private validateOpening(text: string, allowedPrefix?: string): boolean {
    return this.getOpeningViolation(text, allowedPrefix) === null;
  }

  /**
   * v5 通用方案：只抽「以X开头」这一种真正通用的硬格式要求。
   *
   * 设计取舍（关键）——之前 v3/v4 把用户提示词当「我程序穷举的几种句式」处理：
   * 只识别「以X开头/简短/不分段/避免X」，换个用户写「用粤语」「突出数据分析」
   * 「别提前公司名字」就完全失效，甚至错误正则把正常文本改坏。这是治标不治本。
   *
   * 正确做法：用户提示词**原样、完整、最高优先级**交给 LLM 执行（见 buildD2），
   * 系统只保 SAFETY 底线，不去穷举/改写用户的任意意图。
   *
   * 唯一保留的机器可判定硬格式 = 「以X开头」（X 任意 1-8 字，中英文均可）：
   * - 它是最常见、最明确的格式要求；
   * - X 任意 → 不绑定到「您好/你好/Hi」等特定词 → 不会破坏别的提示词；
   * - 其余风格/格式要求（简短/不分段/粤语/避免X…）交给 LLM 自觉遵守
   *   （系统 STYLE 已让位，不再压用户偏好）。
   */
  private extractOpenerRule(instr?: string): { prefix: string } | null {
    if (!instr || !instr.trim()) return null;
    const t = instr.trim();
    // 「以"X"为开头」「以X开头」「用X开头」——X 任意 1-8 字（中英文）。
    // 关键：捕获组必须排除连接词「为/做」，否则贪婪匹配会把「以您好**为**开头」
    // 误抽成「您好为」，导致 opener 保底永远对不上、开场白被反复重试直至兜底模板。
    const m = t.match(/(?:以|用)["'「『]?([^"'」』\s，。；为做]{1,8})["'」』]?(?:为|做)?开头/);
    const opener = m?.[1];
    if (opener && opener.length >= 1 && opener.length <= 8) return { prefix: opener };
    return null;
  }

  /** 返回开场白不合规的具体原因；合规返回 null。
   *  allowedPrefix：用户明确要求的 opener 前缀。文本以该前缀开头、且某禁止模式正是匹配该前缀时，
   *  视为用户主动选择的风格（如「以老板好为开头」），对该模式放行，不按 SAFETY 红线否决。 */
  private getOpeningViolation(text: string, allowedPrefix?: string): string | null {
    const t = (text || '').trim();
    if (t.length === 0) return '开场白为空';
    if (t.length > MAX_OPENING_LEN) return `开场白 ${t.length} 字，超过 ${MAX_OPENING_LEN} 字上限`;
    for (const re of FORBIDDEN_OPENER_PATTERNS) {
      if (re.test(t)) {
        // 用户显式要求的 opener 前缀豁免：仅当文本以该前缀开头、且此禁止模式匹配的就是该前缀本身
        if (allowedPrefix && t.startsWith(allowedPrefix) && re.test(allowedPrefix)) {
          continue;
        }
        const matched = t.match(re)?.[0] ?? '禁止称呼';
        return `以禁止称呼/套话开头："${matched}"`;
      }
    }
    return null;
  }

  /**
   * 尝试自动修复开场白常见违规（去掉禁止前缀、超长截断）。
   * 返回修复后的合规文本；无法修复返回 null。
   *  allowedPrefix：用户明确要求的 opener 前缀——不剥离该前缀（避免把用户主动指定的开头改坏）。
   */
  private tryFixOpening(text: string, allowedPrefix?: string): string | null {
    let t = (text || '').trim();
    if (t.length === 0) return null;

    // 1) 去掉开头禁止称呼/套话：连续剥离，直到不再匹配或剥离 3 次
    for (let i = 0; i < 3; i++) {
      let changed = false;
      for (const re of FORBIDDEN_OPENER_PATTERNS) {
        if (re.test(t)) {
          // 用户显式要求的 opener 前缀豁免：不剥离用户主动指定的开头（如「老板好」）
          if (allowedPrefix && t.startsWith(allowedPrefix) && re.test(allowedPrefix)) {
            continue;
          }
          t = t.replace(re, '').trim();
          changed = true;
          break;
        }
      }
      if (!changed) break;
    }
    if (t.length === 0) return null;

    // 2) 超长截断：优先在句子/逗号/句号处截断，保留语义完整
    if (t.length > MAX_OPENING_LEN) {
      const cut = t.slice(0, MAX_OPENING_LEN);
      // 从末尾向前找最近的自然断句点
      const breakpoints = ['。', '，', '；', '、', ' ', '\n'];
      let idx = -1;
      for (const bp of breakpoints) {
        const i = cut.lastIndexOf(bp);
        if (i > idx) idx = i;
      }
      // 至少保留 150 字，避免截断后过短
      const minKeep = Math.min(150, MAX_OPENING_LEN);
      if (idx >= minKeep) {
        t = cut.slice(0, idx + 1).trim();
      } else {
        t = cut.trim();
      }
    }

    return this.validateOpening(t, allowedPrefix) ? t : null;
  }

  /**
   * 兜底生成：LLM 5 次主循环仍不达标时调用。
   *
   * v5 通用方案：不再用程序模板套（旧版 buildFallbackOpening 只能拼「我是...看到...岗位」，
   * 无法体现用户任意提示词，且易与用户指令冲突）。改为**再让 LLM 基于用户指令生成一次**，
   * 明确「必须遵守用户自定义提示词」。这次仍失败（极罕见，如 LLM 持续不可用）才退回纯
   * SAFETY 模板（不携带用户指令语义，仅保证安全底线），由上层日志告警。
   */
  private async buildFallbackOpening(
    job: JobBrief,
    resume: ResumeFacts,
    userInstruction?: string,
  ): Promise<string> {
    const opener = this.extractOpenerRule(userInstruction);
    try {
      const { system, user } = this.prompts.buildD2(
        job,
        resume,
        userInstruction,
        '你上一版未能满足用户的自定义提示词要求，本次务必严格遵守用户的自定义提示词来写开场白',
      );
      const raw = await this.llm.generate(
        [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        { temperature: 0.7, maxTokens: 500 },
      );
      const candidate = raw.trim();
      if (this.validateOpening(candidate, opener?.prefix) && (!opener || candidate.startsWith(opener.prefix))) {
        return candidate;
      }
    } catch {
      // LLM 兜底调用失败 → 退回纯安全模板
    }
    return this.buildSafetyTemplate(job, resume);
  }

  /** 纯 SAFETY 模板：仅保证安全底线（非空/≤300/禁具体人名/含岗位信息），不携带用户指令语义 */
  private buildSafetyTemplate(job: JobBrief, resume: ResumeFacts): string {
    const identityMap: Record<string, string> = { fulltime: '全职', parttime: '兼职', intern: '实习' };
    const label = identityMap[resume.identity_type] ?? '求职者';
    const summary = (resume.summary || '').replace(/[\r\n]+/g, ' ').slice(0, 50);
    const body = `我是${label}，${summary ? summary + '，' : ''}看到${job.company_name}的${job.job_title}岗位，我的能力和岗位要求比较匹配，方便进一步沟通吗？`;
    const fixed = this.tryFixOpening(body);
    return fixed ?? body.slice(0, MAX_OPENING_LEN);
  }

  /** D1 契约校验：条数必须对得上，且每条必填字段齐全 */
  private assertD1(out: D1Output, expected: number): void {
    if (!out || !Array.isArray(out.results)) {
      throw new LLMContractError('D1 返回结构异常：缺少 results 数组');
    }
    if (out.results.length !== expected) {
      throw new LLMContractError(`D1 期望 ${expected} 条结果，实际 ${out.results.length} 条`);
    }
    for (const r of out.results) {
      if (
        typeof r?.job_index !== 'number' ||
        typeof r?.match !== 'boolean' ||
        typeof r?.reason !== 'string' ||
        typeof r?.confidence !== 'number'
      ) {
        throw new LLMContractError('D1 存在结果缺少必填字段(job_index/match/reason/confidence)');
      }
    }
  }

  /**
   * D1 结果归一化：LLM 输出可能因 token 不足或格式问题导致条数不足。
   * 策略：保留已有结果；缺失的 job_index 用「match:false, 保守跳过」补齐；
   * 多出的结果直接截断。这样不会因为单批次 LLM 输出不完整就终止整个任务。
   */
  private normalizeD1(out: D1Output, expected: number): void {
    if (!out || !Array.isArray(out.results)) {
      throw new LLMContractError('D1 返回结构异常：缺少 results 数组');
    }

    // 只保留字段完整的结果
    const valid = out.results.filter(
      (r) =>
        r &&
        typeof r.job_index === 'number' &&
        typeof r.match === 'boolean' &&
        typeof r.reason === 'string' &&
        typeof r.confidence === 'number',
    );

    let normalized: typeof valid;
    if (valid.length === expected) {
      // ⚠️ 2026-08-21 修复（岗位错配）：原实现按 LLM 输出顺序盲目重编号，LLM 乱序
      // 输出（如 [2,0,1]）时结果会整体错位到错误岗位 → 投错岗位 / 生成错岗开场白。
      // 改为：先按 job_index 升序排序；若排序后索引恰好构成 0..n-1（无重复无缺失），
      // 直接按索引对应（不再重编号）；否则才退回按顺序重编号兜底。
      const sorted = [...valid].sort((a, b) => a.job_index - b.job_index);
      const complete = sorted.every((r, i) => r.job_index === i);
      normalized = complete ? sorted : valid.map((r, i) => ({ ...r, job_index: i }));
    } else {
      // 按 job_index 去重，优先保留后面的（LLM 通常按顺序输出）
      const byIndex = new Map<number, (typeof valid)[number]>();
      for (const r of valid) {
        byIndex.set(r.job_index, r);
      }

      // 补齐缺失的 index
      normalized = [];
      for (let i = 0; i < expected; i++) {
        if (byIndex.has(i)) {
          normalized.push(byIndex.get(i)!);
        } else {
          normalized.push({
            job_index: i,
            match: false,
            reason: 'LLM 返回结果缺失，保守跳过',
            confidence: 0,
          });
        }
      }
    }

    out.results = normalized;
  }

  private assertD3(data: D3Output): void {
    const types = ['silent_blocked', 'input_lost', 'button_disabled', 'unknown', null];
    if (typeof data?.sent !== 'boolean' || !types.includes(data?.error_type as string | null)) {
      throw new LLMContractError('D3 返回结构异常：sent 必须为布尔，error_type 必须在允许集合内');
    }
  }

  private assertD4(data: D4Output): void {
    const types = ['login_expired', 'captcha', 'daily_limit', 'false_alarm', 'unknown'];
    const actions = ['pause_and_notify', 'terminate', 'continue'];
    if (
      typeof data?.is_risk !== 'boolean' ||
      !types.includes(data?.type) ||
      !actions.includes(data?.action)
    ) {
      throw new LLMContractError('D4 返回结构异常：is_risk/type/action 不符合契约');
    }
  }

  private assertD5(data: D5Output): void {
    const ok =
      data &&
      (typeof data.next_tag === 'string' || data.next_tag === null) &&
      typeof data.reason === 'string';
    if (!ok) {
      throw new LLMContractError('D5 返回结构异常：next_tag 必须为 string|null，reason 必须为 string');
    }
  }

  /** D6 契约校验：action 合法；click 时 target_text 必须来自快照（或至少非空可匹配） */
  private assertD6(data: D6Output, snapshot: D6Input['snapshot']): void {
    const actions = ['click', 'hover', 'esc', 'done', 'fail'];
    if (!data || typeof data.action !== 'string' || !actions.includes(data.action)) {
      throw new LLMContractError('D6 返回结构异常：action 必须在 click/hover/esc/done/fail 中');
    }
    if (data.action === 'click' || data.action === 'hover') {
      const t = (data.target_text ?? '').trim();
      if (!t) {
        throw new LLMContractError('D6 返回结构异常：click 必须带 target_text');
      }
      // target_text 应能在快照中找到近似匹配；找不到不抛错（交给执行层兜底），
      // 但记录一条警告，便于诊断 LLM 幻觉
      if (!snapshot.some((s) => s.text.includes(t) || t.includes(s.text))) {
        console.warn('[BOSS D6] target_text 不在快照中：' + t);
      }
    }
  }

  /** D7 契约校验：found/current_label/next_label 类型正确；bbox_frac 坐标必须归一化 0~1 */
  private assertD7(data: D7Output): void {
    if (typeof data?.found !== 'boolean' || typeof data?.reason !== 'string') {
      throw new LLMContractError('D7 返回结构异常：found 必须为布尔，reason 必须为 string');
    }
    if (data.current_label !== null && typeof data.current_label !== 'string') {
      throw new LLMContractError('D7 返回结构异常：current_label 必须为 string|null');
    }
    if (data.next_label !== null && typeof data.next_label !== 'string') {
      throw new LLMContractError('D7 返回结构异常：next_label 必须为 string|null');
    }
    if (data.bbox_frac !== null) {
      const b = data.bbox_frac as { x: number; y: number; w: number; h: number };
      const nums = [b?.x, b?.y, b?.w, b?.h];
      if (nums.some((n) => typeof n !== 'number' || Number.isNaN(n) || n < 0 || n > 1)) {
        throw new LLMContractError('D7 返回结构异常：bbox_frac 的坐标必须为 0~1 的数值');
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 模块级工具（供测试与决策层共用）
// ---------------------------------------------------------------------------

/**
 * D2 缓存键：JD 指纹（优先用预计算字段）+ 简历指纹 + 身份类型 + **岗位 key**。
 * ⚠️ 2026-08-21 修复：原实现只含 JD 指纹，JD 提取为空时所有岗位共享同一缓存键 →
 * 开场白被跨岗位复用（串岗）。加入 job_key 后，即使 JD 指纹碰撞，不同岗位也不会串。
 * 备注：JD 为空时 generateOpening 已禁用缓存（不读不写），此键仅 JD 非空时生效。
 */
export function openingCacheKey(
  job: JobBrief,
  resume: ResumeFacts,
  /**
   * 2026-08-24 新增：用户自定义提示词（opening_instruction）。
   * 不同指令应生成不同开场白，必须进入缓存键，否则改了指令却读到旧指令生成的缓存结果。
   */
  userInstruction?: string,
): string {
  const jdFp = job.jd_fingerprint || jdFingerprint(job.jd_text);
  const resFp = jdFingerprint(resume.raw_text);
  // 用指纹而非明文进入缓存键：避免长指令把键撑爆、避免指令里的特殊字符（空格/换行/中文标点）造成键解析歧义
  const instrFp = userInstruction && userInstruction.trim() ? jdFingerprint(userInstruction) : 'no-instr';
  return `d2:${job.job_key || 'no-key'}:${jdFp}:${resFp}:${resume.identity_type}:${instrFp}`;
}

/**
 * D1 结构归一化（智谱 glm-4v-flash 等 OpenAI 兼容视觉模型适配）。
 *
 * GLM-4V-Flash 是免费视觉模型，对「读薪资长图 + 严格输出 {"results":[...]} JSON」
 * 这类复合任务的结构稳定性较差，实测常见返回形态：
 *   1) 顶层就是数组          [{...},{...}]            （模型把 results 内容当顶层输出）
 *   2) results 是单个对象    {"results":{...}}        （单条结果没包成数组）
 *   3) results 被二次序列化   {"results":"[...]"} / {"results":"{...}"}
 *   4) 结果被包在其它字段下  {"data":[...]} / {"output":{"results":[...]}}
 *   5) 结果缺失字段          {"job_index":0,...}      （缺 match/confidence 等，交给 normalizeD1 补齐）
 *
 * 统一归一化为标准 {results:[...]} 结构后再交给 normalizeD1 校验/补齐，
 * 避免 JSON 解析成功后因结构不符直接抛「D1 返回结构异常：缺少 results 数组」。
 * 纯函数、导出，便于单测覆盖智谱各返回形态。
 */
export function coerceD1Structure(data: unknown): D1Output {
  if (data === null || data === undefined) return data as unknown as D1Output;

  // 整体是字符串：可能是被二次序列化的 JSON（含数组 / 对象），递归归一化
  if (typeof data === 'string') {
    const t = data.trim();
    if (!t) return data as unknown as D1Output;
    try {
      return coerceD1Structure(JSON.parse(t));
    } catch {
      return data as unknown as D1Output;
    }
  }

  // 形态 1：顶层数组 → 视为 results
  if (Array.isArray(data)) {
    // 多块提取场景下，首项可能是完整的 {results:[...]}，取其 results 而非整包
    const first = data[0] as Record<string, unknown> | undefined;
    if (first && typeof first === 'object' && Array.isArray(first.results)) {
      return { results: first.results as D1Output['results'] };
    }
    return { results: data as D1Output['results'] };
  }

  if (typeof data !== 'object') return data as D1Output;
  const obj = data as Record<string, unknown>;

  // 标准形态：results 已是数组 → 原样
  if (Array.isArray(obj.results)) return data as D1Output;

  // 形态 3：results 是字符串（可能被二次序列化）
  if (typeof obj.results === 'string' && obj.results.trim()) {
    try {
      const parsed = JSON.parse(obj.results) as unknown;
      if (Array.isArray(parsed)) return { results: parsed as D1Output['results'] };
      if (parsed && typeof parsed === 'object') {
        return { results: [parsed] as D1Output['results'] };
      }
    } catch {
      /* 保留原结构，交给 normalizeD1 抛错，保留原始错误语义 */
    }
  }

  // 形态 2：results 是单个对象（非数组）→ 包成数组
  if (obj.results && typeof obj.results === 'object') {
    return { results: [obj.results] as D1Output['results'] };
  }

  // 形态 4：无 results，但存在常见包装字段为数组（或该字段下再包一层 results 数组）
  for (const key of ['data', 'output', 'result', 'list', 'items', 'jobs', 'matches']) {
    const v = obj[key] as unknown;
    if (Array.isArray(v)) return { results: v as D1Output['results'] };
    if (v && typeof v === 'object' && Array.isArray((v as Record<string, unknown>).results)) {
      return { results: (v as Record<string, unknown>).results as D1Output['results'] };
    }
  }

  // 都不匹配：原样返回，由 normalizeD1 抛出「缺少 results 数组」以保留原始错误语义
  return data as D1Output;
}

/**
 * 薪资确定性裁决（架构分层 2026-08-23：LLM 只读字，代码做区间判断）。
 *
 * D1 视觉通道中，LLM 对乱码薪资岗位输出读到的薪资原文 salary_text（如 "150-200元/天"），
 * 本函数用 parseSalaryRange + 纯数字区间比较做确定性裁决，避免 LLM 口算区间误判
 * （真机实例：150-200 元/天 被 LLM 误判为不在 100-400 元/天内，导致合规岗位被误杀）。
 *
 * 裁决规则（只做单向硬约束，不推翻 LLM 的其它维度判断）：
 *  - salary_text 能解析、且该计薪单位配置了范围：
 *      高于上限 或 低于下限 → 强制 match=false（薪资硬约束一票否决，reason 标注薪资原因）
 *      完全落在区间内 → 薪资合规，保留 LLM 对其它维度的判断（match 原样保留）
 *  - salary_text 缺失 / 解析失败（乱码/面议）→ 不做裁决（保守不误杀），保留 LLM 判断
 */
export function adjudicateSalary(
  results: D1Output['results'],
  salaryRanges: Partial<Record<SalaryUnit, SalaryRange>>,
): D1Output['results'] {
  return results.map((r) => {
    const text = (r.salary_text ?? '').trim();
    if (!text) return r; // 未输出 salary_text → 不裁决
    const parsed = parseSalaryRange(text);
    if (!parsed) return r; // 解析失败（乱码/面议/读不出）→ 保守不误杀
    const cfg = salaryRanges[parsed.unit];
    if (!cfg) return r; // 该计薪单位未启用 → 不拦截
    const unit = SALARY_UNIT_LABEL[parsed.unit];

    if (cfg.max > 0 && parsed.max > cfg.max) {
      return {
        ...r,
        match: false,
        reason: `薪资硬约束（系统裁决）：读出「${text}」，上限 ${parsed.max}${unit} 高于用户期望上限 ${cfg.max}${unit}`,
      };
    }
    if (cfg.min > 0 && parsed.min < cfg.min) {
      return {
        ...r,
        match: false,
        reason: `薪资硬约束（系统裁决）：读出「${text}」，下限 ${parsed.min}${unit} 低于用户期望下限 ${cfg.min}${unit}`,
      };
    }
    // 完全落在区间内 → 薪资合规。若 LLM 仍因薪资口算给出 match=false
    // （reason 含薪资判定词，即它违反"只读字不做算术"的指令），撤销该薪资误判——
    // 这正是真机 bug「150-200 元/天 被 LLM 误判不在 100-400 元/天内」的修复点。
    // ⚠️ 2026-08-23 修复：原撤销正则 /薪资|超|低于|范围|期望|上限|下限|预算/ 过宽——
    // 「期望」「超」「范围」等词会误匹配**非薪资**拒绝（如"要求5年经验超出候选人范围"、
    // "技能与期望岗位方向不符"、"城市不在期望范围内"），把 LLM 基于其它维度的正确
    // 拒绝强制改回 match=true → 违规岗位被投递（误投事故风险）。
    // 收窄为「薪资语义词」与「区间比较语义词」**同时命中**才撤销，两者缺一不可：
    //  - 薪资语义词：薪资/薪酬/工资/月薪/日薪/时薪/年薪/元/K/万 等（必须是薪资语境）
    //  - 区间比较词：超出/高于/低于/上限/下限/区间/范围/预算/期望区间 等（必须是数值比较语境）
    if (r.match === false && SALARY_LEXICON.test(r.reason ?? '') && RANGE_COMPARE.test(r.reason ?? '')) {
      return {
        ...r,
        match: true,
        reason: `${r.reason}（薪资已由系统确定性裁决：${text} 在用户期望 ${cfg.min}-${cfg.max}${unit} 范围内，撤销 LLM 薪资误判）`,
      };
    }
    return r; // 薪资合规且无薪资误判 → 保留 LLM 综合判断
  });
}
