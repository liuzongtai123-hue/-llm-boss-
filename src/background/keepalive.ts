// ============================================================================
// keepalive.ts —— Service Worker 三重保活（阶段 8）
//
// 策略 1：Port 长连接。CS（boss-cs）与 UI 侧边栏（boss-ui）各自 connect 一个
//         长连接 Port。只要连接存在，SW 就不会被回收。同时登记 tabId 供桥接使用。
// 策略 2：chrome.alarms 周期 0.5 分钟唤醒，覆盖 Port 断开的极端情况。
// 策略 3：状态持久化（task_state）。即使前两者都失效、SW 被回收，
//         重启后读回断点即可继续，不会从头重投。
//
// 三条缺一不可：Port 覆盖正常运行，alarms 覆盖 Port 断开，持久化覆盖前两者都失效。
// ============================================================================
import browser from 'webextension-polyfill';
import { envelope } from '../shared/messaging';
import type { SWEvent } from '../shared/messaging';

const TAG = '[BOSS keepalive]';

export const KEEPALIVE_ALARM = 'boss-keepalive';
export const PORT_CS = 'boss-cs';
export const PORT_UI = 'boss-ui';

/** 登记的连接：key=port.name，value=该名称下的端口集合（sidepanel + popup 可能同名 boss-ui 并存） */
const ports = new Map<string, Set<any>>();

/** CS 连接的 tabId 集合（用于把命令发到正确的 BOSS 标签页） */
const csTabIds = new Set<number>();

/** 最近激活的标签页（多开 BOSS 标签时优先用户正在看的那一个） */
let lastActiveTabId: number | null = null;

try {
  browser.tabs.onActivated.addListener((info) => {
    lastActiveTabId = info.tabId;
  });
} catch {
  /* 无 tabs 权限时忽略，回退到扫描策略 */
}

/**
 * 注册三重保活。幂等，可重复调用。
 */
export function registerKeepalive(): void {
  // 策略 1：Port 长连接
  browser.runtime.onConnect.addListener((port: any) => {
    const name = port.name || 'unknown';
    if (!ports.has(name)) ports.set(name, new Set());
    ports.get(name)!.add(port);

    // 记录 CS 连接的 tabId（聊天页 / 列表页都是同一个 BOSS 标签）
    const tabId = port.sender?.tab?.id;
    if (name === PORT_CS && typeof tabId === 'number') {
      csTabIds.add(tabId);
    }

    port.onDisconnect.addListener(() => {
      const set = ports.get(name);
      set?.delete(port);
      if (set && set.size === 0) ports.delete(name);
      if (name === PORT_CS && typeof tabId === 'number') {
        csTabIds.delete(tabId);
      }
    });
  });

  // 策略 2：alarms 周期唤醒（最小周期 0.5 分钟）
  try {
    browser.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  } catch {
    // 无 alarms 权限时静默降级，依赖 Port + 持久化
  }
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === KEEPALIVE_ALARM) {
      // no-op：仅唤醒 SW，使其不被回收
    }
  });
}

const PING_TIMEOUT_MS = 1500;
const INJECT_AFTER_PING_MS = 1200;

function isBossUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^https?:\/\/[^/]*\.zhipin\.com\//i.test(url);
}

/** 向指定 tab 发 PING，返回是否拿到 PONG */
async function pingTab(tabId: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      browser.tabs.sendMessage(tabId, envelope('cs', { type: 'PING' })),
      new Promise<undefined>((_, reject) => {
        timer = setTimeout(() => reject(new Error('PING_TIMEOUT')), PING_TIMEOUT_MS);
      }),
    ]);
    return typeof res === 'object' && res !== null && 'type' in res && (res as { type: string }).type === 'PONG';
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 读取 manifest 里声明的内容脚本入口文件，动态注入到指定 tab */
async function injectContentScript(tabId: number): Promise<boolean> {
  try {
    const manifest = chrome.runtime.getManifest();
    const js = manifest.content_scripts?.[0]?.js?.[0];
    if (!js) return false;

    return await new Promise<boolean>((resolve) => {
      chrome.scripting.executeScript({ target: { tabId }, files: [js] }, () => {
        if (chrome.runtime.lastError) {
          console.warn(TAG, 'injectContentScript failed', chrome.runtime.lastError.message);
          resolve(false);
        } else {
          resolve(true);
        }
      });
    });
  } catch (e) {
    console.warn(TAG, 'injectContentScript error', e);
    return false;
  }
}

/**
 * 查询当前活跃的 BOSS 标签页 id。
 * 策略：
 *  1. 优先用已登记的 CS 连接 tabId（最快）。
 *  2. 否则扫描 zhipin 标签页，逐个 PING，取第一个有响应的。
 *  3. 都无响应时，对当前窗口的 BOSS 标签页尝试动态注入内容脚本后再 PING。
 * 返回 null 表示当前没有可用的 BOSS 标签页（用户需手动打开并刷新）。
 */
export async function queryActiveBossTabId(): Promise<number | null> {
  // 0) 最近激活的标签优先：多开 BOSS 标签时，用户当前正在看的那个才是目标。
  //    pingTab 确认其 CS 可通信（非 zhipin / 未注入都会失败并继续回退）。
  if (lastActiveTabId != null) {
    const id = lastActiveTabId;
    if (await pingTab(id)) return id;
    lastActiveTabId = null; // 已失效，不再优先
  }

  // 1) CS 已连 Port 的 tab
  if (csTabIds.size > 0) {
    const id = Array.from(csTabIds)[0];
    if (await pingTab(id)) return id;
    csTabIds.delete(id);
  }

  let tabs: browser.Tabs.Tab[] = [];
  try {
    tabs = await browser.tabs.query({ url: '*://*.zhipin.com/*' });
  } catch {
    return null;
  }

  // 2) 已有 CS 响应的 tab
  for (const t of tabs) {
    if (typeof t.id !== 'number') continue;
    if (await pingTab(t.id)) return t.id;
  }

  // 3) 无响应：尝试对当前窗口的 BOSS 标签页注入内容脚本
  try {
    const activeWindow = await browser.windows.getLastFocused({ populate: false });
    const activeTab = tabs.find((t) => t.windowId === activeWindow.id && t.active && isBossUrl(t.url));
    const candidate = activeTab ?? tabs.find((t) => t.windowId === activeWindow.id && isBossUrl(t.url)) ?? tabs[0];
    if (candidate && typeof candidate.id === 'number') {
      const injected = await injectContentScript(candidate.id);
      if (injected) {
        // 给脚本片刻完成初始化
        await new Promise((r) => setTimeout(r, INJECT_AFTER_PING_MS));
        if (await pingTab(candidate.id)) return candidate.id;
      }
    }
  } catch {
    // ignore
  }

  return null;
}

/**
 * 向所有已连接的 UI（侧边栏 / popup）推送事件。
 * 没有 UI 连接时静默丢弃（任务仍在跑，只是 UI 看不到进度）。
 */
export function pushUiEvent(event: SWEvent): void {
  const set = ports.get(PORT_UI);
  if (!set) return;
  for (const port of set) {
    try {
      port.postMessage(event);
    } catch {
      // 端口已失效，忽略
    }
  }
  // 实时进度 / 通知 / 任务终态 / 心跳 也直接推到 BOSS 页面（内容脚本浮层），
  // 让用户无需打开侧边栏也能看见。STEP_PROGRESS + TASK_END + TASK_TICK 必须转发，
  // 否则 ctxEl 会在任务结束后残留"投递进行中…"（2026-08-23 截图问题的根因）。
  if (
    event.type === 'STEP_PROGRESS' ||
    event.type === 'NOTIFY' ||
    event.type === 'TASK_END' ||
    event.type === 'TASK_TICK'
  ) {
    void forwardToBossTab(event);
  }
}

/**
 * 把实时进度 / 通知 / 任务终态 / 心跳 等事件推到所有打开的 BOSS 标签页（CS 浮层）。
 * 注意：TASK_TICK 心跳每秒 1 次，仅推到 BOSS 标签页（不推到 side panel —— 避免无效渲染）。
 */
async function forwardToBossTab(event: SWEvent): Promise<void> {
  const tabId = await queryActiveBossTabId();
  if (tabId == null) return;
  try {
    // 页面浮层走 CS 通道（target='cs'），与正常命令共用同一监听器
    await browser.tabs.sendMessage(tabId, envelope('cs', event as any));
  } catch {
    /* BOSS 标签页未注入 / 已关闭，忽略 */
  }
}
