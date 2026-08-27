// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { compressImage, captureTabScreenshot, dataUrlToImage, cropImage, mergeSalaryImages } from './screenshot';

/** 构造一个可记录 width/height 赋值的假 canvas，toDataURL 按调用次数返回不同体积 */
function makeFakeCanvas(outFactory: () => string) {
  let w = 0;
  let h = 0;
  const canvas: any = {
    get width() {
      return w;
    },
    set width(v: number) {
      w = v;
    },
    get height() {
      return h;
    },
    set height(v: number) {
      h = v;
    },
    getContext: () => ({ drawImage: () => {} }),
    toDataURL: outFactory,
  };
  return canvas as unknown as HTMLCanvasElement;
}

function bigDataUrl(): string {
  // 远超 300KB 的伪 base64（约 400KB）
  return 'data:image/jpeg;base64,' + 'A'.repeat(550000);
}
function smallDataUrl(): string {
  return 'data:image/jpeg;base64,' + 'A'.repeat(1000);
}

describe('compressImage', () => {
  it('宽度 > 1024 时等比缩放到 1024 宽', async () => {
    let assignedW = -1;
    let assignedH = -1;
    const canvas: any = {
      get width() {
        return assignedW;
      },
      set width(v: number) {
        assignedW = v;
      },
      get height() {
        return assignedH;
      },
      set height(v: number) {
        assignedH = v;
      },
      getContext: () => ({ drawImage: () => {} }),
      toDataURL: () => 'data:image/jpeg;base64,OUT',
    };
    const out = await compressImage('data:image/jpeg;base64,SRC', {
      maxWidth: 1024,
      quality: 0.7,
      createCanvasElement: () => canvas as unknown as HTMLCanvasElement,
      loadImage: async () => ({ width: 2000, height: 1000 } as any),
    });
    expect(assignedW).toBe(1024);
    expect(assignedH).toBe(512); // 1000 * 1024 / 2000
    expect(out).toBe('data:image/jpeg;base64,OUT');
  });

  it('宽度 ≤ 1024 时保持原尺寸', async () => {
    let assignedW = -1;
    const canvas: any = {
      get width() {
        return assignedW;
      },
      set width(v: number) {
        assignedW = v;
      },
      get height() {
        return 0;
      },
      set height(_v: number) {},
      getContext: () => ({ drawImage: () => {} }),
      toDataURL: () => 'data:image/jpeg;base64,OUT',
    };
    await compressImage('data:image/jpeg;base64,SRC', {
      createCanvasElement: () => canvas as unknown as HTMLCanvasElement,
      loadImage: async () => ({ width: 800, height: 600 } as any),
    });
    expect(assignedW).toBe(800);
  });

  it('体积超 300KB 时逐级降质重试，最终返回小体积', async () => {
    let calls = 0;
    const canvas: any = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: () => {} }),
      toDataURL: () => (calls++ === 0 ? bigDataUrl() : smallDataUrl()),
    };
    const out = await compressImage('data:image/jpeg;base64,SRC', {
      createCanvasElement: () => canvas as unknown as HTMLCanvasElement,
      loadImage: async () => ({ width: 1920, height: 1080 } as any),
    });
    expect(calls).toBeGreaterThan(1); // 至少重试了一次
    expect(out.length).toBeLessThan(300 * 1024 + 100); // 远低于 300KB 预算
  });

  it('SW 环境（无 document/Image）：走 OffscreenCanvas + createImageBitmap 不炸', async () => {
    // 模拟 Service Worker 全局：无 document.createElement('canvas')、无 Image
    const savedDoc = (globalThis as any).document;
    const savedOff = (globalThis as any).OffscreenCanvas;
    const savedBitmap = (globalThis as any).createImageBitmap;
    const savedFetch = (globalThis as any).fetch;
    try {
      (globalThis as any).document = undefined; // SW 没有 document
      (globalThis as any).OffscreenCanvas = class {
        width = 0;
        height = 0;
        constructor(w: number, h: number) {
          this.width = w;
          this.height = h;
        }
        getContext() {
          return { drawImage: () => {} };
        }
        async convertToBlob() {
          return new Blob(['data'], { type: 'image/jpeg' });
        }
      };
      (globalThis as any).createImageBitmap = async () => ({ width: 1600, height: 900 });
      (globalThis as any).fetch = async () => ({ blob: async () => new Blob(['x']) });

      const out = await compressImage('data:image/jpeg;base64,ABC');
      expect(out.startsWith('data:')).toBe(true);
    } finally {
      (globalThis as any).document = savedDoc;
      (globalThis as any).OffscreenCanvas = savedOff;
      (globalThis as any).createImageBitmap = savedBitmap;
      (globalThis as any).fetch = savedFetch;
    }
  });
});

describe('dataUrlToImage', () => {
  it('正确拆分 mime 与 base64', () => {
    const img = dataUrlToImage('data:image/jpeg;base64,XYZ123');
    expect(img).toEqual({ mime: 'image/jpeg', base64: 'XYZ123' });
  });
  it('非法 dataURL → 抛错', () => {
    expect(() => dataUrlToImage('not-a-data-url')).toThrow();
  });
});

describe('captureTabScreenshot', () => {
  let savedChrome: any;
  let savedDocument: any;
  let savedImage: any;

  beforeEach(() => {
    savedChrome = (globalThis as any).chrome;
    savedDocument = (globalThis as any).document;
    savedImage = (globalThis as any).Image;
  });
  afterEach(() => {
    (globalThis as any).chrome = savedChrome;
    (globalThis as any).document = savedDocument;
    (globalThis as any).Image = savedImage;
  });

  it('调用 captureVisibleTab 并压缩返回', async () => {
    const capture = vi.fn(async () => 'data:image/jpeg;base64,RAW');
    (globalThis as any).chrome = { tabs: { captureVisibleTab: capture } };
    (globalThis as any).document = {
      createElement: () => {
        const c: any = {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage: () => {} }),
          toDataURL: () => 'data:image/jpeg;base64,COMPRESSED',
        };
        return c;
      },
    };
    (globalThis as any).Image = class {
      width = 1920;
      height = 1080;
      onload?: () => void;
      set src(_v: string) {
        this.onload?.();
      }
    };

    const out = await captureTabScreenshot();
    expect(capture).toHaveBeenCalledWith({ format: 'jpeg', quality: 70 });
    expect(out).toBe('data:image/jpeg;base64,COMPRESSED');
  });

  it('captureVisibleTab 返回空 → 抛错', async () => {
    (globalThis as any).chrome = { tabs: { captureVisibleTab: async () => undefined } };
    await expect(captureTabScreenshot()).rejects.toThrow();
  });

  it('目标 tab 已活动且窗口聚焦 → 零延迟截图，不切换窗口/标签（薪资 rect 时序修复）', async () => {
    const capture = vi.fn(async () => 'data:image/jpeg;base64,RAW');
    const tabsUpdate = vi.fn();
    const windowsUpdate = vi.fn();
    const tabsGet = vi.fn((_id: number, cb: (t: any) => void) => cb({ id: 7, active: true, windowId: 1 }));
    const windowsGet = vi.fn((_id: number, cb: (w: any) => void) => cb({ id: 1, focused: true }));
    (globalThis as any).chrome = {
      runtime: { lastError: undefined },
      tabs: { get: tabsGet, update: tabsUpdate, captureVisibleTab: capture },
      windows: { get: windowsGet, update: windowsUpdate },
    };
    (globalThis as any).document = {
      createElement: () => {
        const c: any = {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage: () => {} }),
          toDataURL: () => 'data:image/jpeg;base64,COMPRESSED',
        };
        return c;
      },
    };
    (globalThis as any).Image = class {
      width = 1920;
      height = 1080;
      onload?: () => void;
      set src(_v: string) {
        this.onload?.();
      }
    };

    await captureTabScreenshot(7);
    // 关键断言：已活动时不切换（避免 300ms 等待期 BOSS 虚拟列表重排导致 rect 错位）
    expect(tabsUpdate).not.toHaveBeenCalled();
    expect(windowsUpdate).not.toHaveBeenCalled();
    expect(capture).toHaveBeenCalled();
  });

  it('目标 tab 未活动 → 仍走切换路径（窗口聚焦 + active tab）', async () => {
    const capture = vi.fn(async () => 'data:image/jpeg;base64,RAW');
    const tabsUpdate = vi.fn((_id: number, _p: unknown, cb: () => void) => cb());
    const windowsUpdate = vi.fn((_id: number, _p: unknown, cb: () => void) => cb());
    const tabsGet = vi.fn((_id: number, cb: (t: any) => void) => cb({ id: 7, active: false, windowId: 1 }));
    const windowsGet = vi.fn((_id: number, cb: (w: any) => void) => cb({ id: 1, focused: false }));
    (globalThis as any).chrome = {
      runtime: { lastError: undefined },
      tabs: { get: tabsGet, update: tabsUpdate, captureVisibleTab: capture },
      windows: { get: windowsGet, update: windowsUpdate },
    };
    (globalThis as any).document = {
      createElement: () => {
        const c: any = {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage: () => {} }),
          toDataURL: () => 'data:image/jpeg;base64,COMPRESSED',
        };
        return c;
      },
    };
    (globalThis as any).Image = class {
      width = 1920;
      height = 1080;
      onload?: () => void;
      set src(_v: string) {
        this.onload?.();
      }
    };

    await captureTabScreenshot(7);
    expect(tabsUpdate).toHaveBeenCalledWith(7, { active: true }, expect.any(Function));
    expect(windowsUpdate).toHaveBeenCalled();
    expect(capture).toHaveBeenCalled();
  });
});

describe('cropImage · 薪资区域裁剪', () => {
  it('按视口比例换算并裁剪（缩放 1024/1280）', async () => {
    let drawArgs: unknown[] = [];
    const canvas: any = {
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage: (...args: unknown[]) => {
          drawArgs = args;
        },
      }),
      toDataURL: () => 'data:image/jpeg;base64,CROP',
    };
    // 全页截图 1024 宽，视口 1280 → scale=0.8；薪资 rect(x=100,y=50,w=200,h=40)
    const out = await cropImage(
      'data:image/jpeg;base64,SRC',
      { x: 100, y: 50, width: 200, height: 40, vw: 1280, vh: 720 },
      {
        createCanvasElement: () => canvas as unknown as HTMLCanvasElement,
        loadImage: async () => ({ width: 1024, height: 576 } as any),
      },
    );
    // 目标画布 = 裁剪区域缩放后（宽 ≤512）：cw=160, ch=32 → dw=160, dh=32
    expect(canvas.width).toBe(160);
    expect(canvas.height).toBe(32);
    // drawImage 源坐标按比例换算：cx=80, cy=40, cw=160, ch=32
    expect(drawArgs[1]).toBe(80);
    expect(drawArgs[2]).toBe(40);
    expect(out).toBe('data:image/jpeg;base64,CROP');
  });

  it('rect 超出视口时 clamp 到截图边界', async () => {
    const canvas: any = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: () => {} }),
      toDataURL: () => 'data:image/jpeg;base64,OUT',
    };
    await cropImage(
      'data:image/jpeg;base64,SRC',
      { x: 0, y: 700, width: 1280, height: 200, vw: 1280, vh: 720 },
      {
        createCanvasElement: () => canvas as unknown as HTMLCanvasElement,
        loadImage: async () => ({ width: 1024, height: 576 } as any),
      },
    );
    // y=700*0.8=560 + h=160 > 576 → clamp 到 16
    expect(canvas.width).toBeGreaterThan(0);
    expect(canvas.height).toBeGreaterThan(0);
  });

  it('小 rect 按 minOutputWidth/Height 放大且可禁用平滑', async () => {
    const ctx = { drawImage: () => {}, imageSmoothingEnabled: true };
    const canvas: any = {
      width: 0,
      height: 0,
      getContext: () => ctx,
      toDataURL: () => 'data:image/jpeg;base64,CROP',
    };
    // 全页 1024 宽，视口 1280；薪资 rect 仅 60x14 → 缩放后 48x11，应放大到 240x48 以上
    await cropImage(
      'data:image/jpeg;base64,SRC',
      { x: 100, y: 50, width: 60, height: 14, vw: 1280, vh: 720 },
      {
        createCanvasElement: () => canvas as unknown as HTMLCanvasElement,
        loadImage: async () => ({ width: 1024, height: 576 } as any),
        minOutputWidth: 240,
        minOutputHeight: 48,
        imageSmoothing: false,
      },
    );
    expect(canvas.width).toBeGreaterThanOrEqual(240);
    expect(canvas.height).toBeGreaterThanOrEqual(48);
    expect(ctx.imageSmoothingEnabled).toBe(false);
  });

  it('grayscale=true 时设置 canvas filter 并绘制后重置', async () => {
    const calls: string[] = [];
    const ctx = {
      drawImage: () => {},
      imageSmoothingEnabled: true,
      get filter() {
        return calls[calls.length - 1] ?? 'none';
      },
      set filter(v: string) {
        calls.push(v);
      },
    };
    const canvas: any = {
      width: 0,
      height: 0,
      getContext: () => ctx,
      toDataURL: () => 'data:image/jpeg;base64,CROP',
    };
    await cropImage(
      'data:image/jpeg;base64,SRC',
      { x: 100, y: 50, width: 200, height: 40, vw: 1280, vh: 720 },
      {
        createCanvasElement: () => canvas as unknown as HTMLCanvasElement,
        loadImage: async () => ({ width: 1024, height: 576 } as any),
        grayscale: true,
      },
    );
    expect(calls).toContain('grayscale(100%) contrast(180%)');
    expect(calls[calls.length - 1]).toBe('none');
  });

  it('rect 完全在截图外时抛错，避免生成畸形长条图', async () => {
    const canvas: any = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: () => {} }),
      toDataURL: () => 'data:image/jpeg;base64,OUT',
    };
    // 视口 1280x720，截图 1024x576；rect 在 y=1000 处完全超出视口
    await expect(
      cropImage(
        'data:image/jpeg;base64,SRC',
        { x: 100, y: 1000, width: 200, height: 40, vw: 1280, vh: 720 },
        {
          createCanvasElement: () => canvas as unknown as HTMLCanvasElement,
          loadImage: async () => ({ width: 1024, height: 576 } as any),
          minOutputWidth: 320,
          minOutputHeight: 64,
        },
      ),
    ).rejects.toThrow(/不在当前截图可视范围内/);
  });

  it('放大倍数受 MAX_SCALE 限制，避免极矮 crop 被拉成超宽条带', async () => {
    const canvas: any = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: () => {} }),
      toDataURL: () => 'data:image/jpeg;base64,OUT',
    };
    // rect 高仅 4px（被视口底部裁掉大部分），截图 1024x576，scale=0.8 → ch=3 会被守卫拦截；
    // 用 10px 高测试：minOutputHeight=64，理论 scale=6.4，受 MAX_SCALE=6 限制，输出宽 ≤ 6*cw
    await cropImage(
      'data:image/jpeg;base64,SRC',
      { x: 100, y: 50, width: 60, height: 10, vw: 1280, vh: 720 },
      {
        createCanvasElement: () => canvas as unknown as HTMLCanvasElement,
        loadImage: async () => ({ width: 1024, height: 576 } as any),
        minOutputWidth: 320,
        minOutputHeight: 64,
      },
    );
    // cw=48, 无 max 时 scale=64/8=8 → 384；受限制后 scale=6 → 288
    expect(canvas.width).toBeLessThanOrEqual(320);
    expect(canvas.height).toBeLessThanOrEqual(384);
  });
});

describe('mergeSalaryImages · 薪资长条图', () => {
  it('多张图按顺序横向拼接，总宽=各图宽+间距', async () => {
    let drawCount = 0;
    const canvas: any = {
      width: 0,
      height: 0,
      getContext: () => ({
        fillRect: () => {},
        drawImage: () => {
          drawCount += 1;
        },
      }),
      toDataURL: () => 'data:image/jpeg;base64,GRID',
    };
    const out = await mergeSalaryImages(['a', 'b', 'c'], {
      thumbH: 100,
      gap: 20,
      createCanvasElement: () => canvas as unknown as HTMLCanvasElement,
      loadImage: async () => ({ width: 200, height: 100 } as any),
    });
    // 每张等比宽 = 200/100*100 = 200 → 总宽 = 200*3 + 20*2 = 640；高 = 100
    expect(canvas.width).toBe(640);
    expect(canvas.height).toBe(100);
    expect(drawCount).toBe(3);
    expect(out).toBe('data:image/jpeg;base64,GRID');
  });

  it('空数组 → 抛错', async () => {
    await expect(mergeSalaryImages([])).rejects.toThrow();
  });
});
