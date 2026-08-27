// ============================================================================
// capture.ts —— 调试台的截图来源（上传 / 粘贴 / 抓取 BOSS 标签页）
//
// 三条路都最终得到一个 dataURL，再交给 agent/screenshot.compressImage 压缩，
// 用于验收"截图压缩后 <300KB"以及把真实 BOSS 页面丢给 D3/D4。
// ============================================================================
import type React from 'react';
import { compressImage } from '../../agent/screenshot';

export interface ShotInfo {
  /** 压缩后的 dataURL，直接喂给 D3/D4 */
  dataUrl: string;
  rawKB: number;
  compressedKB: number;
  width: number;
  height: number;
  source: string;
}

function bytesOf(dataUrl: string): number {
  const i = dataUrl.indexOf(',');
  const b64 = i >= 0 ? dataUrl.slice(i + 1) : dataUrl;
  return Math.floor((b64.length * 3) / 4);
}

function sizeOf(dataUrl: string): Promise<{ w: number; h: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => reject(new Error('图片解码失败'));
    img.src = dataUrl;
  });
}

/** 把任意 dataURL 走一遍生产同款压缩管线，并统计前后体积 */
export async function processShot(rawDataUrl: string, source: string): Promise<ShotInfo> {
  const compressed = await compressImage(rawDataUrl);
  const { w, h } = await sizeOf(compressed);
  return {
    dataUrl: compressed,
    rawKB: Math.round(bytesOf(rawDataUrl) / 1024),
    compressedKB: Math.round(bytesOf(compressed) / 1024),
    width: w,
    height: h,
    source,
  };
}

/** 读取本地图片文件为 dataURL */
export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = () => reject(new Error('读取图片失败'));
    fr.readAsDataURL(file);
  });
}

/** 从剪贴板事件里取第一张图 */
export function imageFromPaste(e: ClipboardEvent | React.ClipboardEvent): File | null {
  const items = (e as ClipboardEvent).clipboardData?.items;
  if (!items) return null;
  for (const it of Array.from(items)) {
    if (it.type.startsWith('image/')) {
      const f = it.getAsFile();
      if (f) return f;
    }
  }
  return null;
}

/**
 * 抓取当前打开的 BOSS 直聘标签页。
 * captureVisibleTab 只能拍"当前可见"的页面，所以要先把目标标签页切到前台，
 * 拍完再切回配置页。若权限不足则动态申请 <all_urls>（已在 optional_host_permissions 声明）。
 */
export async function captureBossTab(): Promise<string> {
  if (typeof chrome === 'undefined' || !chrome.tabs?.query) {
    throw new Error('当前环境不支持 chrome.tabs');
  }
  const tabs = await chrome.tabs.query({ url: '*://*.zhipin.com/*' });
  if (!tabs.length) {
    throw new Error('没有找到已打开的 BOSS 直聘标签页，请先在另一个标签页打开 zhipin.com');
  }
  const target = tabs[0];
  if (target.id == null || target.windowId == null) throw new Error('目标标签页信息不完整');

  const self = await chrome.tabs.getCurrent();

  const doCapture = async (): Promise<string> => {
    await chrome.windows.update(target.windowId!, { focused: true });
    await chrome.tabs.update(target.id!, { active: true });
    // 等待渲染稳定，否则可能拍到切换过程中的白屏
    await new Promise((r) => setTimeout(r, 700));
    return (await chrome.tabs.captureVisibleTab(target.windowId!, {
      format: 'jpeg',
      quality: 70,
    })) as string;
  };

  try {
    let dataUrl: string;
    try {
      dataUrl = await doCapture();
    } catch (err) {
      // 多半是缺 <all_urls>；申请后重试一次
      const granted = await chrome.permissions.request({ origins: ['<all_urls>'] });
      if (!granted) throw err;
      dataUrl = await doCapture();
    }
    if (!dataUrl) throw new Error('captureVisibleTab 返回空');
    return dataUrl;
  } finally {
    // 无论成败都切回配置页，别把用户丢在 BOSS 页面上
    if (self?.id != null && self.windowId != null) {
      try {
        await chrome.windows.update(self.windowId, { focused: true });
        await chrome.tabs.update(self.id, { active: true });
      } catch {
        /* 切回失败不影响主流程 */
      }
    }
  }
}
