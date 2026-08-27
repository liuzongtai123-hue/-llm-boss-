# 薪资范围误判定位报告：150-200 元/天 被误判「不在 100-400 元/天内」

- 定位日期：2026-08-23
- 范围：只定位分析 + 修复建议，未修改任何代码
- 结论先行：**本地确定性比较逻辑没有 bug，数学上 150-200 ⊆ 100-400 判定为通过；误判发生在「乱码薪资 → LLM 视觉判定」链路——区间比较完全由 LLM 算术完成，无确定性兜底。**

---

## 一、期望薪资区间：存哪、如何解析

| 项 | 位置 | 说明 |
|---|---|---|
| 存储结构 | `src/shared/types.ts` L22-29 / L274 | `salary_ranges: Partial<Record<SalaryUnit, SalaryRange>>`，`SalaryRange = {min, max}`，0=不限；`SalaryUnit = 'monthly' | 'daily' | 'hourly'` |
| 配置 UI | `src/options/tabs/ExpectationTab.tsx` L62-75、L172-203 | 按计薪单位分别勾选启用 + 填 min/max 数字；无文本解析、无单位换算 |

- 用户「100-400 元/天」→ 直接存为 `salary_ranges.daily = { min: 100, max: 400 }`。
- **单位参与判断**：`src/background/hard-filter.ts` L224 用 `parsed.unit` 索引 `config.salary_ranges[unit]`，单位不匹配不会误判（各自独立）。

## 二、岗位薪资解析

- `src/background/hard-filter.ts` `parseSalaryRange`（L135-166）。
- 实测 `'150-200元/天'` → `{ min: 150, max: 200, unit: 'daily' }`，正确（单测 hard-filter.test.ts L211 亦覆盖）。
- 已知小缺陷（非本次根因）：L134 只归一化 `~`→`-`，未处理全角破折号 `—`、全角 `～`。实测 `'150—200元/天'` 会掉入单值正则读成 `{min:200, max:200}`，边界场景有误解析风险。

## 三、比较逻辑（代码级）——正确，无 bug

- `src/background/hard-filter.ts` `matchesHardConstraints` L220-236：

```ts
const salaryCfg = parsed ? config.salary_ranges?.[parsed.unit] : undefined;
if (parsed && salaryCfg) {
  if (salaryCfg.max > 0 && parsed.max > salaryCfg.max) {
    reasons.push(`薪资高于上限（岗位 ${rangeText}，用户期望上限 ...）`);
  } else if (salaryCfg.min > 0 && parsed.min < salaryCfg.min) {
    reasons.push(`薪资低于下限（岗位 ${rangeText}，用户期望下限 ...）`);
  }
}
```

- 对 `{min:150, max:200}` vs `{min:100, max:400}`：`200 > 400` 不成立、`150 < 100` 不成立 → 两条件均不触发 → **ok=true（通过）**。已用脚本复刻验证。
- 单测覆盖 300-400（通过）、100-150/360-400（边界通过）、80-150（低于下限拦截）、350-600（高于上限拦截），逻辑与测试均符合预期。
- 结论：**本地确定性比较不存在把 150-200 误判为不在范围的可能。**

## 四、真正根因：乱码薪资的区间比较完全依赖 LLM 算术

完整判定链路：

1. BOSS 用 @font-face PUA 编码薪资数字，DOM `textContent` 读到的是乱码（`src/content/jd-extractor.ts` L186-190 直接 `readText` 读取；项目历史已确认该现象）。
2. 乱码 → `parseSalaryRange` 返回 `null` → `matchesHardConstraints` 薪资维度不拦截（L224 `salaryCfg` 为 undefined）→ 岗位**放行进入 D1**。
3. D1（`src/agent/decision-nodes.ts` `screenJobs` L114-180）带薪资长图走视觉通道，`src/agent/prompts/d1-screen.ts` 的 `D1_SYSTEM` 引导 LLM「以截图数字为准，与用户区间比较，直接输出 match 布尔值」。
4. D1 输出契约（`src/shared/types.ts` L81-87）只有 `{job_index, match, reason, confidence}`——**没有让 LLM 输出「读出的薪资数字」**，区间比较全部由 LLM 在脑内完成，代码侧无任何二次校验。

问题本质：

- LLM 做「150-200 是否在 100-400 内」的算术/单位理解不可靠。项目内已有先例证据：`src/background/workflow.ts` L1073-1077 注释——「qwen-vl-plus 把 360-390 元/天 算成 390>400 超上限 → 误杀合规岗位」。
- 该先例的修复（前置确定性硬校验）**只覆盖「文本可读」岗位**：可读薪资在 D1 之前被 `matchesHardConstraints` 拦截/放行，根本不会进 D1；但**乱码岗位的薪资比较至今仍无确定性兜底**，完全押注 LLM 算术。因此同样性质的误判（150-200 被判不在 100-400 内）仍会发生。
- 次要因素：glm-4v-flash 的 `max_tokens` 硬上限 1024（`src/llm/model-caps.ts` L39），D1 请求 `maxTokens: 2000` 被裁到 1024；5 岗批量 JSON + 视觉读数输出易被截断 → `src/agent/decision-nodes.ts` `normalizeD1` L521-528 对缺失结果补 `match:false`（reason「LLM 返回结果缺失，保守跳过」），同样表现为「判不投」。

## 五、修复方案（按优先级）

1. **核心（推荐）：LLM 只做 OCR 读数，代码做区间比较（确定性裁决）。**
   - 扩展 D1 视觉通道输出契约：对乱码岗位，让 LLM 输出读出的薪资原文（如 `salary_text: "150-200元/天"`）而非直接输出 `match`。
   - 代码侧用 `parseSalaryRange(salary_text)` 解析 + 与 `salary_ranges` 做纯数字区间比较，由代码裁决 match；LLM 的 match 只作参考或直接由代码覆盖。
   - 效果：「150-200 ⊆ 100-400」由 `{150,200} vs {100,400}` 的确定性比较决定，必定正确，彻底移除 LLM 算术环节。
2. **双保险（不改契约的替代方案）**：保留 LLM 输出 match；D1 返回后，凡 LLM 结果里含薪资读数/可识别的薪资文本，用代码解析结果校验 match，冲突时以代码为准（与 workflow 发送前硬校验思路一致，覆盖乱码岗）。
3. **修 `parseSalaryRange` 归一化**：L134 的替换表补充全角 `—`、`～` → `-`，消除边界误解析。
4. **缓解 token 截断**：glm-4v-flash 下 D1 单批岗位数降到 ≤3，或引导用户换 glm-4.6v-flash（32768 token），降低「LLM 结果缺失→保守跳过」概率。

## 六、相关代码位置速查

| 关注点 | 文件:行 |
|---|---|
| 期望薪资存储结构 | `src/shared/types.ts` L22-29, L274 |
| 期望薪资 UI | `src/options/tabs/ExpectationTab.tsx` L62-75, L172-203 |
| 岗位薪资解析 | `src/background/hard-filter.ts` L135-166 |
| 薪资确定性比较 | `src/background/hard-filter.ts` L220-236 |
| 本地薪资判定封装 | `src/background/salary-detect.ts` L33-62 |
| D1 视觉判定调用 | `src/agent/decision-nodes.ts` L114-180 |
| D1 提示词（LLM 比较） | `src/agent/prompts/d1-screen.ts` L15-38 |
| D1 输出契约 | `src/shared/types.ts` L81-87 |
| LLM 结果缺失→保守跳过 | `src/agent/decision-nodes.ts` L488-530 |
| 历史 LLM 算术误判注释 | `src/background/workflow.ts` L1073-1077 |
| glm-4v-flash token 上限 | `src/llm/model-caps.ts` L39 |
