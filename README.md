# BOSS 直聘自动投递助手

> 作者 / Author：[@liuzongtai123-hue](https://github.com/liuzongtai123-hue) · [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

LLM Agent + 固化 Workflow 的 BOSS 直聘自动投递 Chrome 扩展（Manifest V3），核心数据全程本地运行。

> 免责声明：本项目仅供学习研究使用，请遵守目标平台的服务条款与相关法律法规，使用产生的一切后果由使用者自行承担。

## 功能特性

- 自动化投递：基于固化 Workflow 完成 BOSS 直聘岗位筛选与简历投递流程
- LLM 视觉筛岗：通过视觉模型读取 DOM 无法获取的薪资信息（PUA 字体编码），并做语义判断
- 代码确定性裁决：薪资区间比较等确定性计算由本地代码完成，LLM 仅负责感知与文案，避免模型误判
- 简历解析：支持 PDF / Word 简历解析
- 任务控制台：侧边栏实时查看任务进度与状态
- 多 LLM 协议：兼容 OpenAI / DeepSeek / 通义 / Moonshot / Anthropic / Gemini / 自定义网关
- 安全存储：LLM API Key 使用 AES-GCM 加密后写入 IndexedDB，明文只存在于内存

## 技术栈

React 18 · TypeScript · Vite 5 · @crxjs/vite-plugin · Tailwind CSS · Zustand · Dexie · webextension-polyfill · Vitest

## 快速开始

```bash
npm install
npm run build      # 产物输出到 dist/
npm run test       # 运行单元测试
npm run typecheck  # TypeScript 类型检查
```

### 加载扩展（开发者模式）

1. 打开 `chrome://extensions`
2. 开启右上角「开发者模式」
3. 点击「加载已解压的扩展程序」，选择本项目的 `dist/` 目录

### 配置 LLM

在扩展的「选项」页填写 LLM 的 Base URL 与 API Key，保存后自动加密落盘。运行时会按需动态申请对应域名的权限。

## 项目结构

```
├── src/
│   ├── background/   # Service Worker：Agent 调度、工作流执行
│   ├── content/      # 内容脚本：BOSS 页面采集与注入
│   ├── llm/          # LLM 多协议适配、视觉判定、Prompt
│   ├── popup/        # 扩展弹窗
│   ├── options/      # 配置页
│   └── sidepanel/    # 任务控制台
├── docs/             # PRD、技术栈、Bugfix 与评审记录
├── dist/             # 构建产物（不纳入版本控制）
└── manifest.config.ts
```

## 文档

- [PRD.md](docs/PRD.md) — 产品需求文档
- [TECH_STACK.md](docs/TECH_STACK.md) — 技术方案
- [AI_PROMPT_v2.md](docs/AI_PROMPT_v2.md) — LLM 提示词契约

## 参与贡献

欢迎提 Issue 和 Pull Request！环境搭建、本地调试扩展、提交规范请看 [CONTRIBUTING.md](CONTRIBUTING.md)。
安全相关的问题请走 [SECURITY.md](SECURITY.md) 的私有披露渠道，不要在公开 Issue 里讨论。

## License

[MIT](LICENSE)
