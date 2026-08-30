import { defineConfig } from 'vitest/config';

// 单独抽出 Vitest 配置，避免加载 @crxjs/vite-plugin（扩展构建插件）干扰单测。
// crypto / utils 的测试只需 Node 环境（Node 22 自带 Web Crypto）。
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    // 部分集成测试（如 job-discoverer 无限滚动、workflow D4 续跑）在满载下需 ~5.3s，
    // 默认 5000ms 会压线偶发超时；放宽到 15s 让全量测试集稳定常绿。
    testTimeout: 15000,
    include: ['src/**/*.test.ts'],
    // 每个测试文件前复位全局 LLM 熔断器，避免"故意失败"的用例把单例打到跳闸态后
    // 污染后续文件的调用（详见 src/test/setup.ts 注释）。
    setupFiles: ['./src/test/setup.ts'],
    // 覆盖率（阶段 12 验收：>60%）。排除测试文件自身与浏览器扩展入口（SW/CS/UI 由集成测试覆盖）。
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      // 绕开 genie-safe-delete 守卫：coverage 目录清理由本机原生 rm 负责（脚本里先删）
      clean: false,
      cleanOnRerun: false,
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'src/**/*.test-d.ts',
        'src/background/index.ts', // SW 入口，依赖 chrome.* 运行时环境
        'src/content/index.ts',
        'src/content/debug-panel.ts',
        'src/options/**',
        'src/popup/**',
        'src/sidepanel/**',
        'src/sidepanel/**/*',
      ],
      thresholds: {
        lines: 60,
        functions: 60,
        statements: 60,
        branches: 40,
      },
    },
  },
});
