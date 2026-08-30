// ============================================================================
// reporter.ts —— 任务报告生成器（阶段 10）
//
// 纯函数，不依赖浏览器 API，便于单测。负责三类报告：
//  1) 进度报告：每 10 岗一行  [进度] 已处理 X/30 | 发送 Y | 跳过 Z | 用时 M分N秒
//  2) 配额预警：达到阈值追加  ⚠️ 今日累计 X 条，剩余 N 条配额
//  3) 最终报告：状态/起止时间/总用时/计数/已沟通明细表/跳过原因分布/LLM 决策统计
//     —— 同时返回 Markdown 与 JSON 两种格式供导出。
//
// 验收要点：
//  - 进度报告格式必须完全一致（含中文竖线分隔）。
//  - 最终报告明细表条数 = 实际发送数（sentDetails.length === sent）。
//  - LLM 决策统计能看到 D1/D2 调用次数，且 D1 次数明显少于岗位数（证明批量生效）。
// ============================================================================

/** 把毫秒格式化为「M分N秒」 */
export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}分${String(s).padStart(2, '0')}秒`;
}

/** 把时间戳格式化为可读本地时间（YYYY-MM-DD HH:mm:ss） */
export function formatDateTime(ts: number): string {
  if (!ts || ts <= 0) return '-';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 进度报告输入 */
export interface ProgressSnapshot {
  processed: number;
  sent: number;
  skipped: number;
  target: number;
  elapsedMs: number;
}

/** 进度报告：[进度] 已处理 X/30 | 发送 Y | 跳过 Z | 用时 M分N秒 */
export function buildProgressReport(s: ProgressSnapshot): string {
  const target = s.target > 0 ? String(s.target) : '不限';
  return `[进度] 已处理 ${s.processed}/${target} | 发送 ${s.sent} | 跳过 ${s.skipped} | 用时 ${formatDuration(s.elapsedMs)}`;
}

/** 配额预警：⚠️ 今日累计 X 条，剩余 N 条配额 */
export function buildQuotaWarning(dailySent: number, dailyLimit: number): string {
  const remaining = Math.max(0, dailyLimit - dailySent);
  return `⚠️ 今日累计 ${dailySent} 条，剩余 ${remaining} 条配额`;
}

/** 单条已沟通明细（最终报告「已沟通明细表」用） */
export interface SentDetail {
  jobTitle: string;
  company: string;
  salary: string;
  at: number;
}

/** 单节点 LLM 决策统计 */
export interface DecisionStat {
  node: string;
  calls: number;
  totalMs: number;
}

/** 最终报告输入（由 workflow 在任务终态时汇总） */
export interface FinalReportInput {
  status: 'idle' | 'running' | 'paused' | 'terminated' | 'done';
  startedAt: number;
  endedAt: number | undefined;
  processed: number;
  sent: number;
  skipped: number;
  failed: number;
  target: number;
  /** 已沟通明细（条数应等于 sent） */
  sentDetails: SentDetail[];
  /** 跳过原因分布：原因文本 → 次数 */
  skipReasons: Record<string, number>;
  /** LLM 决策统计：各节点调用次数与总耗时 */
  decisionStats: DecisionStat[];
  /** 阶段 12：单岗耗时（毫秒）记录，用于验收「连续 30 岗单岗平均 ≤30 秒」 */
  jobTimingsMs?: number[];
  /**
   * 2026-08-30：LLM 熔断统计。
   * 模型抽风时若每岗都跑满 2s→5s→10s 退避，任务会被拖成龟速；跳闸后这些等待被省掉。
   * 这里记录跳闸次数与被快速跳过的岗位数，让"省了多少时间"在报告里可量化。
   */
  llmCircuit?: {
    /** 跳闸次数（连续失败达到阈值的次数） */
    trips: number;
    /** 因跳闸被快速失败（没打网络）的 LLM 调用次数 */
    shortCircuited: number;
    /** 按"每岗原本要等满一整套退避（约 17s）"估算节省下来的毫秒数 */
    savedMsEstimate: number;
  };
}

export interface FinalReport {
  markdown: string;
  json: string;
}

const STATUS_LABEL: Record<string, string> = {
  idle: '空闲',
  running: '运行中',
  paused: '已暂停',
  done: '已完成',
  terminated: '已终止',
};

/** 生成最终报告（Markdown + JSON 双格式） */
export function buildFinalReport(input: FinalReportInput): FinalReport {
  const md: string[] = [];
  const elapsedMs = (input.endedAt ?? Date.now()) - input.startedAt;

  md.push('# BOSS 直聘自动投递 · 最终报告');
  md.push('');
  md.push(`- **状态**：${STATUS_LABEL[input.status] ?? input.status}`);
  md.push(`- **起止时间**：${formatDateTime(input.startedAt)} → ${formatDateTime(input.endedAt ?? Date.now())}`);
  md.push(`- **总用时**：${formatDuration(elapsedMs)}`);
  const target = input.target > 0 ? String(input.target) : '不限';
  md.push(`- **进度**：已处理 ${input.processed} | 发送 ${input.sent} | 跳过 ${input.skipped} | 失败 ${input.failed} | 目标 ${target}`);
  md.push('');

  // ---- 已沟通明细表（条数应等于 sent）----
  md.push(`## 已沟通明细（${input.sentDetails.length} 条）`);
  md.push('');
  if (input.sentDetails.length === 0) {
    md.push('_（无已沟通岗位）_');
  } else {
    md.push('| # | 岗位 | 公司 | 薪资 | 时间 |');
    md.push('| --- | --- | --- | --- | --- |');
    input.sentDetails.forEach((d, i) => {
      md.push(
        `| ${i + 1} | ${d.jobTitle} | ${d.company} | ${d.salary || '-'} | ${formatDateTime(d.at)} |`,
      );
    });
  }
  md.push('');

  // ---- 跳过原因分布 ----
  md.push('## 跳过原因分布');
  md.push('');
  const reasonEntries = Object.entries(input.skipReasons).sort((a, b) => b[1] - a[1]);
  if (reasonEntries.length === 0) {
    md.push('_（无跳过岗位）_');
  } else {
    for (const [reason, count] of reasonEntries) {
      md.push(`- ${reason}：${count}`);
    }
  }
  md.push('');

  // ---- LLM 决策统计 ----
  md.push('## LLM 决策统计');
  md.push('');
  if (input.decisionStats.length === 0) {
    md.push('_（无 LLM 决策记录）_');
  } else {
    md.push('| 节点 | 调用次数 | 平均耗时 |');
    md.push('| --- | --- | --- |');
    for (const st of input.decisionStats) {
      const avg = st.calls > 0 ? (st.totalMs / st.calls / 1000).toFixed(2) : '0.00';
      md.push(`| ${st.node} | ${st.calls} | ${avg}s |`);
    }
    // D1 摊薄验证：D1 调用次数应 ≈ 岗位数 / 批大小（阶段 12 验收：单岗 LLM 平均 ≤2 次）
    const d1 = input.decisionStats.find((st) => st.node === 'D1');
    const d2 = input.decisionStats.find((st) => st.node === 'D2');
    if (d1 && d1.calls > 0) {
      md.push('');
      md.push(
        `D1 批量摊薄：${d1.calls} 次调用 / ${input.processed} 岗 ≈ 每岗 ${(d1.calls / Math.max(1, input.processed)).toFixed(2)} 次` +
          `；D2 每岗 1 次 → 单岗 LLM 平均 ≈ ${((d1.calls + (d2?.calls ?? 0)) / Math.max(1, input.processed)).toFixed(2)} 次（目标 ≤2）`,
      );
    }
  }
  md.push('');

  // ---- 阶段 12：性能统计（单岗耗时分布）----
  const timings = input.jobTimingsMs ?? [];
  if (timings.length > 0) {
    const avg = timings.reduce((a, b) => a + b, 0) / timings.length;
    const sorted = [...timings].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length / 2)];
    const p90 = sorted[Math.floor(sorted.length * 0.9)] ?? sorted[sorted.length - 1];
    md.push('## 性能统计（阶段 12）');
    md.push('');
    md.push(`- 单岗耗时：平均 ${(avg / 1000).toFixed(1)}s · 中位 ${(p50 / 1000).toFixed(1)}s · P90 ${(p90 / 1000).toFixed(1)}s · 最慢 ${(sorted[sorted.length - 1] / 1000).toFixed(1)}s（目标平均 ≤30s）`);
    md.push(`- 样本：${timings.length} 岗`);
    // 2026-08-30：LLM 熔断统计（仅在确实跳闸时出现，正常任务不打扰用户）
    const cb = input.llmCircuit;
    if (cb && (cb.trips > 0 || cb.shortCircuited > 0)) {
      md.push(
        `- LLM 熔断：跳闸 ${cb.trips} 次 · 快速跳过 ${cb.shortCircuited} 次调用 · 相比每岗跑满退避约省下 ${(cb.savedMsEstimate / 1000).toFixed(0)} 秒`,
      );
    }
    md.push('');
  }

  const markdown = md.join('\n');

  const json = JSON.stringify(
    {
      status: input.status,
      startedAt: input.startedAt,
      endedAt: input.endedAt ?? null,
      elapsedMs,
      progress: {
        processed: input.processed,
        sent: input.sent,
        skipped: input.skipped,
        failed: input.failed,
        target: input.target,
      },
      sentDetails: input.sentDetails,
      skipReasons: input.skipReasons,
      decisionStats: input.decisionStats.map((st) => ({
        node: st.node,
        calls: st.calls,
        totalMs: st.totalMs,
        avgMs: st.calls > 0 ? Math.round(st.totalMs / st.calls) : 0,
      })),
      perf: (() => {
        const t = input.jobTimingsMs ?? [];
        if (t.length === 0) return null;
        const avg = t.reduce((a, b) => a + b, 0) / t.length;
        const sorted = [...t].sort((a, b) => a - b);
        return {
          jobCount: t.length,
          avgMs: Math.round(avg),
          medianMs: sorted[Math.floor(sorted.length / 2)],
          p90Ms: sorted[Math.floor(sorted.length * 0.9)] ?? sorted[sorted.length - 1],
          maxMs: sorted[sorted.length - 1],
        };
      })(),
      llmCircuit: input.llmCircuit ?? null,
    },
    null,
    2,
  );

  return { markdown, json };
}
