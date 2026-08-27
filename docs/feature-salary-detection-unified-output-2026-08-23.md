# 薪资筛选检测 · 统一输出格式（2026-08-23）

## 需求
薪资筛选检测面板所有岗位（本地可读 / 乱码+LLM / 乱码无LLM）统一按以下 5 段输出：
> 由 LLM 模型识别薪资为 xxx-xxx，LLM 判断 符合/不符合 用户要求的 xxx-xxx，
> 系统判断 符合/不符合 用户要求的 xxx-xxx（系统原因），
> 系统判断优先级高于 LLM 判断，推荐/不推荐投递

## 数据流改动
1. `shared/messaging.ts`：`LlmSalaryResult`（即 `SalaryDetectItem.llm`）新增 `salary_text?: string`；`SalaryDetectItem` 新增 `systemVerdict?` 字段（含 `parsedText / unitLabel / userRangeText / systemOk / systemReason`）。
2. `background/salary-detect.ts`：扩展 `LlmSalaryResult`；`buildSalaryDetectionResults` 改为对**所有岗位**计算 `systemVerdict`（可读岗用 `job.salary_range` 走 `parseSalaryRange`，乱码岗用 `llm.salary_text`），逻辑与 `decision-nodes.ts` 的 `adjudicateSalary` 对齐（同 if-else 顺序、同提示文案）。
3. `background/index.ts:727` 收集 LLM 结果时把 D1 读出的 `r.salary_text` 拷到 `LlmSalaryResult.salary_text`（之前转换时被丢了）。
4. `content/debug-panel.ts`：新增 `formatSalaryVerdictLine(r)` 统一渲染函数，`renderSalaryDetectReport` 改为每岗一行式输出。汇总行增加「推荐投递 / 不推荐」统计。

## 关键设计
- **系统优先**：推荐结论总是以系统裁决为准；无系统裁决时可读岗用 local、否则 LLM 兜底、再否则保守不推荐。
- **可读岗也有 systemVerdict**：用本地解析的薪资算（与 `matchesHardConstraints` 行为一致），保证所有岗用同一模板。
- **覆盖率**：三种情况全覆盖——本地可读（LLM 部分填"未走视觉通道"说明）、乱码+LLM（LLM 读出的薪资填入）、乱码无LLM（两段填 —，推荐"保守不投"）。

## 验证
- 新增 8 个 `systemVerdict` 测试（符合/超上限/低于下限/单位未启用/解析失败/可读岗兜底/可读岗越界）。
- `tsc --noEmit` 通过；全量 **534/534** 测试通过。
