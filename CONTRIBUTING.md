# 贡献指南（CONTRIBUTING）

感谢你愿意参与本项目！无论是提 Bug、给建议，还是直接改代码，都欢迎。

## 怎么开始

1. Fork 本仓库到你的账号
2. 克隆你的 Fork：`git clone https://github.com/<你的用户名>/boss-zhipin-extension.git`
3. 安装依赖：`npm install`
4. 启动开发模式：`npm run dev`（Vite 会监听改动并热更新 `dist/`）

## 本地调试扩展

1. 打开 Chrome，进入 `chrome://extensions`
2. 右上角开启「开发者模式」
3. 点「加载已解压的扩展程序」，选择本项目的 `dist/` 目录
4. 改完代码后，回扩展页点「重新加载」即可生效

## 提交改动

1. 从 `main` 开出特性分支：`git checkout -b feat/你的功能` 或 `fix/问题描述`
2. 保证本地检查全绿：
   - `npm run typecheck` 类型检查
   - `npm run test` 单元测试
   - `npm run build` 构建通过
3. 提交信息建议用约定式提交（Conventional Commits）：
   - `feat:` 新功能
   - `fix:` 修 Bug
   - `docs:` 文档
   - `refactor:` 重构
   - `test:` 测试
   - `chore:` 杂项
4. 推到你的 Fork，开 Pull Request 到本仓库的 `main`

## 提 Bug / 建议

- Bug 请走 **Bug report** 模板，尽量附复现步骤和截图
- 新功能想法请走 **Feature request** 模板
- **安全相关的问题请勿公开提 Issue**，见 [SECURITY.md](SECURITY.md)

## 一点约定

- 代码用 TypeScript，保持类型完整，别留 `any` 裸奔
- 涉及到「薪资判定」「LLM 视觉读数」这类核心逻辑，优先用代码做确定性裁决，LLM 只负责感知
- PR 请说清楚「改了什么、为什么、怎么验证的」
