# Bugfix：glm-4.6v-flash「LLM 在 3 次重试后仍不可用」

日期：2026-08-23
模型：用户坚持使用 `glm-4.6v-flash`（智谱免费档视觉推理模型）

## 问题现象
插件运行时报 `LLM 在 3 次重试后仍不可用`（`src/llm/adapter.ts` 抛 `LLMUnavailableError`）。
该提示的语义：**连续 3 次都是"可恢复错误"（超时/网络/5xx/429）**，而非配置错误
（400/401/403/404 会被 `isUnrecoverable` 立刻抛、不重试）。

## 根因（两个叠加）
1. **思考链没关 → 生成慢 → 超时**
   `glm-4.6v-flash` 是推理模型，默认开启深度思考；插件没给智谱路径关思考链
   （之前只在豆包 custom 协议注入了 `thinking disabled`）。D1 一张图塞 5 岗 + 严格 JSON，
   思考模式下生成极慢，超过插件请求超时（默认 30s）→ 超时算可恢复 → 重试还是超时 → 报错。
   > 纠正：此前误传"1024 token 截断"是 `glm-4v-flash`（另一模型）的坑；`glm-4.6v-flash`
   > 接口上限是 **32768**（model-caps.ts:46），D1 只要 2000，**不会被截断**。

2. **免费档限流（429）**
   智谱免费档 QPS 极低，插件一轮发很多 LLM 调用（D1 批量 5 岗 + D2/D5/D7…），
   免费额度扛不住 → 频繁 429 → 退避重试还是 429 → 60s 预算耗尽 → 报错。

## 修复
### 修复 1：推理型模型自动注入 `thinking disabled`
- `model-caps.ts` 新增 `shouldDisableThinking(model)`：命中 GLM-4.6V 系列 / GLM-4.5V /
  GLM-4.1V-thinking / 豆包 Seed 返回 true。
- `providers/openai.ts` 与 `providers/custom.ts` 的 `buildBody`：推理型模型自动加
  顶层 `thinking: {type:'disabled'}`（字段经智谱官方文档 + bigmodel 文档 + MCP 示例三处确认）。
  若用户在 `customBodyTemplate` 显式设了 `thinking`，深合并后用户优先（不覆盖）。

### 修复 2：`callWithRetry` 对 429 限流优化退避
- 429 专用退避 `5s/10s/20s` + 预算 `120s`（原 `2s/5s/10s` + `60s`）。
- 所有重试加 **±30% 随机抖动**，避免多岗位并发重试在同一时刻撞车、互相加剧限流。
- 非 429 仍走原默认退避，行为与之前一致。

## 验证
- 新增/扩展测试：
  - `model-caps.test.ts`：`shouldDisableThinking` 命中 GLM-4.6V / 4.5V / 4.1V-thinking / 豆包，非推理模型返回 false。
  - `openai.test.ts`：glm-4.6v-flash 自动注入 thinking disabled，普通模型不注入。
  - `providers.test.ts`：custom 协议注入 thinking disabled；用户 customBodyTemplate 显式设 thinking 时不被覆盖。
- 全量 `vitest run`：**541/541 通过**；`tsc --noEmit` 无错误。
- `rm -rf dist && npm run build` 重新打包成功，`dist/` 为最新产物。

## 注意 / 局限
- 这两处修复**消除超时 + 缓解限流**，但免费档 QPS 硬上限仍在：高峰并发仍可能 429。
  若仍偶发，最稳仍是切 `doubao-seed-2-1-turbo-260628`（唯一真机验证跑通，需充值 Key）
  或 `qwen-vl-plus`（通义 90 天免费）。
- 改完 `src` 后务必 `rm -rf dist && npm run build` 再在 `chrome://extensions` 点"重新加载"，
  否则 Chrome 读的是旧 `dist`（历史踩坑：刷新插件没用是因为没重新打包）。
