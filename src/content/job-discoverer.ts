// ============================================================================
// 岗位发现器（阶段 6 · 滚动 + 提取 + 四重去重 + 关键词本地初筛）
//
// 流程：滚动循环 → 提取卡片 → 四重去重 → 关键词粗筛 → 攒够返回
// 退出条件（任一触发）：
//   连续 3-4 屏无新匹配 / 滚动 ≥40 次 / 已见 ≥300 岗
//
// 全部只读，不写 DOM。返回 JobBrief[] 交给编排器。
// ============================================================================
import { SEL, SEL_EXT } from './selectors';
import { queryAll, scrollOnce, ScrollOnceResult } from './dom-utils';
import { extractCardBrief } from './jd-extractor';
import type { JobBrief } from '../shared/types';
import { sleep } from '../shared/utils';

/* ---------------------------------------------------------------------------
 * 接口
 * ------------------------------------------------------------------------- */

export interface DiscoverOptions {
  /** 单次最多返回候选岗位数，默认 5 */
  maxCandidates?: number;
  /** 最长滚动次数，默认 80（BOSS 触底才懒加载，长列表需更多滚动才能触底触发加载） */
  maxScrolls?: number;
  /** 最多已见岗位数（含非候选），默认 300 */
  maxSeen?: number;
  /** 连续无匹配屏数上限，默认 4 */
  maxDryScreens?: number;
  /** 当日已沟通的 jobKey Set（由编排器从 IndexedDB 加载后注入） */
  communicatedToday?: Set<string>;
  /** 用户配置的关键词列表（仅做粗筛，精准筛选由 D1 LLM 做） */
  keywords?: string[];
  /** 本次任务内已处理过的 jobKey 集合（跨 discover 调用去重，防止发送失败后反复发现同一批岗位） */
  sessionSeen?: Set<string>;
  /** 每次滚动后的随机等待下限（毫秒），默认 200 */
  minDelay?: number;
  /** 每次滚动后的随机等待上限（毫秒），默认 500 */
  maxDelay?: number;
}

export interface DiscoverResult {
  candidates: JobBrief[];
  stats: {
    scrollCount: number;
    totalSeen: number;
    matched: number;
    deduped: number;
    exitReason: 'candidates_full' | 'dry_screens' | 'max_scrolls' | 'max_seen' | 'at_bottom';
  };
  /** 本次发现的去重命中日志（诊断/可观测用；每次调用都是全新数组） */
  dedupLogs?: DedupLog[];
}

/* ---------------------------------------------------------------------------
 * 同义词表（只做粗筛，精准筛选交给 D1 LLM）
 * ------------------------------------------------------------------------- */

const SYNONYMS: Record<string, string[]> = {
  '产品': ['pm', 'product', '产品经理', '产品总监', '产品负责人', '产品助理'],
  '运营': ['运营经理', '运营总监', '内容运营', '用户运营', '活动运营', '新媒体运营'],
  '数据': ['数据分析', '数据科学', '大数据', '数据产品', '数据运营', '数据挖掘', '数据仓库'],
  '开发': ['前端', '后端', '全栈', 'java', 'python', 'golang', 'go'],
  '测试': ['qa', '质量', '自动化测试'],
  '设计': ['ui', 'ux', '交互', '视觉', '体验'],
  '市场': ['营销', '品牌', '推广', '广告', '渠道', '增长'],
  '金融': ['风控', '量化', '投资', '交易', '基金', '证券', '银行'],
  '人力': ['hr', '招聘', '人事', 'hrbp', '培训', '薪酬'],
  '算法': ['机器学习', '深度学习', 'nlp', 'cv', '推荐', '搜索', '大模型', 'ai'],
  '教育': ['教师', '讲师', '课程', '教研', '培训'],
  '实习': ['intern', '实习生'],
};

/**
 * 同义词展开：一个关键词命中的同义词组全部加入匹配词表。
 * 这样不会把「Java」拒之门外只因为只写了「开发」。
 */
function expandKeywords(raw: string[]): string[] {
  const expanded = new Set<string>(raw.map((w) => w.toLowerCase()));
  for (const kw of raw) {
    const lower = kw.toLowerCase();
    for (const [root, group] of Object.entries(SYNONYMS)) {
      if (root.toLowerCase() === lower || group.some((w) => w.toLowerCase() === lower)) {
        for (const w of [root, ...group]) expanded.add(w.toLowerCase());
      }
    }
  }
  return Array.from(expanded);
}

/** 返回 true 表示岗位标题命中任一关键词 */
function keywordMatch(title: string, keywords: string[]): boolean {
  if (!keywords.length) return true; // 未配置关键词则全通过
  const t = title.toLowerCase();
  return keywords.some((kw) => t.includes(kw));
}

/* ---------------------------------------------------------------------------
 * 去重日志类型
 * ------------------------------------------------------------------------- */

export type DedupLayer =
  | '1_url'        // 同一 URL 已处理
  | '2_hash'       // 同一公司+标题（不同 URL）
  | '3_communicated' // 今日已沟通
  | '4_session';   // 本次运行已暂存

export interface DedupLog {
  job_title: string;
  company_name: string;
  layer: DedupLayer;
}

/* ---------------------------------------------------------------------------
 * 发现主循环
 * ------------------------------------------------------------------------- */

export async function discoverJobs(options: DiscoverOptions = {}): Promise<DiscoverResult> {
  const {
    maxCandidates = 5,
    maxScrolls = 80,
    maxSeen = 300,
    maxDryScreens = 4,
    communicatedToday,
    keywords,
    sessionSeen,
    minDelay = 200,
    maxDelay = 500,
  } = options;

  // 关键词展开（含同义词）
  const expandedKeywords = keywords ? expandKeywords(keywords) : [];

  // ---- 四重去重集合 ----
  const seenUrls = new Set<string>();           // 第 1 重：URL
  const seenHashes = new Set<string>();          // 第 2 重：归一化 hash
  const sessionStash = new Set<string>();        // 第 4 重：本次运行暂存

  const candidates: JobBrief[] = [];
  const dedupLogs: DedupLog[] = [];
  let scrollCount = 0;
  let totalSeen = 0;
  let dryScreens = 0;

  const gatherCards = (): JobBrief[] => {
    const cards = queryAll(SEL.jobCard);
    const briefs: JobBrief[] = [];

    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const brief = extractCardBrief(card, i);

      // 已见计数：只统计「新出现的岗位」（按 URL 或 job_key 是否已见过判定）。
      // 旧实现每次 gatherCards 都对 DOM 中全量卡片 totalSeen += 1，滚动几屏后同一批
      // 卡片被反复计入，300 上限被提前耗尽 → 任务过早判定"候选耗尽"而切分区/提前结束，
      // 实际扫描广度远小于预期。改为唯一计数后，maxSeen 真正表示"扫描过的不同岗位数"。
      const alreadySeen =
        (brief.url && seenUrls.has(brief.url)) ||
        (brief.job_key && seenHashes.has(brief.job_key));
      if (!alreadySeen) totalSeen += 1;
      if (totalSeen > maxSeen) break;

      // 重 1：URL 去重
      if (brief.url && seenUrls.has(brief.url)) {
        dedupLogs.push({ job_title: brief.job_title, company_name: brief.company_name, layer: '1_url' });
        continue;
      }
      if (brief.url) seenUrls.add(brief.url);

      // 重 2：归一化 hash 去重（跨 URL 同岗位）
      if (!brief.job_key || seenHashes.has(brief.job_key)) {
        dedupLogs.push({ job_title: brief.job_title, company_name: brief.company_name, layer: '2_hash' });
        continue;
      }
      seenHashes.add(brief.job_key);

      // 重 3：今日已沟通
      if (communicatedToday?.has(brief.job_key)) {
        dedupLogs.push({ job_title: brief.job_title, company_name: brief.company_name, layer: '3_communicated' });
        continue;
      }

      // 重 4：本次运行暂存
      if (sessionStash.has(brief.job_key)) {
        dedupLogs.push({ job_title: brief.job_title, company_name: brief.company_name, layer: '4_session' });
        continue;
      }

      // 重 5：跨 discover 调用的 session 去重（发送失败后不反复发现同一批岗位）
      if (sessionSeen?.has(brief.job_key)) {
        dedupLogs.push({ job_title: brief.job_title, company_name: brief.company_name, layer: '4_session' });
        continue;
      }

      // 关键词本地初筛
      if (expandedKeywords.length && !keywordMatch(brief.job_title, expandedKeywords)) {
        continue;
      }

      sessionStash.add(brief.job_key);
      briefs.push(brief);
    }

    return briefs;
  };

  // 首次收集（滚动前的页面已加载的卡片）
  let prevBriefs = gatherCards();
  candidates.push(...prevBriefs.slice(0, maxCandidates));

  if (candidates.length >= maxCandidates) {
    return {
      candidates: candidates.slice(0, maxCandidates),
      stats: { scrollCount: 0, totalSeen, matched: candidates.length, deduped: dedupLogs.length, exitReason: 'candidates_full' },
      dedupLogs,
    };
  }

  // ---- 滚动循环 ----
  // ⚠ 关键修复（2026-08-20 真机确认）：BOSS 是「触底才懒加载」的无限滚动，
  // 列表中段滚动不会新增卡片（grew 恒为 false），只有滚到列表底部才触发加载更多。
  // 旧逻辑把「连续 4 屏无新增」一律判干屏 → 在未触底、懒加载尚未触发前就 break，
  // 表现为「没筛几个岗位就提示期望职位已耗尽」，且用户手动向下滚动反而能刷出更多。
  // 修正：仅在「已滚到底部（atBottom）且仍无新增」时才累加 dryScreens；
  //      中段滚动（尚未触底）只是向底部推进，不计为干屏，继续向下滚。
  while (scrollCount < maxScrolls && totalSeen < maxSeen) {
    await sleep(minDelay + Math.random() * (maxDelay - minDelay));

    const result: ScrollOnceResult = await scrollOnce({
      maxWaitMs: 800,
      cardSelector: SEL.jobCard,
      containerSelector: SEL_EXT.jobListContainer,
    });

    scrollCount += 1;

    if (result.grew) {
      dryScreens = 0;
    } else if (result.atBottom) {
      // 仅在已触底且仍无新增时才算干屏
      dryScreens += 1;
      if (dryScreens >= maxDryScreens) break;
    }
    // 未触底的中段滚动：仍在向底部推进，不计为干屏，继续滚

    const fresh = gatherCards();
    if (fresh.length === 0) {
      if (result.atBottom) {
        dryScreens += 1;
        if (dryScreens >= maxDryScreens) break;
      }
      continue;
    }

    candidates.push(...fresh.slice(0, maxCandidates - candidates.length));

    if (candidates.length >= maxCandidates) break;
    if (result.atBottom) break;
  }

  // 判断退出原因
  const exitReason =
    candidates.length >= maxCandidates
      ? 'candidates_full'
      : dryScreens >= maxDryScreens
        ? 'dry_screens'
        : scrollCount >= maxScrolls
          ? 'max_scrolls'
          : totalSeen >= maxSeen
            ? 'max_seen'
            : 'at_bottom';

  return {
    candidates: candidates.slice(0, maxCandidates),
    stats: {
      scrollCount,
      totalSeen,
      matched: candidates.length,
      deduped: dedupLogs.length,
      exitReason,
    },
    dedupLogs,
  };
}

/** 导出去重日志（供调试/日志面板） */
export function getDedupLogs(dedupLogs: DedupLog[]): string[] {
  return dedupLogs.map((d) => `[${d.layer}] ${d.company_name} - ${d.job_title}`);
}

/** 清空会话暂存（跨轮次重置时调用） */
export function clearSessionStash(): void {
  // sessionStash 是闭包内的，此处提供重置钩子供编排器
  // 空实现：session stash 跟随 discoverJobs 调用的生命周期，新调用自动清空
}

// 导出内部函数与常量仅用于单元测试
export const __test__ = {
  SYNONYMS,
  expandKeywords,
  keywordMatch,
  getDedupLogs,
};
