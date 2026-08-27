// ============================================================================
// store.ts —— Options 页统一状态
// 持有 config / resume / API Key 明文（明文只在内存，绝不落盘）。
// save() 时把明文 apiKey 用 AES-GCM 加密成 encryptedApiKey 写进 IndexedDB。
// ============================================================================
import { create } from 'zustand';
import { errMsg } from '../shared/utils';
import { configRepo, resumeRepo } from '../storage/repositories';
import {
  loadConfigFromChromeStorage,
  loadResumeFromChromeStorage,
  saveConfigToChromeStorage,
  saveResumeToChromeStorage,
} from '../storage/chrome-storage';
import { encrypt, decrypt } from '../storage/crypto';
import type { ConfigRecord, LLMConfig, ResumeRecord } from '../shared/types';

function defaultConfig(): ConfigRecord {
  return {
    id: 'default',
    job_keywords: [],
    blocked_keywords: [],
    salary_ranges: {}, // 各单位独立范围，启用即参与筛选
    experience_years: -1, // -1 = 不限
    boss_active_filter: [],
    identity_type: 'fulltime',
    education: [],
    cities: [],
    // 兼职专属筛选：默认「不限」（空数组），仅在 identity_type='parttime' 时由 UI 设置并下发到 BOSS
    parttime_payment: [],
    parttime_time: [],
    target_count: 30,
    daily_limit: 50,
    quota_warn_threshold: 40,
    llm: {
      protocol: 'openai',
      baseUrl: '',
      encryptedApiKey: '',
      model: '',
      // 注意：encryptedApiKey 留空，运行时由 apiKeyPlain 加密填入
      supportsVision: true,
      temperature: 0.7,
      maxTokens: 800,
      timeoutMs: 30000,
      customHeaders: {},
      customBodyTemplate: undefined,
    },
    template_mode: 'default',
    opening_template: '',
    updatedAt: Date.now(),
  };
}

function defaultResume(): ResumeRecord {
  return {
    id: 'active',
    raw_text: '',
    name: undefined,
    education: undefined,
    skills: undefined,
    experience_years: undefined,
    highlights: undefined,
    summary: '',
    updatedAt: Date.now(),
  };
}

interface OptionsState {
  loaded: boolean;
  saving: boolean;
  lastSavedAt: number | null;
  config: ConfigRecord;
  resume: ResumeRecord;
  apiKeyPlain: string; // 明文，仅内存；保存时加密
  load: () => Promise<void>;
  patchConfig: (p: Partial<ConfigRecord>) => void;
  patchLlm: (p: Partial<LLMConfig>) => void;
  setApiKeyPlain: (k: string) => void;
  patchResume: (p: Partial<ResumeRecord>) => void;
  save: () => Promise<{ ok: boolean; error?: string }>;
  /**
   * 2026-08-24 新增：单独持久化 opening_instruction（AI 自定义提示词）。
   *
   * 背景：该字段原依赖底部"保存全部配置"按钮落盘，用户填完不点保存就开始任务 → 运行时读到旧配置
   * → prompt-manager 守卫跳过注入 → 自定义提示词完全失效。
   * 此方法只动 opening_instruction 字段、保留其他字段（包括未保存的 API Key 明文），无副作用。
   */
  saveOpeningInstruction: (value: string) => Promise<void>;
}

export const useOptionsStore = create<OptionsState>((set, get) => ({
  loaded: false,
  saving: false,
  lastSavedAt: null,
  config: defaultConfig(),
  resume: defaultResume(),
  apiKeyPlain: '',

  async load() {
    // 优先从 chrome.storage.local 读取（options 页与 CS/SW 共享），fallback IndexedDB
    let cfg: ConfigRecord | undefined;
    let res: ResumeRecord | undefined;
    try {
      [cfg, res] = await Promise.all([loadConfigFromChromeStorage(), loadResumeFromChromeStorage()]);
    } catch {
      cfg = undefined;
      res = undefined;
    }
    // chrome.storage 没有则回退 IndexedDB（兼容旧数据）
    if (!cfg) cfg = await configRepo.get('default');
    if (!res) res = await resumeRepo.get('active');

    // 合并默认值：旧数据可能缺少新字段，必须兜底，否则 UI 组件收到 undefined 会白屏。
    const base = defaultConfig();
    const mergedCfg: ConfigRecord = cfg
      ? {
          ...base,
          ...cfg,
          llm: { ...base.llm, ...cfg.llm },
          // 字段一旦被旧数据覆盖成 undefined，重新兜底
          job_keywords: cfg.job_keywords ?? base.job_keywords,
          blocked_keywords: cfg.blocked_keywords ?? base.blocked_keywords,
          salary_ranges: cfg.salary_ranges ?? base.salary_ranges,
          education: cfg.education ?? base.education,
          cities: cfg.cities ?? base.cities,
          boss_active_filter: cfg.boss_active_filter ?? base.boss_active_filter,
          // 兼职模式新字段：旧数据可能没有，统一兜底为「不限」（空数组）
          parttime_payment: cfg.parttime_payment ?? base.parttime_payment,
          parttime_time: cfg.parttime_time ?? base.parttime_time,
        }
      : base;
    // 解密已存的 API Key 到明文（供编辑）；解密失败则留空，不阻断加载
    let plain = '';
    if (mergedCfg.llm.encryptedApiKey) {
      try {
        plain = await decrypt(mergedCfg.llm.encryptedApiKey);
      } catch {
        plain = '';
      }
    }
    set({ config: mergedCfg, resume: res ?? defaultResume(), apiKeyPlain: plain, loaded: true });
  },

  patchConfig(p) {
    set((s) => ({ config: { ...s.config, ...p } }));
  },
  patchLlm(p) {
    set((s) => ({ config: { ...s.config, llm: { ...s.config.llm, ...p } } }));
  },
  setApiKeyPlain(k) {
    set({ apiKeyPlain: k });
  },
  patchResume(p) {
    set((s) => ({ resume: { ...s.resume, ...p } }));
  },

  async save() {
    set({ saving: true });
    try {
      const s = get();
      const cfg = { ...s.config };
      // API Key：明文非空则重新加密；为空则保留原密文（避免误清空）
      if (s.apiKeyPlain.trim()) {
        cfg.llm = { ...cfg.llm, encryptedApiKey: await encrypt(s.apiKeyPlain.trim()) };
      }
      cfg.updatedAt = Date.now();
      const resume = { ...s.resume, updatedAt: Date.now() };

      // 1. 写入 IndexedDB（本页回显用）
      await configRepo.save(cfg);
      await resumeRepo.save(resume);

      // 2. 写入 chrome.storage.local（供 Content Script / SW 读取）
      await saveConfigToChromeStorage(cfg);
      await saveResumeToChromeStorage(resume);

      set({ config: cfg, lastSavedAt: Date.now() });
      return { ok: true };
    } catch (e) {
      const msg = errMsg(e);
      return { ok: false, error: msg };
    } finally {
      set({ saving: false });
    }
  },

  /**
   * 单独持久化 opening_instruction（防抖 500ms 由 OpeningTab 触发）。
   *
   * 安全性：
   * 1. 只覆盖 opening_instruction，其他字段（包括 encryptedApiKey）原样保留
   * 2. 不动 apiKeyPlain，不会把未保存的明文 Key 误清空
   * 3. 失败仅 console.warn，不抛错中断 UI（下次手动 save() 仍可落盘）
   */
  async saveOpeningInstruction(value) {
    const s = get();
    // 用 trim 是为了：用户输入 "   " 这种纯空白不应被当作"已设置"
    const normalized = (value ?? '').trim();
    // 如果内存态值已是 normalized，没必要再写一次 chrome.storage
    if ((s.config.opening_instruction ?? '') === normalized) return;
    const cfg = { ...s.config, opening_instruction: normalized, updatedAt: Date.now() };
    set({ config: cfg });
    try {
      await saveConfigToChromeStorage(cfg);
      set({ lastSavedAt: Date.now() });
    } catch (e) {
      // 自动保存失败不能让用户察觉，否则会被误判为"插件坏了"
      // eslint-disable-next-line no-console
      console.warn('[options] auto-save opening_instruction failed:', e);
    }
  },
}));
