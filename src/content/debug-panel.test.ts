// @vitest-environment jsdom
// webextension-polyfill 在 jsdom 下会因"非扩展环境"抛错；测试用假实现替换
vi.mock('webextension-polyfill', () => ({
  default: {
    runtime: {
      sendMessage: vi.fn(),
      onMessage: { addListener: vi.fn() },
      onConnect: { addListener: vi.fn() },
      connect: vi.fn(),
    },
    tabs: { sendMessage: vi.fn(), query: vi.fn() },
    alarms: { create: vi.fn(), onAlarm: { addListener: vi.fn() } },
  },
}));

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mountDebugPanel, clipRectToViewport } from './debug-panel';

describe('debug-panel（控制台无关的诊断面板）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    const old = document.getElementById('bosscs-host');
    if (old) old.remove();
  });

  it('挂载后右下角出现可切换的浮动面板（不依赖 DevTools）', () => {
    mountDebugPanel();
    const host = document.getElementById('bosscs-host');
    expect(host).toBeTruthy();

    const shadow = (host as HTMLElement).shadowRoot;
    expect(shadow).toBeTruthy();

    const toggle = shadow!.querySelector('button')!;
    expect(toggle.textContent).toContain('诊断');

    // 挂载时 shadow 内只有面板这一个 div（toggle 是 button），先抓引用
    const panel = shadow!.querySelector('div') as HTMLElement;
    expect(panel).toBeTruthy();
    // 初始隐藏
    expect(panel.style.display).toBe('none');

    // 点击展开（会触发诊断，jsdom 下 findChatInput 返回 null 不会崩）
    toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(panel.style.display).toBe('block');

    // 再次点击收起
    toggle.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(panel.style.display).toBe('none');
  });

  it('重复挂载不会产生多个 host', () => {
    mountDebugPanel();
    mountDebugPanel();
    expect(document.querySelectorAll('#bosscs-host').length).toBe(1);
  });

  it('clipRectToViewport 只保留视口内可见部分', () => {
    const r = { left: 100, top: 100, right: 250, bottom: 130, width: 150, height: 30 } as DOMRect;
    expect(clipRectToViewport(r, 200, 120)).toEqual({ x: 100, y: 100, width: 100, height: 20 });
    expect(clipRectToViewport(r, 80, 80)).toEqual({ x: 80, y: 80, width: 0, height: 0 });
  });
});
