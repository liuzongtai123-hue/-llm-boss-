import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { crx } from '@crxjs/vite-plugin';
import manifest from './manifest.config';
import { fileURLToPath } from 'node:url';

// 构建配置：Vite 5 + @crxjs/vite-plugin（MV3 HMR）+ React 18 + Tailwind。
export default defineConfig({
  plugins: [react(), crx({ manifest })],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // 关闭 module preload，避免 crxjs 在扩展页面注入跨世界资源预加载标签产生警告
    modulePreload: false,
  },
});
