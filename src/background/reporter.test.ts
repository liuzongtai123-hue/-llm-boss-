// reporter.test.ts —— 阶段 10 报告生成器单测
import { describe, it, expect } from 'vitest';
import {
  buildProgressReport,
  buildQuotaWarning,
  buildFinalReport,
  formatDuration,
  type DecisionStat,
  type SentDetail,
} from './reporter';

describe('formatDuration', () => {
  it('格式化为 M分N秒', () => {
    expect(formatDuration(0)).toBe('0分00秒');
    expect(formatDuration(1000)).toBe('0分01秒');
    expect(formatDuration(65000)).toBe('1分05秒');
    expect(formatDuration(1832000)).toBe('30分32秒');
    expect(formatDuration(-500)).toBe('0分00秒');
  });
});

describe('buildProgressReport', () => {
  it('格式与验收完全一致（含中文竖线分隔）', () => {
    const r = buildProgressReport({ processed: 10, sent: 3, skipped: 6, target: 30, elapsedMs: 65000 });
    expect(r).toBe('[进度] 已处理 10/30 | 发送 3 | 跳过 6 | 用时 1分05秒');
  });
  it('目标为 0 时显示「不限」', () => {
    const r = buildProgressReport({ processed: 3, sent: 1, skipped: 1, target: 0, elapsedMs: 12000 });
    expect(r).toBe('[进度] 已处理 3/不限 | 发送 1 | 跳过 1 | 用时 0分12秒');
  });
});

describe('buildQuotaWarning', () => {
  it('输出配额预警文案', () => {
    expect(buildQuotaWarning(140, 150)).toBe('⚠️ 今日累计 140 条，剩余 10 条配额');
    expect(buildQuotaWarning(150, 150)).toBe('⚠️ 今日累计 150 条，剩余 0 条配额');
  });
});

describe('buildFinalReport', () => {
  const sentDetails: SentDetail[] = [
    { jobTitle: '机器人产品实习生', company: '甲公司', salary: '200-300/天', at: 1700000000000 },
    { jobTitle: 'AI 运营', company: '乙公司', salary: '8-12K', at: 1700000060000 },
  ];
  const decisionStats: DecisionStat[] = [
    { node: 'D2', calls: 2, totalMs: 4200 },
    { node: 'D1', calls: 1, totalMs: 1800 }, // 1 次 D1 处理 2 岗 → 次数明显少于岗位数
  ];
  const input = {
    status: 'done' as const,
    startedAt: 1700000000000,
    endedAt: 1700000100000,
    processed: 10,
    sent: 2,
    skipped: 7,
    failed: 1,
    target: 30,
    sentDetails,
    skipReasons: { '薪资低于期望': 5, '硬校验拦截：城市不符': 2 },
    decisionStats,
  };

  it('明细表条数 = 实际发送数', () => {
    const { markdown, json } = buildFinalReport(input);
    // 明细表含每个已沟通岗位的一行（按岗位标题定位，避免与决策统计表混淆）
    expect(markdown).toContain('| 1 | 机器人产品实习生 | 甲公司 | 200-300/天 |');
    expect(markdown).toContain('| 2 | AI 运营 | 乙公司 | 8-12K |');
    const parsed = JSON.parse(json);
    expect(parsed.sentDetails.length).toBe(2);
    expect(parsed.progress.sent).toBe(2);
  });

  it('D1 调用次数明显少于岗位数（证明批量生效）', () => {
    const { markdown } = buildFinalReport(input);
    expect(markdown).toContain('| D1 | 1 |');
    expect(markdown).toContain('已处理 10');
  });

  it('包含状态/起止时间/总用时/跳过分布/决策统计', () => {
    const { markdown } = buildFinalReport(input);
    expect(markdown).toContain('# BOSS 直聘自动投递 · 最终报告');
    expect(markdown).toContain('**状态**：已完成');
    expect(markdown).toContain('**总用时**：1分40秒');
    expect(markdown).toContain('## 已沟通明细（2 条）');
    expect(markdown).toContain('## 跳过原因分布');
    expect(markdown).toContain('薪资低于期望：5');
    expect(markdown).toContain('## LLM 决策统计');
    expect(markdown).toContain('| D1 | 1 | 1.80s |');
    expect(markdown).toContain('| D2 | 2 | 2.10s |');
  });

  it('JSON 含决策统计平均耗时', () => {
    const { json } = buildFinalReport(input);
    const parsed = JSON.parse(json);
    const d1 = parsed.decisionStats.find((d: DecisionStat) => d.node === 'D1');
    expect(d1.calls).toBe(1);
    expect(d1.avgMs).toBe(1800);
  });

  it('无明细/无跳过/无决策时也不报错', () => {
    const { markdown } = buildFinalReport({
      status: 'terminated',
      startedAt: 0,
      endedAt: undefined,
      processed: 0,
      sent: 0,
      skipped: 0,
      failed: 0,
      target: 0,
      sentDetails: [],
      skipReasons: {},
      decisionStats: [],
    });
    expect(markdown).toContain('（无已沟通岗位）');
    expect(markdown).toContain('（无跳过岗位）');
    expect(markdown).toContain('（无 LLM 决策记录）');
  });

  it('阶段12·性能统计：单岗耗时分布写入 Markdown 与 JSON', () => {
    const { markdown, json } = buildFinalReport({
      status: 'done',
      startedAt: 0,
      endedAt: 30000,
      processed: 30,
      sent: 8,
      skipped: 22,
      failed: 0,
      target: 30,
      sentDetails: [],
      skipReasons: {},
      decisionStats: [],
      jobTimingsMs: [20000, 25000, 30000, 18000, 22000, 28000, 24000, 21000], // 8 岗已投
    });
    // 平均 = (20000+25000+30000+18000+22000+28000+24000+21000)/8 = 188000/8 = 23500 → 23.5s
    expect(markdown).toContain('性能统计（阶段 12）');
    expect(markdown).toContain('平均 23.5s');
    expect(markdown).toContain('目标平均 ≤30s');
    expect(markdown).toContain('样本：8 岗');
    const parsed = JSON.parse(json);
    expect(parsed.perf).not.toBeNull();
    expect(parsed.perf.avgMs).toBe(23500);
    expect(parsed.perf.maxMs).toBe(30000);
  });

  it('阶段12·D1 批量摊薄验证：D1 次数远小于岗位数 → 单岗 LLM 平均 ≤2', () => {
    const { markdown } = buildFinalReport({
      status: 'done',
      startedAt: 0,
      endedAt: 300000,
      processed: 30,
      sent: 8,
      skipped: 22,
      failed: 0,
      target: 30,
      sentDetails: [],
      skipReasons: {},
      decisionStats: [
        { node: 'D1', calls: 6, totalMs: 60000 }, // 30 岗 → 6 次批量调用（批 5）
        { node: 'D2', calls: 8, totalMs: 160000 },
      ],
      jobTimingsMs: [],
    });
    expect(markdown).toContain('D1 批量摊薄');
    expect(markdown).toContain('6 次调用 / 30 岗');
    // (6+8)/30 = 0.47 ≤ 2
    expect(markdown).toContain('单岗 LLM 平均 ≈ 0.47 次');
  });
});
