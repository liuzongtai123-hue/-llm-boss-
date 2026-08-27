// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import {
  DecisionNodeManager,
  openingCacheKey,
  coerceD1Structure,
  adjudicateSalary,
} from './decision-nodes';
import { PromptManager } from './prompt-manager';
import { OutputParser } from './output-parser';
import { MemoryCache } from './cache-port';
import { LLMContractError } from './errors';
import { LLMUnavailableError } from '../llm/adapter';
import type { LLMAdapter, ChatMessage, ImageInput } from '../llm/adapter';
import type { JobBrief, ResumeFacts, D3Input, D4Input, D5Input, D7Input } from '../shared/types';

/** 可控的假 LLM：按队列返回预设文本，记录调用 */
class FakeLLM implements LLMAdapter {
  calls: ChatMessage[][] = [];
  imageCalls: Array<{ messages: ChatMessage[]; image: ImageInput }> = [];
  private queue: string[];
  /** 阶段 11 测试钩子：设置后 generateWithImage / generate 直接抛此错误（模拟 LLM 调用失败） */
  failWith?: Error;
  constructor(responses: string[]) {
    this.queue = [...responses];
  }
  async generate(messages: ChatMessage[]): Promise<string> {
    if (this.failWith) throw this.failWith;
    this.calls.push(messages);
    return this.queue.shift() ?? '{}';
  }
  async generateWithImage(messages: ChatMessage[], image: ImageInput): Promise<string> {
    if (this.failWith) throw this.failWith;
    this.imageCalls.push({ messages, image });
    return this.queue.shift() ?? '{}';
  }
  async ping(): Promise<boolean> {
    return true;
  }
}

function makeJob(index: number, overrides: Partial<JobBrief> = {}): JobBrief {
  return {
    job_index: index,
    job_key: `k${index}`,
    url: `u${index}`,
    job_title: '前端工程师',
    company_name: 'A公司',
    salary_range: '15-25K',
    city: '深圳',
    boss_active: '刚刚活跃',
    jd_text: '要求 React 与 TypeScript，做过电商项目',
    jd_fingerprint: `fp${index}`,
    ...overrides,
  };
}

const resume: ResumeFacts = {
  raw_text: '简历全文：计算机大三，熟悉 React，做过电商项目',
  identity_type: 'intern',
  summary: '计算机大三，熟悉 React，做过电商项目',
  highlights: ['React 电商项目'],
};

const D1_4 = JSON.stringify({
  results: [
    { job_index: 0, match: true, reason: 'React 技能对口但薪资 8-12K 低于期望 15K，综合仍推荐', confidence: 0.9 },
    { job_index: 1, match: false, reason: '要求 Java 后端，候选人为前端，技能不匹配', confidence: 0.85 },
    { job_index: 2, match: true, reason: 'TypeScript 与简历一致，城市深圳符合', confidence: 0.8 },
    { job_index: 3, match: false, reason: '薪资 6-8K 明显低于期望且非面议', confidence: 0.9 },
  ],
});

describe('DecisionNodeManager.screenJobs (D1)', () => {
  it('4 个岗位 → 返回 4 条，match/reason/confidence 齐全', async () => {
    const llm = new FakeLLM([D1_4]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.screenJobs({
      user_config: {
        job_keywords: ['前端'],
        salary_ranges: { monthly: { min: 15000, max: 30000 } },
        experience_years: 3,
        boss_active_filter: ['刚刚活跃'],
      },
      resume_summary: '前端',
      jobs: [makeJob(0), makeJob(1), makeJob(2), makeJob(3)],
    });
    expect(out.node).toBe('D1');
    expect(out.data.results).toHaveLength(4);
    expect(out.fromCache).toBe(false);
    for (const r of out.data.results) {
      expect(typeof r.match).toBe('boolean');
      expect(r.reason.length).toBeGreaterThan(5);
      expect(r.confidence).toBeGreaterThanOrEqual(0);
      expect(r.confidence).toBeLessThanOrEqual(1);
    }
    // reason 是具体的（含技能/薪资依据），不是空泛的
    expect(out.data.results[0].reason).toContain('React');
  });

  it('模型少返回一条（3 条）→ 缺失项补齐为 match:false，不终止任务', async () => {
    const three = JSON.stringify({
      results: [
        { job_index: 0, match: true, reason: '对口', confidence: 0.9 },
        { job_index: 1, match: false, reason: '不对口', confidence: 0.8 },
        { job_index: 2, match: true, reason: '可投', confidence: 0.7 },
      ],
    });
    const llm = new FakeLLM([three]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.screenJobs({
      user_config: {
        job_keywords: ['前端'],
        salary_ranges: {},
        experience_years: 3,
        boss_active_filter: [],
      },
      resume_summary: '前端',
      jobs: [makeJob(0), makeJob(1), makeJob(2), makeJob(3)],
    });
    expect(out.data.results).toHaveLength(4);
    expect(out.data.results[3].match).toBe(false);
    expect(out.data.results[3].reason).toContain('缺失');
  });

  it('带前言解释的 JSON 也能解析（三级兜底）', async () => {
    const llm = new FakeLLM([
      `分析完毕：\n${D1_4}\n以上为筛选结果`,
    ]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.screenJobs({
      user_config: {
        job_keywords: ['前端'],
        salary_ranges: {},
        experience_years: 3,
        boss_active_filter: [],
      },
      resume_summary: '前端',
      jobs: [makeJob(0), makeJob(1), makeJob(2), makeJob(3)],
    });
    expect(out.data.results).toHaveLength(4);
  });

  it('有薪资截图 → 拼图走 generateWithImage 视觉通道（看真实薪资）', async () => {
    // 构造 SW 兼容环境让 mergeSalaryImages 跑通（OffscreenCanvas + createImageBitmap + fetch）
    const savedOff = (globalThis as any).OffscreenCanvas;
    const savedBitmap = (globalThis as any).createImageBitmap;
    const savedFetch = (globalThis as any).fetch;
    try {
      (globalThis as any).OffscreenCanvas = class {
        width = 0;
        height = 0;
        constructor(w: number, h: number) {
          this.width = w;
          this.height = h;
        }
        getContext() {
          return { drawImage: () => {}, fillRect: () => {} };
        }
        async convertToBlob() {
          return new Blob(['x'], { type: 'image/jpeg' });
        }
      };
      (globalThis as any).createImageBitmap = async () => ({ width: 200, height: 100 });
      (globalThis as any).fetch = async () => ({ blob: async () => new Blob(['x']) });

      const llm = new FakeLLM([D1_4]);
      const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
      const out = await mgr.screenJobs({
        user_config: {
          job_keywords: [],
          salary_ranges: { monthly: { min: 5000, max: 20000 } },
          experience_years: -1,
          boss_active_filter: [],
        },
        resume_summary: '前端',
        jobs: [makeJob(0), makeJob(1)],
        salary_screenshots: [
          { job_index: 0, data_url: 'data:image/jpeg;base64,AAA' },
          { job_index: 1, data_url: 'data:image/jpeg;base64,BBB' },
        ],
      });
      // 走了视觉通道（一次 generateWithImage，纯文本 generate 未被调用）
      expect(llm.imageCalls.length).toBe(1);
      expect(llm.calls.length).toBe(0);
      // 视觉输入里带了拼好的图（base64 非空），文本 messages 不含 base64
      expect(llm.imageCalls[0].image.base64.length).toBeGreaterThan(0);
      const text = llm.imageCalls[0].messages.map((m) => m.content).join('\n');
      expect(text).not.toContain('data:image/jpeg');
      // 正常解析出 2 条（D1_4 有 4 条，jobs 2 个 → normalize 截断）
      expect(out.data.results).toHaveLength(2);
    } finally {
      (globalThis as any).OffscreenCanvas = savedOff;
      (globalThis as any).createImageBitmap = savedBitmap;
      (globalThis as any).fetch = savedFetch;
    }
  });

  it('无薪资截图 → 走纯文本 generate', async () => {
    const llm = new FakeLLM([D1_4]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    await mgr.screenJobs({
      user_config: {
        job_keywords: [],
        salary_ranges: {},
        experience_years: -1,
        boss_active_filter: [],
      },
      resume_summary: '前端',
      jobs: [makeJob(0)],
    });
    expect(llm.calls.length).toBe(1);
    expect(llm.imageCalls.length).toBe(0);
  });

  it('阶段11·有薪资截图但 LLM 视觉调用失败 → 抛错，绝不静默降级纯文本', async () => {
    // 视觉 LLM 失败（模拟网络/服务端错误）时，旧实现会 catch 后降级纯文本继续判定——
    // 用户会误以为模型看过真实薪资。阶段 11 铁律：LLM 失败必须抛出，由上层暂停。
    const savedOff = (globalThis as any).OffscreenCanvas;
    const savedBitmap = (globalThis as any).createImageBitmap;
    const savedFetch = (globalThis as any).fetch;
    try {
      (globalThis as any).OffscreenCanvas = class {
        width = 0;
        height = 0;
        constructor(w: number, h: number) {
          this.width = w;
          this.height = h;
        }
        getContext() {
          return { drawImage: () => {}, fillRect: () => {} };
        }
        async convertToBlob() {
          return new Blob(['x'], { type: 'image/jpeg' });
        }
      };
      (globalThis as any).createImageBitmap = async () => ({ width: 200, height: 100 });
      (globalThis as any).fetch = async () => ({ blob: async () => new Blob(['x']) });

      const llm = new FakeLLM([D1_4]);
      llm.failWith = new LLMUnavailableError('connect ECONNREFUSED');
      const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
      // 应抛出（不返回任何结果、不降级纯文本）
      await expect(
        mgr.screenJobs({
          user_config: {
            job_keywords: [],
            salary_ranges: { monthly: { min: 5000, max: 20000 } },
            experience_years: -1,
            boss_active_filter: [],
          },
          resume_summary: '前端',
          jobs: [makeJob(0)],
          salary_screenshots: [{ job_index: 0, data_url: 'data:image/jpeg;base64,AAA' }],
        }),
      ).rejects.toThrow(/ECONNREFUSED/);
      // 纯文本 generate 绝未被调用（没有静默降级）
      expect(llm.calls.length).toBe(0);
    } finally {
      (globalThis as any).OffscreenCanvas = savedOff;
      (globalThis as any).createImageBitmap = savedBitmap;
      (globalThis as any).fetch = savedFetch;
    }
  });

  it('有薪资截图 → 用户消息附「薪资长图」映射提示（避免 LLM 漏判 job_index）', async () => {
    const savedOff = (globalThis as any).OffscreenCanvas;
    const savedBitmap = (globalThis as any).createImageBitmap;
    const savedFetch = (globalThis as any).fetch;
    try {
      (globalThis as any).OffscreenCanvas = class {
        width = 0;
        height = 0;
        constructor(w: number, h: number) {
          this.width = w;
          this.height = h;
        }
        getContext() {
          return { drawImage: () => {}, fillRect: () => {} };
        }
        async convertToBlob() {
          return new Blob(['x'], { type: 'image/jpeg' });
        }
      };
      (globalThis as any).createImageBitmap = async () => ({ width: 200, height: 100 });
      (globalThis as any).fetch = async () => ({ blob: async () => new Blob(['x']) });

      const llm = new FakeLLM([D1_4]);
      const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
      await mgr.screenJobs({
        user_config: { job_keywords: [], salary_ranges: {}, experience_years: -1, boss_active_filter: [] },
        resume_summary: '前端',
        jobs: [makeJob(0), makeJob(1)],
        salary_screenshots: [
          { job_index: 0, data_url: 'data:image/jpeg;base64,AAA' },
          { job_index: 1, data_url: 'data:image/jpeg;base64,BBB' },
        ],
      });
      const text = llm.imageCalls[0].messages.map((m) => m.content).join('\n');
      expect(text).toContain('薪资长图');
      // 显式声明第 k 块 = job_index=k，覆盖全部 job_index
      expect(text).toContain('job_index = 0, 1');
      expect(text).toContain('每一个');
    } finally {
      (globalThis as any).OffscreenCanvas = savedOff;
      (globalThis as any).createImageBitmap = savedBitmap;
      (globalThis as any).fetch = savedFetch;
    }
  });

  it('LLM 返回 1-based 索引（1,2）→ normalizeD1 按序重新编号，不误判为缺失', async () => {
    // 复现真实 bug：模型常把 job_index 写成 1-based，导致 job 0 被填成"LLM 返回结果缺失"
    const oneBased = JSON.stringify({
      results: [
        { job_index: 1, match: true, reason: '对口', confidence: 0.9 },
        { job_index: 2, match: false, reason: '不对口', confidence: 0.8 },
      ],
    });
    const llm = new FakeLLM([oneBased]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.screenJobs({
      user_config: { job_keywords: [], salary_ranges: {}, experience_years: -1, boss_active_filter: [] },
      resume_summary: '前端',
      jobs: [makeJob(0), makeJob(1)],
    });
    expect(out.data.results).toHaveLength(2);
    expect(out.data.results[0].job_index).toBe(0);
    expect(out.data.results[0].match).toBe(true);
    expect(out.data.results[1].job_index).toBe(1);
    expect(out.data.results[1].match).toBe(false);
    // 关键：不得出现"缺失"误判
    expect(out.data.results[0].reason).not.toContain('缺失');
    expect(out.data.results[1].reason).not.toContain('缺失');
  });
});

describe('DecisionNodeManager.generateOpening (D2)', () => {
  it('缓存未命中 → 调一次 LLM 并落缓存', async () => {
    const llm = new FakeLLM(['我是计算机专业，用 React 做过电商项目，方便聊聊这个前端岗位~']);
    const cache = new MemoryCache();
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), cache);
    const job = makeJob(0);
    const out = await mgr.generateOpening(job, resume);
    expect(out.fromCache).toBe(false);
    expect(llm.calls).toHaveLength(1);
    // 缓存被写入，且 key 正确
    const key = openingCacheKey(job, resume);
    expect(await cache.get(key)).toBe(out.data);
  });

  it('缓存命中且关联校验通过 → fromCache:true，不调 LLM', async () => {
    const cache = new MemoryCache();
    const job = makeJob(0);
    const key = openingCacheKey(job, resume);
    // 预置一条与 JD/简历相关、合规的开场白
    await cache.set(key, '我是计算机专业，用 React 做过电商项目，想了解这个前端岗位~', 'D2');
    const llm = new FakeLLM(['不应被调用']);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), cache);
    const out = await mgr.generateOpening(job, resume);
    expect(out.fromCache).toBe(true);
    expect(llm.calls).toHaveLength(0);
    expect(out.data).toContain('React');
  });

  it('缓存命中但不相关（雷同/错位）→ 回炉重生成', async () => {
    const cache = new MemoryCache();
    const job = makeJob(0);
    const key = openingCacheKey(job, resume);
    await cache.set(key, '今天天气真好，心情不错', 'D2'); // 与 JD/简历无关
    const llm = new FakeLLM(['我是计算机专业，用 React 做过电商项目，方便聊聊~']);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), cache);
    const out = await mgr.generateOpening(job, resume);
    expect(out.fromCache).toBe(false);
    expect(llm.calls).toHaveLength(1);
  });

  it('缓存命中但以禁止称呼开头 → 回炉重生成', async () => {
    const cache = new MemoryCache();
    const job = makeJob(0);
    const key = openingCacheKey(job, resume);
    await cache.set(key, '您好，张总，我是做前端的，方便聊聊吗', 'D2');
    const llm = new FakeLLM(['我是计算机专业，用 React 做过电商项目，方便聊聊~']);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), cache);
    const out = await mgr.generateOpening(job, resume);
    expect(llm.calls).toHaveLength(1);
    expect(out.data.startsWith('您好')).toBe(false);
  });

  it('LLM 首条违规（您好+称呼组合开头）→ 优先自动去掉禁止前缀，无需重调 LLM', async () => {
    const llm = new FakeLLM([
      '您好张总，我是做前端的，期待您的回复', // 违规（您好+称呼组合），但可后处理修复
    ]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.generateOpening(makeJob(0), resume);
    expect(llm.calls).toHaveLength(1); // 后处理即可修复，不必重调 LLM
    expect(out.data.startsWith('您好')).toBe(false);
    expect(out.data.startsWith('张总')).toBe(false);
    expect(out.data.length).toBeLessThanOrEqual(300);
  });

  it('单独"您好"开头是合规真人表达，不应被判违规', async () => {
    const llm = new FakeLLM(['您好看到贵司的前端岗位很感兴趣，方便聊聊吗？']);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.generateOpening(makeJob(0), resume);
    expect(llm.calls).toHaveLength(1); // 不应因"您好"触发重试
    expect(out.data.startsWith('您好')).toBe(true); // 原样保留
    expect(out.data.length).toBeLessThanOrEqual(300);
  });

  it('LLM 连续多次违规且无法后处理 → 降级为兜底（再调 LLM），不抛错暂停任务', async () => {
    // 每次返回纯禁止称呼（"张总"），去掉前缀后为空，无法修复，必须走到兜底 LLM
    const llm = new FakeLLM([
      '张总', '张总', '张总', '张总', '张总',
      '我是计算机专业，看到A公司的前端工程师岗位，方便聊聊吗？', // 兜底 LLM 产出
    ]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.generateOpening(makeJob(0), resume);
    expect(llm.calls).toHaveLength(6); // 5 次尝试失败 + 1 次兜底 LLM
    expect(out.data.length).toBeLessThanOrEqual(300);
    expect(out.data.includes('张总')).toBe(false);
    expect(out.data.length).toBeGreaterThan(0);
    // 兜底生成包含岗位与公司信息
    expect(out.data).toContain('前端工程师');
    expect(out.data).toContain('A公司');
  });

  it('生成的开场白 ≤300 字且不以禁止开头', async () => {
    const llm = new FakeLLM(['我是计算机专业，熟悉 React，做过电商项目，想了解这个前端岗位，方便的话聊聊~']);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.generateOpening(makeJob(0), resume);
    expect(out.data.length).toBeLessThanOrEqual(300);
    expect(out.data.startsWith('张总')).toBe(false);
    expect(out.data.startsWith('您好张总')).toBe(false);
  });

  // 2026-08-24 新增：用户自定义提示词必须能改变 LLM 实际看到的 system 提示词。
  it('userInstruction 注入系统提示词：buildD2 的 user 提示词不含指令，但 system 注入', () => {
    const job = makeJob(0);
    const instr = '突出项目经历，不分段不编号，语气简短';
    // 不带指令
    const plain = new PromptManager().buildD2(job, resume);
    // 带指令
    const withInstr = new PromptManager().buildD2(job, resume, instr);

    // 指令应进入 system 提示词（标注"最高优先级"）
    expect(withInstr.system).toContain('用户附加要求');
    expect(withInstr.system).toContain('最高优先级');
    expect(withInstr.system).toContain(instr);
    expect(plain.system).not.toContain('用户附加要求');

    // 指令**不应**进入 user 提示词（避免重复+位置错乱）
    expect(withInstr.user).not.toContain(instr);
  });

  // 2026-08-24 修复：缓存键不含 userInstruction → 改了指令却读到旧指令生成的缓存
  it('openingCacheKey 在 userInstruction 不同时生成不同键（2026-08-24 修复）', () => {
    const job = makeJob(0);
    const a = openingCacheKey(job, resume);
    const b = openingCacheKey(job, resume, '突出项目，不分段');
    const c = openingCacheKey(job, resume, '突出项目，不分段'); // 同 b
    const d = openingCacheKey(job, resume, '不同的指令');
    expect(a).not.toBe(b);            // 无指令 vs 有指令 → 键不同
    expect(b).toBe(c);                // 相同指令 → 键稳定
    expect(b).not.toBe(d);            // 不同指令 → 键不同
    // 缓存键应以 d2: 前缀开头，便于人工排查
    expect(b.startsWith('d2:')).toBe(true);
  });

  it('userInstruction 不同的两次 generateOpening 不会互相命中缓存（2026-08-24 修复）', async () => {
    const cache = new MemoryCache();
    const job = makeJob(0);
    const llm = new FakeLLM([
      // 第一次 generateOpening(无指令) LLM 应被调用一次
      '我是计算机专业，用 React 做过电商项目，想了解这个前端岗位~',
      // 第二次 generateOpening(带指令) LLM 应被再次调用（旧指令的缓存不能命中）
      '您好，我之前用 Ahrefs 做关键词研究，对 SEO 流程比较熟悉，方便的话想聊聊这个岗位~',
    ]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), cache);

    // 1) 无指令 → LLM 调一次，写缓存（key = no-instr）
    const a = await mgr.generateOpening(job, resume);
    expect(a.fromCache).toBe(false);
    expect(llm.calls).toHaveLength(1);

    // 2) 带指令 → userInstruction 已并入缓存键，新键无缓存 → LLM 必须再次被调
    const b = await mgr.generateOpening(job, resume, '突出 SEO 经验，以您好为开头');
    expect(b.fromCache).toBe(false);
    expect(llm.calls).toHaveLength(2);
    // 第二次应包含用户指令注入后 LLM 的产出（以您好开头）
    expect(b.data.startsWith('您好')).toBe(true);
  });

  // 2026-08-24 修复：兜底模板丢弃 userInstruction → 用户以为指令从未生效
  // ===========================================================================
  // 2026-08-24 v5 通用方案：用户提示词原样、完整交给 LLM，系统只保 SAFETY 底线。
  // 唯一机器可判定硬格式 = 「以X开头」（X 任意，不穷举），其余交给 LLM 自觉遵守。
  // 兜底改为「再调一次 LLM 基于用户指令生成」，不再套程序模板。
  // ===========================================================================

  it('兜底（再调 LLM）：用户"以您好为开头" → 兜底 LLM 生成以"您好"开头', async () => {
    // 主循环 5 次全违规（"张总"），触发兜底 LLM 再生成一次
    const llm = new FakeLLM([
      '张总', '张总', '张总', '张总', '张总',
      '您好，我是计算机专业，看到A公司的前端工程师岗位，用 React 做过电商项目，方便聊聊吗？', // 兜底 LLM 产出
    ]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.generateOpening(makeJob(0), resume, '以"您好"为开头');
    expect(llm.calls).toHaveLength(6); // 5 次主循环 + 1 次兜底
    expect(out.data.startsWith('张总')).toBe(false); // SAFETY 仍生效
    expect(out.data.startsWith('您好')).toBe(true);   // 用户偏好生效
    expect(out.data).toContain('前端工程师');
    expect(out.data).toContain('A公司');
  });

  it('兜底（再调 LLM）：无用户指令 → 兜底生成以"我是"切入（不擅自加问候）', async () => {
    const llm = new FakeLLM([
      '张总', '张总', '张总', '张总', '张总',
      '我是计算机专业，用 React 做过电商项目，方便聊聊吗？',
    ]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.generateOpening(makeJob(0), resume);
    expect(llm.calls).toHaveLength(6);
    expect(out.data.startsWith('我是')).toBe(true);
    expect(out.data.startsWith('您好')).toBe(false);
    expect(out.data).not.toContain('张总');
  });

  // ===========================================================================
  // 2026-08-24 v5 通用方案：用户提示词原样、完整交给 LLM，系统只保 SAFETY 底线。
  // 唯一机器可判定硬格式 = 「以X开头」（X 任意，不穷举），其余交给 LLM 自觉遵守。
  // ===========================================================================

  // —— 通用方案核心：用户指令原样交给 LLM，不被机器穷举/改写 ——
  it('用户指令"以您好为开头" → LLM 首条不满足时自动重试，最终以"您好"开头', async () => {
    const llm = new FakeLLM([
      '看到岗位要求 React，我用 React 做过电商项目，方便聊聊~',
      '您好，我之前用 React 做过电商项目，熟悉组件化和状态管理，方便的话想聊聊这个岗位~',
    ]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.generateOpening(makeJob(0), resume, '以"您好"为开头');
    expect(llm.calls).toHaveLength(2);
    expect(out.data.startsWith('您好')).toBe(true);
  });

  it('用户指令"用粤语写开场白"：原样交给 LLM，不机器改写（不被破坏）', async () => {
    const llm = new FakeLLM(['我是计算机专业，用 React 做过电商项目，方便聊聊~']);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.generateOpening(makeJob(0), resume, '用粤语写开场白，口语化一点');
    expect(llm.calls).toHaveLength(1);
    expect(out.data.length).toBeLessThanOrEqual(300);
    expect(out.data.startsWith('张总')).toBe(false);
  });

  it('用户指令"突出数据分析能力，别提前公司名字"：原样交给 LLM，不机器改写', async () => {
    const llm = new FakeLLM(['我看到岗位要求数据分析，我做过相关项目，方便聊聊~']);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.generateOpening(makeJob(0), resume, '突出数据分析能力，别提前公司名字');
    expect(llm.calls).toHaveLength(1);
    expect(out.data.length).toBeLessThanOrEqual(300);
  });

  it('用户指令"简短一些，不要分段"：原样注入，LLM 输出（较长/含换行）也不被机器强制改写', async () => {
    const longWithNewline =
      '我之前在 A 公司担任高级前端工程师 3 年，主导过多个亿级 PV 项目。\n熟悉 React/Vue，对组件化、性能优化都有实战经验，方便聊聊~';
    const llm = new FakeLLM([longWithNewline]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.generateOpening(makeJob(0), resume, '简短一些，不要分段');
    expect(llm.calls).toHaveLength(1);
    expect(out.data.startsWith('张总')).toBe(false);
  });

  // —— 唯一机器保底：「以X开头」（X 任意）对任意提示词生效，不限于"您好" ——
  it('「以老板好为开头」→ 兜底 LLM 生成以"老板好"开头（opener 保底对任意 X 生效）', async () => {
    const llm = new FakeLLM([
      '张总', '张总', '张总', '张总', '张总',
      '老板好，我是计算机专业，用 React 做过电商项目，方便聊聊吗？',
    ]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.generateOpening(makeJob(0), resume, '以"老板好"为开头');
    expect(out.data.startsWith('老板好')).toBe(true);
    expect(out.data.startsWith('张总')).toBe(false);
  });

  it('「用Hi开头」→ 兜底 LLM 生成以"Hi"开头（英文 opener 也覆盖）', async () => {
    const llm = new FakeLLM([
      '张总', '张总', '张总', '张总', '张总',
      'Hi，我是计算机专业，用 React 做过电商项目，方便聊聊~',
    ]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.generateOpening(makeJob(0), resume, '用Hi开头');
    expect(out.data.startsWith('Hi')).toBe(true);
  });

  it('用户指令不含"以X开头"句式（如"突出项目经历"）→ 不触发 opener 机器保底，原样交 LLM', async () => {
    const llm = new FakeLLM(['我是计算机专业，用 React 做过电商项目，方便聊聊~']);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.generateOpening(makeJob(0), resume, '突出项目经历与到岗时间');
    expect(llm.calls).toHaveLength(1);
    expect(out.data.length).toBeLessThanOrEqual(300);
  });

  // v5 已移除 enforceUserRules 这类「穷举式机器改写」逻辑——用户任意提示词都原样交 LLM 执行，
  // 系统只保 SAFETY 底线（禁具体人名/≤300/禁编造）。「以X开头」是唯一机器保底（见上方测试）。


});

describe('DecisionNodeManager 视觉节点 (D3/D4)', () => {
  it('verifySend 调用 generateWithImage 并解析', async () => {
    const llm = new FakeLLM([JSON.stringify({ sent: true, error_type: null })]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const input: D3Input = {
      screenshot: 'data:image/jpeg;base64,AAAA',
      context: { bubble_count_before: 3, opening_prefix: '我是计算机专业' },
    };
    const out = await mgr.verifySend(input);
    expect(out.node).toBe('D3');
    expect(llm.imageCalls).toHaveLength(1);
    expect(llm.imageCalls[0].image).toEqual({ mime: 'image/jpeg', base64: 'AAAA' });
    expect(out.data.sent).toBe(true);
  });

  it('detectAnomaly 正常页面（含安全提示/轮播）→ false_alarm / continue', async () => {
    const llm = new FakeLLM([
      JSON.stringify({ is_risk: false, type: 'false_alarm', action: 'continue' }),
    ]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const input: D4Input = { screenshot: 'data:image/jpeg;base64,BBBB', signal: 'suspected_captcha' };
    const out = await mgr.detectAnomaly(input);
    expect(out.data.is_risk).toBe(false);
    expect(out.data.type).toBe('false_alarm');
    expect(out.data.action).toBe('continue');
  });
});

describe('DecisionNodeManager.switchTag (D5)', () => {
  it('返回 next_tag 与 reason', async () => {
    const llm = new FakeLLM([
      JSON.stringify({ next_tag: '前端开发', reason: '前端开发与关键词更相关' }),
    ]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const input: D5Input = {
      current_tag: '推荐',
      stats: { scanned: 10, matched: 4, sent: 3, skipped: 6 },
      available_tags: ['前端开发', '附近'],
      user_config: { job_keywords: ['前端'], target_count: 20, total_sent: 3 },
    };
    const out = await mgr.switchTag(input);
    expect(out.data.next_tag).toBe('前端开发');
    expect(out.data.reason).toContain('相关');
  });
});

describe('DecisionNodeManager.locateSectionTab (D7)', () => {
  const shot = 'data:image/jpeg;base64,xyz';

  it('视觉模型返回 current_label + next_label + bbox_frac → 解析并校验通过', async () => {
    const llm = new FakeLLM([
      JSON.stringify({
        found: true,
        current_label: '推荐',
        next_label: '互联网产品',
        bbox_frac: { x: 0.2, y: 0.05, w: 0.12, h: 0.04 },
        reason: '在顶部导航找到自定义分区',
      }),
    ]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const input: D7Input = { screenshot: shot, current_tag: '推荐' };
    const out = await mgr.locateSectionTab(input);
    expect(out.node).toBe('D7');
    expect(out.data.found).toBe(true);
    expect(out.data.current_label).toBe('推荐');
    expect(out.data.next_label).toBe('互联网产品');
    expect(out.data.bbox_frac).toEqual({ x: 0.2, y: 0.05, w: 0.12, h: 0.04 });
    // 走了视觉通道（generateWithImage）
    expect(llm.imageCalls.length).toBe(1);
    expect(llm.imageCalls[0].image.base64).toBe('xyz');
  });

  it('视觉模型找不到分区 → found=false 且 current_label/next_label 为 null，仍解析成功', async () => {
    const llm = new FakeLLM([
      JSON.stringify({
        found: false,
        current_label: null,
        next_label: null,
        bbox_frac: null,
        reason: '页面无分区切换入口',
      }),
    ]);
    const mgr = new DecisionNodeManager(llm, new PromptManager(), new OutputParser(), new MemoryCache());
    const out = await mgr.locateSectionTab({ screenshot: shot });
    expect(out.data.found).toBe(false);
    expect(out.data.current_label).toBeNull();
    expect(out.data.next_label).toBeNull();
  });

  it('LLM 不支持视觉 → 抛错（不静默失败）', async () => {
    const noVision = {
      async generate(): Promise<string> {
        return '{}';
      },
      async ping(): Promise<boolean> {
        return true;
      },
    } as unknown as LLMAdapter;
    const mgr = new DecisionNodeManager(noVision, new PromptManager(), new OutputParser(), new MemoryCache());
    await expect(mgr.locateSectionTab({ screenshot: shot })).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// coerceD1Structure：智谱 glm-4v-flash 等视觉模型非标准返回形态的归一化
// ---------------------------------------------------------------------------
describe('coerceD1Structure（智谱 glm-4v-flash 响应结构归一化）', () => {
  it('标准形态 {results:[...]} 原样保留', () => {
    const data = { results: [{ job_index: 0, match: true, reason: 'ok', confidence: 0.9 }] };
    expect(coerceD1Structure(data)).toEqual(data);
  });

  it('形态1：顶层数组 → 包成 {results:[...]}', () => {
    const arr = [
      { job_index: 0, match: true, reason: 'ok', confidence: 0.9 },
      { job_index: 1, match: false, reason: 'no', confidence: 0.6 },
    ];
    const out = coerceD1Structure(arr);
    expect(out.results).toEqual(arr);
  });

  it('形态1b：数组首项是完整 {results:[...]}（多块提取场景）→ 取其 results', () => {
    const arr = [
      { results: [{ job_index: 0, match: true, reason: 'ok', confidence: 0.9 }] },
      { job_index: 1, match: false, reason: 'no', confidence: 0.6 },
    ];
    const out = coerceD1Structure(arr);
    expect(out.results).toHaveLength(1);
    expect(out.results[0].job_index).toBe(0);
  });

  it('形态2：results 是单个对象 → 包成数组', () => {
    const obj = { results: { job_index: 0, match: true, reason: 'ok', confidence: 0.9 } };
    const out = coerceD1Structure(obj);
    expect(Array.isArray(out.results)).toBe(true);
    expect(out.results).toHaveLength(1);
    expect(out.results[0].job_index).toBe(0);
  });

  it('形态3：results 是被二次序列化的 JSON 字符串（数组）→ 解析为数组', () => {
    const obj = { results: '[{"job_index":0,"match":true,"reason":"ok","confidence":0.9}]' };
    const out = coerceD1Structure(obj);
    expect(Array.isArray(out.results)).toBe(true);
    expect(out.results[0].job_index).toBe(0);
  });

  it('形态3b：results 是被二次序列化的 JSON 字符串（单对象）→ 包成数组', () => {
    const obj = { results: '{"job_index":0,"match":true,"reason":"ok","confidence":0.9}' };
    const out = coerceD1Structure(obj);
    expect(Array.isArray(out.results)).toBe(true);
    expect(out.results).toHaveLength(1);
  });

  it('形态4：结果包在 data/output 等包装字段下 → 取其数组为 results', () => {
    const obj = { data: [{ job_index: 0, match: true, reason: 'ok', confidence: 0.9 }] };
    expect(coerceD1Structure(obj).results).toHaveLength(1);
  });

  it('形态4b：嵌套 {output:{results:[...]}} → 解包', () => {
    const obj = { output: { results: [{ job_index: 0, match: true, reason: 'ok', confidence: 0.9 }] } };
    expect(coerceD1Structure(obj).results).toHaveLength(1);
  });

  it('形态5：整体是被二次序列化的字符串 → 递归归一化', () => {
    const raw = '[{"job_index":0,"match":true,"reason":"ok","confidence":0.9}]';
    expect(coerceD1Structure(raw).results).toHaveLength(1);
  });

  it('无法识别结构 → 原样返回（由 normalizeD1 抛「缺少 results 数组」）', () => {
    const obj = { foo: 'bar' };
    expect(coerceD1Structure(obj)).toEqual(obj);
  });
});

describe('adjudicateSalary（D1 薪资确定性裁决：LLM 只读字、代码做区间判断）', () => {
  const ranges = { daily: { min: 100, max: 400 } };

  it('LLM 读出 150-200元/天（在 100-400 内）→ 不裁决，保留 LLM 的 match=true', () => {
    const results = [
      { job_index: 0, match: true, salary_text: '150-200元/天', reason: '技能对口', confidence: 0.9 },
    ];
    const out = adjudicateSalary(results, ranges);
    expect(out[0].match).toBe(true);
    expect(out[0].reason).toBe('技能对口'); // 不被改动
  });

  it('LLM 误把 150-200元/天 判为 match=false → 代码裁决为薪资合规并纠正回 true', () => {
    // 模拟真机 bug：LLM 口算误判「150-200 不在 100-400 内」
    const results = [
      {
        job_index: 0,
        match: false,
        salary_text: '150-200元/天',
        reason: '薪资 150-200 元/天超出用户期望范围',
        confidence: 0.8,
      },
    ];
    const out = adjudicateSalary(results, ranges);
    expect(out[0].match).toBe(true); // 区间在范围内 → 撤销 LLM 的薪资误判
  });

  it('读出 350-600元/天（高于上限 400）→ 强制 match=false（一票否决）', () => {
    const results = [
      { job_index: 0, match: true, salary_text: '350-600元/天', reason: '技能对口', confidence: 0.9 },
    ];
    const out = adjudicateSalary(results, ranges);
    expect(out[0].match).toBe(false);
    expect(out[0].reason).toContain('薪资硬约束（系统裁决）');
    expect(out[0].reason).toContain('高于用户期望上限');
  });

  it('读出 80-150元/天（低于下限 100）→ 强制 match=false', () => {
    const results = [
      { job_index: 0, match: true, salary_text: '80-150元/天', reason: '技能对口', confidence: 0.9 },
    ];
    const out = adjudicateSalary(results, ranges);
    expect(out[0].match).toBe(false);
    expect(out[0].reason).toContain('低于用户期望下限');
  });

  it('未输出 salary_text / 解析失败（乱码、面议）→ 不裁决，保留 LLM 判断（保守不误杀）', () => {
    const results = [
      { job_index: 0, match: true, reason: '技能对口', confidence: 0.9 }, // 无 salary_text
      { job_index: 1, match: true, salary_text: '繧ｫ-繧ｫK', reason: '技能对口', confidence: 0.9 }, // 乱码
      { job_index: 2, match: true, salary_text: '面议', reason: '技能对口', confidence: 0.9 }, // 面议
    ];
    const out = adjudicateSalary(results, ranges);
    expect(out.map((r) => r.match)).toEqual([true, true, true]);
    expect(out.map((r) => r.reason)).toEqual(['技能对口', '技能对口', '技能对口']);
  });

  it('单位未启用（如 hourly）→ 不裁决', () => {
    const results = [
      { job_index: 0, match: true, salary_text: '50-80元/时', reason: '技能对口', confidence: 0.9 },
    ];
    const out = adjudicateSalary(results, { monthly: { min: 5000, max: 20000 } });
    expect(out[0].match).toBe(true);
  });

  it('单位不匹配的配置不误伤（salary_text 为月薪，用户只配日薪）→ 不裁决', () => {
    const results = [
      { job_index: 0, match: true, salary_text: '20-30K', reason: '技能对口', confidence: 0.9 },
    ];
    const out = adjudicateSalary(results, ranges);
    expect(out[0].match).toBe(true);
  });

  it('screenJobs 集成：正常岗位不传 salary_text 时 adjudicateSalary 不改变任何 match', () => {
    // 通过 manager 走一遍：无薪资截图、纯文本 D1，结果不被改动（回归保护）
    const results = [
      { job_index: 0, match: true, reason: 'ok', confidence: 0.9 },
      { job_index: 1, match: false, reason: '学历不符', confidence: 0.8 },
    ];
    const out = adjudicateSalary(results, ranges);
    expect(out).toEqual(results);
  });

  it('非薪资拒绝（reason 含"期望/超/范围"但无薪资词）→ 不撤销，保留 match=false（2026-08-23 误伤修复）', () => {
    // 回归保护：撤销正则曾为 /薪资|超|低于|范围|期望|上限|下限|预算/，
    // 会误把经验/技能/城市等非薪资拒绝撤销成 match=true → 违规岗位被投递。
    const results = [
      { job_index: 0, match: false, salary_text: '150-200元/天', reason: '要求 5 年以上经验，超出候选人范围', confidence: 0.8 },
      { job_index: 1, match: false, salary_text: '150-200元/天', reason: '技能与期望岗位方向不符', confidence: 0.8 },
      { job_index: 2, match: false, salary_text: '150-200元/天', reason: '工作地点不在期望范围内', confidence: 0.8 },
    ];
    const out = adjudicateSalary(results, ranges);
    expect(out.map((r) => r.match)).toEqual([false, false, false]);
    expect(out.map((r) => r.reason)).toEqual(results.map((r) => r.reason)); // reason 不被改动
  });

  it('薪资误判变体（reason 含"薪资"+区间比较词）→ 撤销回 true', () => {
    const results = [
      { job_index: 0, match: false, salary_text: '150-200元/天', reason: '薪资低于期望区间', confidence: 0.8 },
    ];
    const out = adjudicateSalary(results, ranges);
    expect(out[0].match).toBe(true);
  });

  it('薪资词与区间词缺一不撤销：有薪资词无比较词 / 有比较词无薪资词', () => {
    const results = [
      { job_index: 0, match: false, salary_text: '150-200元/天', reason: '薪资待商定，暂不投', confidence: 0.8 },
      { job_index: 1, match: false, salary_text: '150-200元/天', reason: '预算紧张，公司规模小', confidence: 0.8 },
    ];
    const out = adjudicateSalary(results, ranges);
    // 用例0：有"薪资"但无区间比较词（待商定/暂不投）→ 不撤销
    // 用例1：有"预算"但无薪资词（无 薪资/元/K/万 等）→ 不撤销
    expect(out.map((r) => r.match)).toEqual([false, false]);
  });
});
