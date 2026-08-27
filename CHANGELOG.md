# 更新日志（CHANGELOG）

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/) 风格，版本号参考 [语义化版本](https://semver.org/lang/zh-CN/)。

## [2.0.0] - 2026-08-26

> 初始公开版本（refactored 重构版）。

### 新增
- 基于固化 Workflow 的 BOSS 直聘自动投递流程
- LLM 视觉筛岗：读取 PUA 字体编码的薪资信息并做语义判断
- 代码确定性裁决：薪资区间比较等由本地代码完成，LLM 只负责感知与文案
- 简历解析：支持 PDF / Word
- 任务控制台（侧边栏）实时查看进度
- 多 LLM 协议：OpenAI / DeepSeek / 通义 / Moonshot / Anthropic / Gemini / 自定义网关
- API Key 本地 AES-GCM 加密存储

### 说明
- 本项目仅供学习研究使用，请遵守目标平台服务条款与相关法律法规
