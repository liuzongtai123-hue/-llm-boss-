// ============================================================================
// screenshot.ts —— 截图采集与压缩（D3/D4 视觉输入来源）
//
// 铁律 A5（仅条件触发）+ 约束 13（截图必须压到 1024 宽 / JPEG 70）。
// 原图动辄 2-3MB，base64 后 token 爆炸、视觉调用 8-10s，直接击穿 30 秒预算。
// 这里统一：captureVisibleTab(已 jpeg70) → canvas 重采样到 1024 宽 → 再压一遍。
//
// 测试性：compressImage 的 canvas 工厂可注入，便于在 Node 环境单测（不依赖真浏览器）。
// ============================================================================
import type { ImageInput } from '../llm/adapter';

/** 压缩选项；createCanvasElement / loadImage 用于测试注入，生产走浏览器默认 */
export interface CompressOptions {
  maxWidth?: number;
  quality?: number;
  /** 输出最小宽度（像素），小于此值时按原比例放大，用于保证薪资等小号文字可读 */
  minOutputWidth?: number;
  /** 输出最小高度（像素），小于此值时按原比例放大 */
  minOutputHeight?: number;
  /** true=双线性平滑（默认，适合 OCR 边缘柔和）；false=最近邻（保留硬像素边缘） */
  imageSmoothing?: boolean;
  /** true=绘制前转灰度并拉高对比度，消除彩色字体/背景干扰，提升 OCR 稳定性 */
  grayscale?: boolean;
  /** 注入用：返回 HTMLCanvasElement（生产默认 document.createElement('canvas')） */
  createCanvasElement?: () => HTMLCanvasElement;
  /** 注入用：从 dataURL 加载为可绘制图像（生产默认 new Image()） */
  loadImage?: (dataUrl: string) => Promise<CanvasImageSource>;
}

const DEFAULT_MAX_WIDTH = 1024;
const DEFAULT_QUALITY = 0.7;
/** 体积安全线：压缩后若仍超过此值，逐级降质重试 */
const SIZE_BUDGET = 300 * 1024;

/** 估算 dataURL 的字节数（base64 体积 ≈ 字节数 * 4/3） */
function estimateBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  return Math.floor((b64.length * 3) / 4);
}

/** 默认加载图像：SW 无 Image，优先 createImageBitmap(fetch(dataURL))；CS 回退 new Image() */
async function defaultLoadImage(dataUrl: string): Promise<CanvasImageSource> {
  const G = globalThis as unknown as {
    createImageBitmap?: (blob: Blob) => Promise<ImageBitmap>;
    Image?: typeof Image;
  };
  if (typeof G.createImageBitmap === 'function') {
    try {
      const resp = await fetch(dataUrl);
      const blob = await resp.blob();
      return await G.createImageBitmap(blob);
    } catch {
      /* 回退到 Image */
    }
  }
  return new Promise((resolve, reject) => {
    const img = new G.Image!();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('截图解码失败'));
    img.src = dataUrl;
  });
}

/** 将 Blob 转为 dataURL（OffscreenCanvas 无 toDataURL，用 FileReader） */
function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Blob 转 dataURL 失败'));
    reader.readAsDataURL(blob);
  });
}

/** 创建画布 + 编码器：SW 用 OffscreenCanvas（无 document），CS 回退 document.createElement */
function createCanvasEncoder(
  w: number,
  h: number,
): { canvas: { width: number; height: number; getContext: (s: string) => CanvasRenderingContext2D | null }; encode: (q: number) => Promise<string> } {
  const G = globalThis as unknown as { OffscreenCanvas?: { new (w: number, h: number): any } };
  if (typeof G.OffscreenCanvas === 'function') {
    const canvas = new G.OffscreenCanvas(w, h);
    return {
      canvas,
      encode: async (q: number) => {
        const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: q });
        return blobToDataUrl(blob);
      },
    };
  }
  const canvas = document.createElement('canvas');
  return {
    canvas: canvas as unknown as { width: number; height: number; getContext: (s: string) => CanvasRenderingContext2D | null },
    encode: (q: number) => Promise.resolve(canvas.toDataURL('image/jpeg', q)),
  };
}

/**
 * 将截图 dataURL 压缩：宽度不超过 maxWidth，输出 JPEG quality。
 * 若一次压缩后仍超过 300KB，逐级降质（0.7→0.55→0.4）重试，保证 token 与耗时可控。
 * 注：D3/D4 截图压缩在 Service Worker 中执行（无 document/Image），
 * 必须走 OffscreenCanvas + createImageBitmap；Content Script 环境自动回退。
 */
export async function compressImage(dataUrl: string, opts: CompressOptions = {}): Promise<string> {
  const maxWidth = opts.maxWidth ?? DEFAULT_MAX_WIDTH;
  const load = opts.loadImage ?? defaultLoadImage;

  const src = (await load(dataUrl)) as { width: number; height: number };
  let sw = src.width || 0;
  let sh = src.height || 0;
  if (sw === 0 || sh === 0) {
    throw new Error('截图尺寸异常（宽或高为 0）');
  }

  let dw = sw;
  let dh = sh;
  if (dw > maxWidth) {
    dh = Math.round((dh * maxWidth) / dw);
    dw = maxWidth;
  }

  // 编码器：测试注入优先（HTMLCanvasElement.toDataURL），否则 OffscreenCanvas（SW）/ document（CS）
  const encoder = opts.createCanvasElement
    ? (() => {
        const c = opts.createCanvasElement!();
        return {
          canvas: c as { width: number; height: number; getContext: (s: string) => CanvasRenderingContext2D | null },
          encode: (q: number) => Promise.resolve(c.toDataURL('image/jpeg', q)),
        };
      })()
    : createCanvasEncoder(dw, dh);

  const canvas = encoder.canvas;
  canvas.width = dw;
  canvas.height = dh;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法获取 canvas 2d 上下文');
  ctx.drawImage(src as CanvasImageSource, 0, 0, dw, dh);

  let quality = opts.quality ?? DEFAULT_QUALITY;
  let out = await encoder.encode(quality);
  // 体积安全网：逐级降质，但最低不低于 0.4，避免无限循环
  while (estimateBytes(out) > SIZE_BUDGET && quality > 0.4) {
    quality = Math.max(0.4, quality - 0.15);
    out = await encoder.encode(quality);
  }
  return out;
}

/**
 * 抓取当前可见标签页并压缩。
 * 注意：captureVisibleTab 必须在扩展 Service Worker / 有 tabs 权限的上下文调用。
 * quality 参数范围 0-100（Chrome 约定），这里传 70。
 *
 * ⚠️ 历史坑1：此函数曾把 tabId 直接传给 captureVisibleTab 当 windowId 用，导致
 * "No window with id" 错误。已修正：入参是 tabId，内部解析出 windowId。
 *
 * ⚠️ 历史坑2：仅把 tab 设为 active 不够；若窗口未聚焦，MV3 的 captureVisibleTab
 * 可能报权限/可见性错误。已修正：先聚焦窗口 → active tab → 等待渲染稳定 → 截图。
 *
 * ⚠️ 历史坑3：用户安装扩展时若选"Limited site access"，host 权限未生效，
 * captureVisibleTab 会报 "Either the 'all_urls' or 'activeTab' permission is required"。
 * 已修正：检测到权限错误时，自动请求 optional_host_permissions 中声明的 <all_urls>
 * 并重试一次；若仍失败则抛出明确指引。
 */
export async function captureTabScreenshot(tabId?: number, compressOpts?: CompressOptions): Promise<string> {
  const hasTabsApi =
    typeof chrome !== 'undefined' &&
    !!chrome.tabs &&
    typeof chrome.tabs.get === 'function' &&
    typeof chrome.tabs.update === 'function';
  const hasWindowsApi =
    typeof chrome !== 'undefined' && !!chrome.windows && typeof chrome.windows.update === 'function';

  let targetWindowId: number | undefined;
  let targetTabId: number | undefined;

  const requestCapturePermission = async (): Promise<boolean> => {
    if (typeof chrome === 'undefined' || !chrome.permissions?.request) return false;
    try {
      return await new Promise<boolean>((resolve, reject) => {
        chrome.permissions.request({ origins: ['<all_urls>'] }, (granted) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else {
            resolve(granted);
          }
        });
      });
    } catch (e) {
      console.warn('[captureTabScreenshot] 权限请求失败', e);
      return false;
    }
  };

  const doCapture = async (): Promise<string> => {
    // 0) 目标 tab 已「活动 + 窗口聚焦」→ 零延迟直接截图，不做任何窗口/标签切换。
    //    历史坑4（2026-08-24 定位）：旧代码无条件 windows.update + tabs.update + sleep(300)，
    //    即使目标 tab 本就活动也会白等 300ms——这期间 BOSS 虚拟列表可能回收/重排视口内卡片，
    //    导致「salary_rect 计算时刻的视口」≠「截图时刻的视口」，cropImage 裁到相邻卡片的薪资，
    //    D1 视觉识别出现顺序错乱（用户实测：偶尔薪资识别与卡片对不上，刷新后恢复正常）。
    let alreadyActive = false;
    if (targetTabId !== undefined && hasTabsApi) {
      try {
        const tab = await new Promise<chrome.tabs.Tab>((resolve, reject) => {
          chrome.tabs.get(targetTabId!, (t) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else {
              resolve(t);
            }
          });
        });
        let winFocused = true;
        if (tab.windowId !== undefined && hasWindowsApi) {
          winFocused = await new Promise<boolean>((resolve) => {
            chrome.windows.get(tab.windowId!, (w) => {
              if (chrome.runtime.lastError) {
                resolve(false);
              } else {
                resolve(!!w.focused);
              }
            });
          });
        }
        alreadyActive = !!tab.active && winFocused;
      } catch {
        alreadyActive = false; // 查询失败 → 保守走切换路径
      }
    }

    // 1) 聚焦窗口（best-effort，失败只警告，不阻断）——仅当目标 tab 非活动时才需要
    if (!alreadyActive && targetWindowId !== undefined && hasWindowsApi) {
      await new Promise<void>((resolve) => {
        chrome.windows.update(targetWindowId!, { focused: true }, () => {
          if (chrome.runtime.lastError) {
            console.warn('[captureTabScreenshot] 聚焦窗口失败', chrome.runtime.lastError.message);
          }
          resolve();
        });
      });
    }
    // 2) active 目标标签，并给渲染留一点时间（仅切换后需要；已活动则跳过）
    if (!alreadyActive && targetTabId !== undefined && hasTabsApi) {
      await new Promise<void>((resolve, reject) => {
        chrome.tabs.update(targetTabId!, { active: true }, () => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else {
            resolve();
          }
        });
      });
      await new Promise((r) => setTimeout(r, 300));
    }

    const opts = { format: 'jpeg', quality: 70 } as const;
    const dataUrl = (await (targetWindowId === undefined
      ? chrome.tabs.captureVisibleTab(opts)
      : chrome.tabs.captureVisibleTab(targetWindowId, opts))) as string | undefined;
    if (!dataUrl) throw new Error('captureVisibleTab 返回空');
    return dataUrl;
  };

  // 解析 tabId → windowId/tabId
  if (tabId !== undefined && hasTabsApi) {
    try {
      const tab = await new Promise<chrome.tabs.Tab>((resolve, reject) => {
        chrome.tabs.get(tabId!, (t) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else {
            resolve(t);
          }
        });
      });
      targetWindowId = tab.windowId;
      targetTabId = tab.id ?? undefined;
    } catch (e) {
      console.warn('[captureTabScreenshot] 无法解析 tabId，降级到当前窗口', e);
      targetWindowId = undefined;
      targetTabId = undefined;
    }
  }

  try {
    const raw = await doCapture();
    return await compressImage(raw, {
      maxWidth: DEFAULT_MAX_WIDTH,
      quality: DEFAULT_QUALITY,
      ...compressOpts,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isPermissionError =
      msg.toLowerCase().includes('all_urls') ||
      msg.toLowerCase().includes('activetab') ||
      msg.toLowerCase().includes('permission');

    if (isPermissionError) {
      const granted = await requestCapturePermission();
      if (granted) {
        const raw2 = await doCapture();
        return await compressImage(raw2, {
          maxWidth: DEFAULT_MAX_WIDTH,
          quality: DEFAULT_QUALITY,
          ...compressOpts,
        });
      }
    }

    throw new Error(
      `截图失败：${msg}。请按以下任一方式授予权限后重试：\n` +
        `1) 在 chrome://extensions 找到"BOSS 直聘自动投递助手" → 详情 → 网站访问权限 → 选择"在所有网站上"；\n` +
        `2) 或先点击扩展图标/侧边栏打开控制台，再运行本操作（可触发 activeTab 临时权限）。`,
    );
  }
}

/**
 * 从全页截图裁剪出指定视口区域（如薪资元素），并压缩为小图。
 * rect 为 CSS 像素（getBoundingClientRect），截图像素与视口按 rect.vw/vh 换算。
 * 用于 D1 视觉判定：BOSS 薪资字体编码导致 textContent 乱码，但渲染图是真实数字。
 */
export async function cropImage(
  dataUrl: string,
  rect: { x: number; y: number; width: number; height: number; vw: number; vh: number },
  opts: CompressOptions = {},
): Promise<string> {
  const load = opts.loadImage ?? defaultLoadImage;
  const src = (await load(dataUrl)) as { width: number; height: number };
  const sw = src.width || 0;
  const sh = src.height || 0;
  if (!sw || !sh) throw new Error('截图尺寸异常（宽或高为 0）');

  // 截图与视口的换算比例（captureVisibleTab 已压缩到 1024 宽）
  const scaleX = sw / (rect.vw > 0 ? rect.vw : sw);
  const scaleY = sh / (rect.vh > 0 ? rect.vh : sh);
  const cx = Math.max(0, Math.round(rect.x * scaleX));
  const cy = Math.max(0, Math.round(rect.y * scaleY));
  const cw = Math.max(0, Math.min(Math.round(rect.width * scaleX), sw - cx));
  const ch = Math.max(0, Math.min(Math.round(rect.height * scaleY), sh - cy));

  // 目标区域完全/基本不在当前截图内：常见于 content script 上报了视口外元素，
  // captureVisibleTab 只拍得到可见视口。若继续裁剪会得到 1px 高的条带，
  // 再被 minOutputHeight 强行放大后变成 8000px+ 的畸形长图，LLM 完全误读。
  if (cw <= 2 || ch <= 2 || cx >= sw || cy >= sh) {
    throw new Error(
      `薪资区域不在当前截图可视范围内（rect=(${rect.x},${rect.y},${rect.width}x${rect.height}) viewport=${rect.vw}x${rect.vh} shot=${sw}x${sh}）`,
    );
  }

  // 裁剪后宽不超过 512；若结果过小（如薪资区域仅 60x14），按原比例放大到最小可读尺寸
  let dw = Math.min(512, cw);
  let dh = Math.max(1, Math.round(ch * (dw / cw)));
  const minW = opts.minOutputWidth ?? 0;
  const minH = opts.minOutputHeight ?? 0;
  const scale = Math.max(minW > 0 ? minW / dw : 1, minH > 0 ? minH / dh : 1, 1);
  // 限制最大放大倍数：避免极端瘦高/扁平 crop（如只露出底部的元素）被拉成超长条
  const MAX_SCALE = 6;
  if (scale > 1) {
    const finalScale = Math.min(scale, MAX_SCALE);
    dw = Math.max(minW, Math.round(dw * finalScale));
    dh = Math.max(minH, Math.round(dh * finalScale));
  }

  // 编码器：测试注入优先（HTMLCanvasElement.toDataURL），否则 OffscreenCanvas（SW）/ document（CS）
  const encoder = opts.createCanvasElement
    ? (() => {
        const c = opts.createCanvasElement!();
        return {
          canvas: c as { width: number; height: number; getContext: (s: string) => CanvasRenderingContext2D | null },
          encode: (q: number) => Promise.resolve(c.toDataURL('image/jpeg', q)),
        };
      })()
    : createCanvasEncoder(dw, dh);

  const canvas = encoder.canvas;
  canvas.width = dw;
  canvas.height = dh;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法获取 canvas 2d 上下文');
  // 默认双线性平滑；注意：grayscale+高对比会抹掉 BOSS 自定义字体的细笔画，
  // 导致 0/1、1/2、5/7 等数字系统性误读，因此默认不启用。
  ctx.imageSmoothingEnabled = opts.imageSmoothing ?? true;
  if (opts.grayscale) {
    (ctx as any).filter = 'grayscale(100%) contrast(180%)';
  }
  ctx.drawImage(src as CanvasImageSource, cx, cy, cw, ch, 0, 0, dw, dh);
  if (opts.grayscale) {
    (ctx as any).filter = 'none';
  }

  return encoder.encode(opts.quality ?? 0.85);
}

/**
 * 把多张薪资小图横向拼成一张长条图（每张高 140px，宽等比 ≤280px，白底分隔）。
 * 用途：D1 一次看 5 个岗位的薪资，LLMAdapter.generateWithImage 只支持单图，
 * 故拼成一张图传入。顺序与 jobs[] 一致：从左到右对应 job_index 0..n-1。
 */
export async function mergeSalaryImages(
  dataUrls: string[],
  opts: { thumbH?: number; gap?: number; loadImage?: (d: string) => Promise<CanvasImageSource>; createCanvasElement?: () => HTMLCanvasElement } = {},
): Promise<string> {
  if (dataUrls.length === 0) throw new Error('无薪资截图可拼');
  const thumbH = opts.thumbH ?? 140;
  const gap = opts.gap ?? 16;
  const load = opts.loadImage ?? defaultLoadImage;

  // 加载全部，计算各图缩放后的宽
  const items: Array<{ img: { width: number; height: number }; w: number }> = [];
  for (const d of dataUrls) {
    const img = (await load(d)) as { width: number; height: number };
    const w = Math.max(40, Math.min(280, Math.round((img.width / (img.height || 1)) * thumbH)));
    items.push({ img, w });
  }
  const totalW = items.reduce((s, it) => s + it.w, 0) + gap * (items.length - 1);
  const totalH = thumbH;

  const encoder = opts.createCanvasElement
    ? (() => {
        const c = opts.createCanvasElement!();
        return {
          canvas: c as { width: number; height: number; getContext: (s: string) => CanvasRenderingContext2D | null },
          encode: (q: number) => Promise.resolve(c.toDataURL('image/jpeg', q)),
        };
      })()
    : createCanvasEncoder(totalW, totalH);

  const canvas = encoder.canvas;
  canvas.width = totalW;
  canvas.height = totalH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法获取 canvas 2d 上下文');
  // 白底；合并时保持双线性（输入已足够大，过度锯齿反而让数字变形）
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, totalW, totalH);

  let x = 0;
  for (const it of items) {
    const h = thumbH;
    const w = it.w;
    ctx.drawImage(it.img as CanvasImageSource, x, 0, w, h);
    x += w + gap;
  }

  return encoder.encode(0.85);
}

/** 将 dataURL 拆成 ImageInput（去掉 data: 前缀，交给 adapter 的 image_url / source.base64） */
export function dataUrlToImage(dataUrl: string): ImageInput {
  const m = dataUrl.match(/^data:([^;]+);base64,(.*)$/s);
  if (!m) throw new Error('非法 dataURL，无法提取图像');
  return { mime: m[1], base64: m[2] };
}
