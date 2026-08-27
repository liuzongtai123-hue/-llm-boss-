# 运行报告固定格式模板（提案 · 待确认）

> 目的：把「导出报告 / 运行报告」的内容结构固定下来，每次导出格式一致、字段齐全、便于横向对比与归档。
> 当前 `src/background/reporter.ts` 的 `buildFinalReport` 已有雏形，本提案在其基础上统一排版、补齐字段、规范命名。
> **这是模板提案，未改任何代码。** 你看完觉得 OK 我再改 `reporter.ts` + `workflow.ts` 的 `emitFinalReport`。

---

## 一、Markdown 固定模板（导出所见即所得）

```markdown
# BOSS 直聘自动投递 · 运行报告

> 生成时间：{{generated_at}}　插件版本：{{version}}　运行模式：{{mode}}

## 一、运行概览
| 指标       | 数值                |
| ---------- | ------------------- |
| 任务状态   | {{status_label}}    |
| 开始时间   | {{started_at}}      |
| 结束时间   | {{ended_at}}        |
| 已用时     | {{elapsed}}         |
| 目标投递数 | {{target}}          |
| 已处理     | {{processed}}       |
| 已发送     | {{sent}}            |
| 已跳过     | {{skipped}}         |
| 发送失败   | {{failed}}          |
| 今日配额   | {{daily_sent}}/{{daily_limit}} |

## 二、已沟通明细（{{sent_count}} 条）
| # | 时间 | 岗位 | 公司 | 薪资 | 开场白命中关键词 |
| - | ---- | ---- | ---- | ---- | ---------------- |
| 1 | {{at}} | {{job_title}} | {{company}} | {{salary}} | {{matched_kw}} |

## 三、跳过原因分布
| 原因 | 次数 |
| ---- | ---- |
| {{reason}} | {{count}} |

## 四、LLM 决策统计
| 节点 | 调用次数 | 平均耗时 | 说明 |
| ---- | -------- | -------- | ---- |
| D1 | {{calls}} | {{avg}}s | 批量筛选岗 |
| D2 | {{calls}} | {{avg}}s | 生成开场白 |

> 单岗 LLM 平均 ≈ {{per_job}} 次（目标 ≤2）；D1 批量摊薄：{{d1_calls}} 次 / {{processed}} 岗。

## 五、性能统计
- 单岗平均耗时：{{avg}}s · 中位 {{p50}}s · P90 {{p90}}s · 最慢 {{max}}s（目标平均 ≤30s）
- 有效投递率：{{sent_rate}}%（已发送 / 已处理）
- 样本：{{job_count}} 岗

## 六、备注 / 异常说明
{{notes}}
```

---

## 二、JSON 固定结构（导出 / 程序消费）

```json
{
  "schema": "boss-delivery-report/v1",
  "generated_at": "2026-08-26 01:00:00",
  "version": "2.0.0",
  "mode": "daily | test",
  "summary": {
    "status": "done",
    "started_at": 0,
    "ended_at": 0,
    "elapsed_ms": 0,
    "target": 30,
    "processed": 0,
    "sent": 0,
    "skipped": 0,
    "failed": 0,
    "daily_sent": 0,
    "daily_limit": 0,
    "sent_rate": 0.0
  },
  "sent_details": [
    { "index": 1, "at": 0, "job_title": "", "company": "", "salary": "", "matched_keywords": [] }
  ],
  "skip_reasons": { "薪资低于期望": 12, "城市不符": 5 },
  "decision_stats": [
    { "node": "D1", "calls": 0, "total_ms": 0, "avg_ms": 0, "note": "批量筛选岗" }
  ],
  "perf": {
    "job_count": 0, "avg_ms": 0, "median_ms": 0, "p90_ms": 0, "max_ms": 0
  },
  "notes": ""
}
```

---

## 三、相对当前实现的改进点

| 项 | 当前 | 提案 |
| -- | ---- | ---- |
| 标题 | `# BOSS 直聘自动投递 · 最终报告` | 统一为「运行报告」，去掉"最终"歧义词 |
| 版本/生成时间 | 无 | 顶部补 `version` + `generated_at`，便于归档对比 |
| 今日配额 | 仅进度报告里提过一次 | 概览表固定展示 `daily_sent/limit` |
| 投递率 | 无 | 新增 `sent_rate`（已发送/已处理）直观看转化 |
| 开场白命中关键词 | 无 | 明细表补 `matched_keywords`，复盘"为什么投这家" |
| 章节编号 | 无序 | 一二三…统一编号，导出 PDF / 截图更工整 |
| JSON schema | 无版本标识 | 加 `schema: boss-delivery-report/v1` 便于程序识别 |

---

## 四、需要你拍板的点

1. **实时报告流（侧边栏滚动的零散消息）是否也要统一格式？**
   现在是自由文本（"⚠️ LLM…"、"📊 最终报告已生成…"）。若需要，我建议实时流也定成 `[类型] 内容` 单行格式，例如 `[WARN] LLM 不稳定 已3次`。
2. **字段取舍**：`matched_keywords`、`sent_rate`、`daily_limit` 是否都要？还是先保留最小集？
3. **版本号**从哪取？建议读 `manifest.json` 的 `version` 字段，自动同步。
4. 模板采用后，旧的 `buildFinalReport` 整体替换为新模板，还是保留旧版导出做兼容？

> 回复「采纳」+ 上面 1~4 的选择，我直接落地到代码；或你直接在模板上改，我按改后的来。
