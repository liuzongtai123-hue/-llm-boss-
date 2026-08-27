import { defineManifest } from '@crxjs/vite-plugin';
import pkg from './package.json';

// MV3 manifest 定义，由 @crxjs/vite-plugin 消费并生成 manifest.json。
// 注意：LLM 的 Base URL 不能写死在 host_permissions（用户地址千变万化），
// 必须在用户保存配置时用 chrome.permissions.request({ origins: [...] }) 动态申请。

const manifest = {
  manifest_version: 3,
  name: 'BOSS 直聘自动投递助手',
  version: pkg.version,
  description: 'LLM 驱动的 BOSS 直聘自动投递工具，全程本地运行',

  permissions: [
    'storage', // chrome.storage.local / sync
    'tabs', // 标签页导航与截图
    'scripting', // 动态注入
    'sidePanel', // 任务控制台
    'alarms', // SW 保活
    'activeTab',
  ],

  host_permissions: [
    '*://*.zhipin.com/*',
    // MV3 某些版本/上下文下，captureVisibleTab 必须显式持有 <all_urls> host permission
    // 才能对 BOSS 页面截图；用户安装时/设置里选择"在所有网站上"即可授予。
    '<all_urls>',
    // LLM Base URL 仍由用户在配置页填写后，通过 chrome.permissions.request 动态申请
  ],

  background: { service_worker: 'src/background/index.ts', type: 'module' },

  content_scripts: [
    {
      matches: ['*://*.zhipin.com/*'],
      js: ['src/content/index.ts'],
      run_at: 'document_idle',
    },
  ],

  action: { default_popup: 'src/popup/index.html' },
  options_page: 'src/options/index.html',
  side_panel: { default_path: 'src/sidepanel/index.html' },
};

export default defineManifest(manifest);
