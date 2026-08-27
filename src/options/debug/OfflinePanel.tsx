// ============================================================================
// OfflinePanel.tsx —— 离线自检区（不联网、不花 token）
//
// 覆盖三条验收：
//  1. 三种畸形输出都能被 OutputParser 解析
//  2. 故意少返回一条 → 抛 LLMContractError
//  3. 10 条开场白两两重合 <80%
// ============================================================================
import { useState } from 'react';
import { errMsg } from '../../shared/utils';
import { OutputParser } from '../../agent/output-parser';
import { PromptManager } from '../../agent/prompt-manager';
import { DecisionNodeManager } from '../../agent/decision-nodes';
import { MemoryCache } from '../../agent/cache-port';
import { LLMContractError } from '../../agent/errors';
import { similarity, findDuplicatePairs, DUPLICATE_THRESHOLD } from '../../agent/opening-selfcheck';
import type { LLMAdapter } from '../../llm/adapter';
import { MALFORMED_SAMPLES, SAMPLE_JOBS } from '../../agent/debug-fixtures';
import { Section, CheckList, MiniButton } from './parts';
import type { CheckItem } from './runner';
import { TextArea } from '../ui';

/** 假适配器：无论问什么，都只返回 3 条结果（输入是 4 个岗位）——用来验证契约校验会拦下来 */
function makeShortAdapter(): LLMAdapter {
  const body = JSON.stringify({
    results: [
      { job_index: 0, match: true, reason: 'React + TypeScript 技能对口，薪资达标', confidence: 0.9 },
      { job_index: 1, match: false, reason: '薪资 6-9K 低于期望下限', confidence: 0.85 },
      { job_index: 2, match: false, reason: '要求 8 年经验，候选人 4 年', confidence: 0.8 },
    ],
  });
  return {
    generate: async () => body,
    generateWithImage: async () => body,
    ping: async () => true,
  };
}

const SAMPLE_OPENINGS = [
  '看到贵司在招前端，JD 里提到 React 中后台和性能优化，我上一份工作正好主导了电商中后台重构，用 React 18 + TS 重写了 60 多个页面，首屏从 3.2s 压到 1.1s。不知道你们目前的后台首屏大概在什么水平？',
  '注意到这个岗位需要 Vue3 + TS 做组件库，我之前搭过团队组件库并接了 CI 流水线，发布效率提了 40%，虽然主栈是 React，但类型体操和组件设计这套是通的。想了解下你们组件库现在覆盖到什么程度了？',
  'JD 里写的 ECharts 数据大屏这块我比较有把握，独立做过数据看板系统，封装了 20 多个图表组件被三条业务线复用。想问下你们大屏的数据量级和刷新频率大概是多少？',
  '这个岗位提到微前端 qiankun 落地和多团队协作，我在上家公司参与过类似的技术治理，把 60+ 页面拆成可独立发布的模块。请问你们现在是几个团队在共用一个主应用？',
  '看到需要 Node.js BFF 和 SSR，我做过 Node 侧的接口聚合，也踩过 SSR 水合不一致的坑。想确认下你们 BFF 层现在是自研还是用的现成框架？',
];

export function OfflinePanel() {
  const [parseChecks, setParseChecks] = useState<CheckItem[]>([]);
  const [contractChecks, setContractChecks] = useState<CheckItem[]>([]);
  const [openingsText, setOpeningsText] = useState(SAMPLE_OPENINGS.join('\n'));
  const [divChecks, setDivChecks] = useState<CheckItem[]>([]);
  const [divDetail, setDivDetail] = useState('');

  // --- 1. 解析器三形态 -------------------------------------------------------
  const runParser = () => {
    const parser = new OutputParser();
    const items: CheckItem[] = MALFORMED_SAMPLES.map((s) => {
      try {
        const out = parser.parse<{ results: Array<{ reason: string }> }>(s.raw);
        const reason = out?.results?.[0]?.reason ?? '(无)';
        return { label: s.label, pass: true, detail: `解析出 reason："${reason}"` };
      } catch (e) {
        return { label: s.label, pass: false, detail: errMsg(e) };
      }
    });
    // 再补一条：彻底不是 JSON 的应该抛错
    try {
      parser.parse('抱歉，我无法完成这个任务。');
      items.push({ label: '④ 纯自然语言（应该失败）', pass: false, detail: '居然解析成功了，不对' });
    } catch {
      items.push({ label: '④ 纯自然语言（应该失败）', pass: true, detail: '正确抛出 LLMParseError' });
    }
    setParseChecks(items);
  };

  // --- 2. 契约校验：少返回一条 -----------------------------------------------
  const runContract = async () => {
    const mgr = new DecisionNodeManager(
      makeShortAdapter(),
      new PromptManager(),
      new OutputParser(),
      new MemoryCache(),
    );
    try {
      await mgr.screenJobs({
        user_config: {
          job_keywords: ['前端'],
          salary_ranges: {},
          experience_years: -1,
          boss_active_filter: [],
        },
        resume_summary: '4 年前端',
        jobs: SAMPLE_JOBS, // 4 个岗位，假适配器只回 3 条
      });
      setContractChecks([
        { label: '输入 4 个岗位、模型只回 3 条 → 应抛 LLMContractError', pass: false, detail: '没有抛错，契约校验失效' },
      ]);
    } catch (e) {
      const isContract = e instanceof LLMContractError;
      setContractChecks([
        {
          label: '输入 4 个岗位、模型只回 3 条 → 抛 LLMContractError',
          pass: isContract,
          detail: errMsg(e),
        },
      ]);
    }
  };

  // --- 3. 开场白差异化 -------------------------------------------------------
  const runDiversity = () => {
    const list = openingsText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length < 2) {
      setDivChecks([{ label: '至少需要 2 条开场白', pass: false }]);
      setDivDetail('');
      return;
    }
    const pairs = findDuplicatePairs(list);
    let maxSim = 0;
    let maxPair = '';
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const s = similarity(list[i], list[j]);
        if (s > maxSim) {
          maxSim = s;
          maxPair = `#${i + 1} 与 #${j + 1}`;
        }
      }
    }
    setDivChecks([
      {
        label: `任意两条相似度 < ${DUPLICATE_THRESHOLD * 100}%`,
        pass: pairs.length === 0,
        detail: `共 ${list.length} 条，最高相似度 ${(maxSim * 100).toFixed(1)}%（${maxPair}）`,
      },
    ]);
    setDivDetail(
      pairs.length
        ? `雷同对：${pairs.map((p) => `#${p.i + 1}×#${p.j + 1}=${(p.score * 100).toFixed(0)}%`).join('，')}`
        : '',
    );
  };

  return (
    <div>
      <Section
        title="① 输出解析器 · 三种畸形输出"
        badge="离线 · 免费"
        desc="模型不一定老实只吐 JSON。这里用三种真实会遇到的畸形返回（裸 JSON / ```json 代码块 / 带前言解释）打一遍解析器，第四条是彻底不能解析的自然语言，它应该失败。"
      >
        <MiniButton tone="primary" onClick={runParser}>
          跑解析器测试
        </MiniButton>
        <CheckList items={parseChecks} />
      </Section>

      <Section
        title="② D1 契约校验 · 故意少返回一条"
        badge="离线 · 免费"
        desc="用一个假模型：给它 4 个岗位，它只回 3 条结果。正确行为是抛 LLMContractError 而不是默默吞掉——否则漏判的岗位会被当成「没匹配」跳过。"
      >
        <MiniButton tone="primary" onClick={runContract}>
          跑契约校验
        </MiniButton>
        <CheckList items={contractChecks} />
      </Section>

      <Section
        title="③ 开场白差异化自检"
        badge="离线 · 免费"
        desc="一行一条开场白，算两两字符重合度。≥80% 判雷同（生产里会触发回炉重生成）。下面预置了 5 条样例，你也可以把 D2 真机跑出来的开场白粘进来验。"
      >
        <TextArea value={openingsText} onChange={setOpeningsText} rows={8} placeholder="一行一条开场白" />
        <div className="mt-2">
          <MiniButton tone="primary" onClick={runDiversity}>
            计算两两相似度
          </MiniButton>
        </div>
        <CheckList items={divChecks} />
        {divDetail && <p className="mt-1 text-xs text-red-600">{divDetail}</p>}
      </Section>
    </div>
  );
}
