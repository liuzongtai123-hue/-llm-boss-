# 薪资审查机制 Bug 修复报告（2026-08-23）

> 审查对象：`src/background/salary-detect.ts`、`src/background/hard-filter.ts`、`src/agent/decision-nodes.ts`（adjudicateSalary）
> 基线：修复前 82 个相关测试全绿 → 修复后 89 个相关测试 + 全量 526 个测试全绿，`tsc --noEmit` 通过。

## 机制全貌（4 层薪资审查）

| 层 | 位置 | 职责 |
|----|------|------|
| ① 前置硬校验 | `workflow.ts` N4→N5 之间 | 文本可读薪资走 `matchesHardConstraints` 确定性比较，不合规直接拦截，不进 D1 |
| ② D1 视觉通道 | `decision-nodes.ts screenJobs` | 乱码薪资岗位带截图，LLM 只读 `salary_text` 原文，`adjudicateSalary` 做确定性区间裁决 |
| ③ 发送前硬校验 | 双保险（保留） | 发送前再跑一次 `matchesHardConstraints` |
| ④ 薪资检测面板 | `salary-detect.ts localSalaryVerdict` | 本地规则 + LLM 视觉结果合并展示 |

## 修复的 3 个 Bug

### Bug 1【严重 · 误投风险】`adjudicateSalary` 撤销正则误伤非薪资拒绝
- 文件：`src/agent/decision-nodes.ts:751`
- 问题：撤销 LLM 薪资口算误判的正则 `/薪资|超|低于|范围|期望|上限|下限|预算/` 过宽。
  「期望」「超」「范围」等词命中任意一个即撤销，会把 LLM 因**经验不足（"要求 5 年经验，超出候选人范围"）、技能不符（"技能与期望岗位方向不符"）、城市不符（"工作地点不在期望范围内"）**等非薪资原因给出的 `match=false` 强制改回 `match=true` → **违规岗位被投递**。
- 修复：收窄为「薪资语义词」+「区间比较语义词」**同时命中**才撤销：
  ```ts
  const SALARY_LEXICON = /薪资|薪酬|工资|月薪|日薪|时薪|年薪|元\/天|元\/月|元\/时|元\/小时|\d+\s*[kKＫ]|万/;
  const RANGE_COMPARE = /超出|超过|高于|低于|上限|下限|区间|范围|预算|期望区间|期望薪资|期望范围/;
  ```

### Bug 2【中等 · 面板污染】`localSalaryVerdict` 未屏蔽 `blocked_keywords`
- 文件：`src/background/salary-detect.ts:42`
- 问题：构造"薪资专用配置"时清空了城市/学历/身份/关键词，**漏了 `blocked_keywords`**。用户配置黑名单（如"电销"）后，标题含黑名单词的岗位在薪资检测面板被误报为"黑名单命中"，薪资结论被非薪资维度污染，与文件头"仅薪资维度"的设计矛盾。
- 修复：`salaryOnlyConfig` 增加 `blocked_keywords: []`。

### Bug 3【中等 · 解析盲区】`parseSalaryRange` 不认「元/月」「元/年」阿拉伯数字格式
- 文件：`src/background/hard-filter.ts`
- 问题：只认 K 缩写月薪。BOSS 部分岗位展示 `25000-30000元/月`、`200000-300000元/年` 时解析失败 → 返回 null → 绕过 ①②③ 三层确定性拦截，薪资全靠 LLM 判断（不可靠）。
- 修复：新增两个分支——`元/月`（原值），`元/年`（÷12 转月薪）。

## 顺带确认的架构观察（非 bug，未改动）

1. **`assertD1` 是死代码**：定义于 `decision-nodes.ts:471` 但从未调用（`normalizeD1` 已做字段级校验，风险有限，建议后续清理或补调用）。
2. **日薪/时薪与月薪无换算**：用户只配月薪期望时，日薪岗位（如 300-400元/天）不参与本地拦截，由 D1 软判断——属"各单位独立配置"的设计决策，非 bug。
3. **「面议」岗位**：`parseSalaryRange` 返回 null 不裁决，依赖 D1 提示词的"倾向不投"软约束，符合"保守不误杀"原则。

## 验证

- 新增回归测试 7 个：撤销正则误伤 3 场景、薪资词/区间词缺一不撤销、薪资误判变体、黑名单不污染、元/月元/年解析 + 硬校验集成。
- 结果：`src/agent/decision-nodes.test.ts` 43 通过、`hard-filter.test.ts` 37 通过、`salary-detect.test.ts` 9 通过；全量 **526/526 通过**；`tsc --noEmit` 无错误。
