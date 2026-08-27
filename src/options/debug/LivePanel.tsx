// ============================================================================
// LivePanel.tsx —— 真机文本决策区（D1 / D2 / D5，会真的调用你的模型）
// ============================================================================
import { useState } from 'react';
import { errMsg } from '../../shared/utils';
import { useOptionsStore } from '../store';
import { Section, ResultBox, MiniButton } from './parts';
import {
  toRuntimeLLM,
  precheckConfig,
  buildManager,
  ensurePermission,
  clearLlmCache,
  checkD1,
  checkD2,
  IDLE,
  type RunState,
  type CheckItem,
} from './runner';
import { SAMPLE_JOBS, SAMPLE_RESUME, SAMPLE_D5_INPUT, DIVERSITY_JOBS } from '../../agent/debug-fixtures';
import { findDuplicatePairs, similarity, DUPLICATE_THRESHOLD } from '../../agent/opening-selfcheck';
import { MemoryCache } from '../../agent/cache-port';
import { DecisionNodeManager } from '../../agent/decision-nodes';
import { PromptManager } from '../../agent/prompt-manager';
import { OutputParser } from '../../agent/output-parser';
import { createAdapter } from '../../llm/factory';
import type { ResumeFacts } from '../../shared/types';
import { TextArea } from '../ui';

export function LivePanel() {
  const config = useOptionsStore((s) => s.config);
  const resume = useOptionsStore((s) => s.resume);
  const apiKeyPlain = useOptionsStore((s) => s.apiKeyPlain);

  const [d1, setD1] = useState<RunState>(IDLE);
  const [d2, setD2] = useState<RunState>(IDLE);
  const [d5, setD5] = useState<RunState>(IDLE);
  const [batch, setBatch] = useState<RunState>(IDLE);
  const [batchProgress, setBatchProgress] = useState('');
  const [openings, setOpenings] = useState<string[]>([]);
  const [cacheNote, setCacheNote] = useState('');
  const [jobIdx, setJobIdx] = useState(0);

  const rt = toRuntimeLLM(config, apiKeyPlain);
  const configError = precheckConfig(rt);

  /** 真实简历优先；没填就用样例，保证调试台随时能跑 */
  const resumeFacts: ResumeFacts = resume.raw_text?.trim()
    ? {
        raw_text: resume.raw_text,
        identity_type: config.identity_type,
        summary: resume.summary || resume.raw_text.slice(0, 120),
        highlights: resume.highlights,
      }
    : SAMPLE_RESUME;
  const usingSampleResume = !resume.raw_text?.trim();

  /** 统一的运行包装：预检 → 申请权限 → 执行 → 收结果 */
  const run = async (
    setter: (s: RunState) => void,
    fn: () => Promise<Omit<RunState, 'status'>>,
  ) => {
    if (configError) {
      setter({ status: 'error', error: configError });
      return;
    }
    setter({ status: 'running' });
    const permErr = await ensurePermission(rt);
    if (permErr) {
      setter({ status: 'error', error: permErr });
      return;
    }
    try {
      const out = await fn();
      setter({ status: 'ok', ...out });
    } catch (e) {
      setter({
        status: 'error',
        error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
        raw: (e as { raw?: string })?.raw,
      });
    }
  };

  // --- D1 ------------------------------------------------------------------
  const runD1 = () =>
    run(setD1, async () => {
      const mgr = await buildManager(rt);
      const res = await mgr.screenJobs({
        user_config: {
          job_keywords: config.job_keywords,
          salary_ranges: config.salary_ranges,
          experience_years: config.experience_years,
          boss_active_filter: config.boss_active_filter,
        },
        resume_summary: resumeFacts.summary,
        jobs: SAMPLE_JOBS,
      });
      return {
        ms: res.latencyMs,
        fromCache: res.fromCache,
        data: res.data,
        raw: res.raw,
        checks: checkD1(res.data, SAMPLE_JOBS.length),
      };
    });

  // --- D2（单条，走真实 IndexedDB 缓存，跑第二次应命中）-------------------------
  const runD2 = () =>
    run(setD2, async () => {
      const job = SAMPLE_JOBS[jobIdx];
      const mgr = await buildManager(rt, true);
      const res = await mgr.generateOpening(job, resumeFacts, config.opening_instruction);
      return {
        ms: res.latencyMs,
        fromCache: res.fromCache,
        data: res.data,
        raw: res.raw,
        checks: checkD2(res.data, job),
      };
    });

  const onClearCache = async () => {
    const n = await clearLlmCache();
    setCacheNote(`已清空 ${n} 条缓存，下次运行会重新请求模型`);
    setTimeout(() => setCacheNote(''), 4000);
  };

  // --- D2 批量 10 条 + 差异化 --------------------------------------------------
  const runBatch = async () => {
    if (configError) {
      setBatch({ status: 'error', error: configError });
      return;
    }
    setBatch({ status: 'running' });
    setOpenings([]);
    const permErr = await ensurePermission(rt);
    if (permErr) {
      setBatch({ status: 'error', error: permErr });
      return;
    }
    // 用内存缓存，确保 10 条都是新鲜生成的（否则会命中上一次的结果）
    const mgr = new DecisionNodeManager(
      createAdapter(rt),
      new PromptManager(),
      new OutputParser(),
      new MemoryCache(),
    );
    const list: string[] = [];
    const t0 = performance.now();
    try {
      for (let i = 0; i < DIVERSITY_JOBS.length; i++) {
        setBatchProgress(`生成中 ${i + 1}/${DIVERSITY_JOBS.length}…`);
        const r = await mgr.generateOpening(DIVERSITY_JOBS[i], resumeFacts, config.opening_instruction);
        list.push(r.data);
        setOpenings([...list]);
      }
      setBatchProgress('');
      const pairs = findDuplicatePairs(list);
      let maxSim = 0;
      let maxPair = '';
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const s = similarity(list[i], list[j]);
          if (s > maxSim) {
            maxSim = s;
            maxPair = `#${i + 1}×#${j + 1}`;
          }
        }
      }
      const tooLong = list.filter((t) => t.trim().length > 300).length;
      const checks: CheckItem[] = [
        {
          label: `任意两条重合 < ${DUPLICATE_THRESHOLD * 100}%`,
          pass: pairs.length === 0,
          detail: `最高 ${(maxSim * 100).toFixed(1)}%（${maxPair}）`,
        },
        { label: '全部 ≤ 300 字', pass: tooLong === 0, detail: tooLong ? `${tooLong} 条超长` : '' },
        { label: `成功生成 ${DIVERSITY_JOBS.length} 条`, pass: list.length === DIVERSITY_JOBS.length },
      ];
      setBatch({
        status: 'ok',
        ms: performance.now() - t0,
        data: list.map((t, i) => `【${i + 1}】${DIVERSITY_JOBS[i].company_name}\n${t}`).join('\n\n'),
        checks,
      });
    } catch (e) {
      setBatchProgress('');
      setBatch({ status: 'error', error: errMsg(e) });
    }
  };

  // --- D5 ------------------------------------------------------------------
  const runD5 = () =>
    run(setD5, async () => {
      const mgr = await buildManager(rt);
      const res = await mgr.switchTag(SAMPLE_D5_INPUT);
      const d = res.data;
      return {
        ms: res.latencyMs,
        fromCache: res.fromCache,
        data: d,
        raw: res.raw,
        checks: [
          {
            label: 'next_tag 来自 available_tags 或为 null',
            pass: d.next_tag === null || SAMPLE_D5_INPUT.available_tags.includes(d.next_tag),
            detail: String(d.next_tag),
          },
          { label: 'reason 非空', pass: !!d.reason?.trim(), detail: d.reason },
        ],
      };
    });

  return (
    <div>
      {configError && (
        <div className="mb-4 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
          ⚠ {configError}
        </div>
      )}
      {usingSampleResume && (
        <div className="mb-4 rounded border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-700">
          你还没在「简历」页存简历，下面用的是内置样例简历（4 年前端）。存了真简历后结果会更贴近实际。
        </div>
      )}

      <Section
        title="④ D1 岗位筛选 · 真机"
        badge="会调用模型"
        desc="送 4 个精心构造的岗位：① React 中后台 18-28K（应匹配）② 同岗位但 6-9K（薪资不达标）③ 前端架构师要 8 年（经验不符）④ 销售岗（完全跨领域）。重点看 reason 能不能说清「为什么」，而不是甩一句「不匹配」。"
      >
        <MiniButton tone="primary" onClick={runD1} disabled={d1.status === 'running'}>
          运行 D1（4 个岗位）
        </MiniButton>
        <ResultBox state={d1} />
      </Section>

      <Section
        title="⑤ D2 开场白 · 真机 + 缓存验证"
        badge="会调用模型"
        desc="连点两次「运行 D2」：第一次 fromCache=false 并有耗时，第二次应该 fromCache=true、耗时 0ms（说明命中了 IndexedDB 缓存，没再花钱）。想强制重新生成就先清缓存。"
      >
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="text-xs text-gray-500">目标岗位：</span>
          {SAMPLE_JOBS.map((j, i) => (
            <button
              key={j.job_key}
              type="button"
              onClick={() => setJobIdx(i)}
              className={
                'rounded-full border px-2.5 py-1 text-[11px] transition ' +
                (jobIdx === i
                  ? 'border-blue-500 bg-blue-50 text-blue-700'
                  : 'border-gray-300 text-gray-600 hover:border-gray-400')
              }
            >
              {j.company_name}·{j.job_title}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <MiniButton tone="primary" onClick={runD2} disabled={d2.status === 'running'}>
            运行 D2
          </MiniButton>
          <MiniButton onClick={onClearCache}>清空 D2 缓存</MiniButton>
        </div>
        {cacheNote && <p className="mt-1 text-xs text-green-600">{cacheNote}</p>}
        <ResultBox state={d2} />
      </Section>

      <Section
        title="⑥ D2 批量 10 条 · 差异化"
        badge="会调用模型 ×10"
        desc="对 10 个同领域不同公司的岗位各生成一条开场白——这是最容易写成模板文的场景。跑完自动算两两重合度，全部 <80% 才算过。注意这会连续请求模型 10 次。"
      >
        <MiniButton tone="primary" onClick={runBatch} disabled={batch.status === 'running'}>
          批量生成 10 条并自检
        </MiniButton>
        {batchProgress && <span className="ml-2 text-xs text-blue-600">{batchProgress}</span>}
        <ResultBox state={batch} />
        {openings.length > 0 && batch.status !== 'ok' && (
          <TextArea value={openings.join('\n')} onChange={() => {}} rows={6} />
        )}
      </Section>

      <Section
        title="⑦ D5 标签切换 · 真机"
        badge="会调用模型"
        desc="模拟：推荐列表已扫 120 个、只中 8 个、已发 8 封，目标 30 封。让模型从剩下的 4 个期望标签里挑下一个去哪儿捞岗位。next_tag 必须是候选里的一个，或者 null（表示收工）。"
      >
        <MiniButton tone="primary" onClick={runD5} disabled={d5.status === 'running'}>
          运行 D5
        </MiniButton>
        <ResultBox state={d5} />
      </Section>
    </div>
  );
}
