// ============================================================================
// salary-detect.ts —— 「💰 薪资筛选检测」核心逻辑（纯函数，便于单测）
//
// 混合判定：可读薪资走本地硬规则（parseSalaryRange + matchesHardConstraints，
// 仅薪资维度，屏蔽城市/学历/类型/关键词）；乱码/面议等不可读薪资由调用方
// 调 D1 视觉判定后把结果合并进来。本模块不含任何 DOM / 网络 / LLM 调用。
// ============================================================================
import type { ConfigRecord } from '../shared/types';
import type { SalaryDetectJob, SalaryDetectItem, SalaryDetectRect } from '../shared/messaging';
import { parseSalaryRange, matchesHardConstraints } from './hard-filter';

/** LLM 视觉判定单岗结果（由 D1 screenJobs 产出，按 job_index 对齐） */
export interface LlmSalaryResult {
  job_index: number;
  match: boolean;
  reason: string;
  /** LLM 从薪资截图里读出的薪资原文（如 "5-6K"/"150-200元/天"），
   *  用于薪资检测面板渲染"LLM 识别薪资"字段；2026-08-23 统一输出格式新增。 */
  salary_text?: string;
}

/** 截图裁剪过程的调试信息（由调用方传入） */
export interface SalaryDetectDebugInfo {
  rect?: SalaryDetectRect;
  screenshot?: { width: number; height: number };
  crop?: { width: number; height: number };
  hasScreenshot: boolean;
  error?: string;
}

/**
 * 本地硬规则判定单岗薪资：仅看薪资维度。
 * - 薪资可解析：返回 {decided:true, ok}，ok 表示是否完全落在用户区间。
 * - 薪资不可解析（乱码/面议）：返回 {decided:false}，交由 LLM 视觉判定。
 */
export function localSalaryVerdict(
  job: SalaryDetectJob,
  config: ConfigRecord,
): { decided: boolean; ok: boolean; reason: string } {
  const parsed = parseSalaryRange(job.salary_range);
  if (!parsed) {
    return { decided: false, ok: false, reason: '' };
  }
  // 构造"薪资专用"配置：屏蔽其它维度，避免非薪资原因污染"薪资检测"结论
  // ⚠️ 2026-08-23 修复：原实现漏了 blocked_keywords —— 用户配置黑名单词时，
  // 标题含黑名单词的岗位会被误报为"黑名单命中"，薪资检测结论被非薪资维度污染。
  const salaryOnlyConfig = {
    ...config,
    cities: [],
    education: [],
    identity_type: undefined,
    job_keywords: [],
    blocked_keywords: [],
  } as unknown as ConfigRecord;
  const hr = matchesHardConstraints(
    {
      job_index: 0,
      job_key: '',
      url: '',
      job_title: job.job_title,
      company_name: '',
      salary_range: job.salary_range,
      city: '',
      boss_active: '',
      jd_text: '',
      jd_fingerprint: '',
    },
    salaryOnlyConfig,
  );
  return { decided: true, ok: hr.ok, reason: hr.reasons[0] ?? '薪资区间符合期望' };
}

/** 合并本地硬规则判定与 LLM 视觉判定，并基于「LLM 读出的薪资原文或 job.salary_range 原文」
 *  + 用户配置计算系统确定性裁决，产出最终每岗结果。
 *  三者并陈（local / llm / systemVerdict）供面板按统一模板渲染——本地可读岗也会算 systemVerdict
 *  （用本地解析的结果），保证所有岗位都能用同一模板输出。 */
export function buildSalaryDetectionResults(
  jobs: SalaryDetectJob[],
  config: ConfigRecord,
  llmResults: LlmSalaryResult[] | null,
  debugMap?: Record<number, SalaryDetectDebugInfo>,
  cropByIndex?: Record<number, string>,
): SalaryDetectItem[] {
  return jobs.map((j, i) => {
    const llm = llmResults ? llmResults.find((r) => r.job_index === i) ?? null : null;
    return {
      job_index: i,
      job_title: j.job_title,
      salary_text: j.salary_range,
      local: localSalaryVerdict(j, config),
      llm,
      // 实际发给 LLM 的薪资裁剪图（若有），供面板渲染缩略图，肉眼确认 LLM 收到的内容
      salary_image: cropByIndex?.[i],
      debug: debugMap?.[i],
      // 系统确定性裁决：所有岗都算（可读岗用本地解析，乱码岗用 LLM 读出的 salary_text），
      // 面板渲染时统一读 sv.userRangeText / sv.systemOk / sv.systemReason。
      // 无法解析 / 单位未启用时为 undefined（极少数情况）。
      systemVerdict: buildSystemVerdict(j.salary_range, llm, config),
    };
  });
}

/** 系统确定性裁决：用于面板渲染"系统判断 符合/不符合 用户要求"字段。
 *  优先用 LLM 读出的薪资原文（乱码岗），回退到 job.salary_range（本地可读岗）。
 *  与 decision-nodes.ts 的 adjudicateSalary 行为对齐（同样的 if-else 顺序、同样的提示文案）。
 *  返回 undefined 表示无可裁决（薪资文本空 / 解析失败 / 用户未配置对应单位）。 */
function buildSystemVerdict(
  jobSalaryText: string,
  llm: LlmSalaryResult | null,
  config: ConfigRecord,
): NonNullable<SalaryDetectItem['systemVerdict']> | undefined {
  const text = ((llm?.salary_text ?? '').trim() || jobSalaryText.trim());
  if (!text) return undefined;
  const parsed = parseSalaryRange(text);
  if (!parsed) return undefined;
  const cfg = config.salary_ranges?.[parsed.unit];
  if (!cfg) return undefined;
  const unitLabel = parsed.unit === 'monthly' ? '元/月' : parsed.unit === 'daily' ? '元/天' : '元/时';
  const userRangeText = `${cfg.min}-${cfg.max}${unitLabel}`;
  if (cfg.max > 0 && parsed.max > cfg.max) {
    return {
      parsedText: text,
      unitLabel,
      userRangeText,
      systemOk: false,
      systemReason: `上限 ${parsed.max}${unitLabel} 高于用户期望上限 ${cfg.max}${unitLabel}`,
    };
  }
  if (cfg.min > 0 && parsed.min < cfg.min) {
    return {
      parsedText: text,
      unitLabel,
      userRangeText,
      systemOk: false,
      systemReason: `下限 ${parsed.min}${unitLabel} 低于用户期望下限 ${cfg.min}${unitLabel}`,
    };
  }
  return {
    parsedText: text,
    unitLabel,
    userRangeText,
    systemOk: true,
    systemReason: `完全落在 ${cfg.min}-${cfg.max}${unitLabel} 范围内`,
  };
}
