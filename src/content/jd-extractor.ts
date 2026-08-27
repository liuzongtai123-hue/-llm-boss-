// ============================================================================
// JD 提取器（阶段 6 · 右侧详情面板 7 字段只读提取）
//
// 架构认知（2026-08-12 确认）：
//   BOSS 搜索结果页是**左右分栏**布局——
//   左侧 div.job-list-container 是岗位卡片列表（可滚动）
//   右侧 div.job-detail-container 是选中岗位的 JD 详情面板
//   不需要页面跳转，点左侧卡片即更新右侧面板。
//
// 约束：
//   - 城市读详情面板 tag-list 第一个 li（.job-detail-header .tag-list li:first-child）
//   - 薪资保留原文，不 parse、不拆解、不转数字
//   - JD 正文用 readJDText 剥离 <style> 反爬噪声
//   - 公司名从 boss-info-attr「公司名 · Boss头衔」中解析
//   - jdFingerprint 走 shared/utils 的哈希
//   - 全部只读，不写 DOM
// ============================================================================
import { SEL, SEL_EXT } from './selectors';
import { queryOne, readText, readJDText, scrollOnce } from './dom-utils';
import { clickWithPointerEvents } from './event-utils';
import type { JobBrief } from '../shared/types';
import { hashJobKey, jdFingerprint, sleep } from '../shared/utils';

/** JD 提取结果的 7 字段 */
export interface ExtractedJD {
  job_title: string;
  company_name: string;
  salary_range: string;
  city: string;
  boss_active: string;
  jd_text: string;
  jd_fingerprint: string;
}

/**
 * 岗位唯一键（带空值兜底）。
 * 正常：hashJobKey(company, title)。但公司名/岗位名提取为空（选择器失效、页面结构变化、
 * 匿名 Boss 等）时，hashJobKey('', '') 恒等 → 不同岗位 job_key 碰撞 → 发现阶段去重误杀
 * （"不同岗位被识别为一个岗位"）。
 * 兜底：公司/标题任一为空时，改用 URL 尾部 jobId 参与哈希，保证不同岗位仍拿到不同 key。
 */
function buildJobKey(company: string, title: string, url?: string): string {
  const c = (company || '').trim();
  const t = (title || '').trim();
  if (c && t) return hashJobKey(c, t);
  // 从 URL 提取岗位标识（/job_detail/<id>.html 或 query 中的 securityId）
  const clean = (url || '').split('?')[0].replace(/\/+$/, '');
  const tail = clean.split('/').pop() || '';
  const idPart = tail.replace(/\.html?$/, '') || url || '';
  return hashJobKey(c || idPart, t || idPart);
}

/**
 * 从「公司名 · Boss头衔」组合文本中解析出公司名。
 * 例：「上海自由量级智能科技 · 产品VP」→「上海自由量级智能科技」
 * 无分隔符时返回原文。
 */
function parseCompanyFromAttr(text: string): string {
  const parts = text.split('·').map((s) => s.trim());
  return parts[0] || text;
}

/**
 * 在左侧岗位列表中，根据 URL 找到对应的卡片外层可点击元素。
 * 匹配策略：a.job-name 的 href 与目标 url 末尾一致（BOSS 链接可能是相对或绝对）。
 */
function findJobCardByUrl(url: string): HTMLElement | null {
  if (!url) return null;
  const target = url.replace(/^.*\//, '').replace(/^[a-z]+:\/\//i, '');
  const links = document.querySelectorAll<HTMLAnchorElement>(SEL_EXT.jobLink);
  for (const a of links) {
    const href = a.getAttribute('href') || '';
    const tail = href.replace(/^.*\//, '').replace(/^[a-z]+:\/\//i, '');
    if (target && (tail === target || href === url || href.endsWith(target))) {
      // 优先返回 li.job-card-box（React 事件绑定更可能在其上），其次 .job-card-wrap
      const box = a.closest<HTMLElement>(SEL_EXT.jobCardBox);
      if (box) return box;
      const wrap = a.closest<HTMLElement>(SEL_EXT.jobCardWrap);
      if (wrap) return wrap;
      return a;
    }
  }
  return null;
}

/** 等待右侧面板加载出岗位名（轮询，不依赖 MutationObserver） */
function waitForDetailPanel(timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      if (Date.now() - start > timeoutMs) {
        resolve(false);
        return;
      }
      const title = readText(queryOne(SEL_EXT.jobTitle));
      if (title && looksLikeDetailPage()) {
        resolve(true);
        return;
      }
      setTimeout(check, 150);
    };
    check();
  });
}

/**
 * 点击左侧岗位卡片，使右侧面板加载对应 JD。
 * 返回是否找到并成功派发点击事件。
 *
 * 卡片不在 DOM 时会**向下滚动**把它懒加载出来：整页返回列表后
 * BOSS 只渲染第一屏，深处发现的候选岗位卡片并不存在，
 * 不滚动就会误判「找不到卡片」，甚至让右侧面板停在别的岗位。
 */
export async function openJobDetailByUrl(
  url: string,
  opts: { maxScrolls?: number } = {},
): Promise<boolean> {
  const maxScrolls = opts.maxScrolls ?? 12;
  let card = findJobCardByUrl(url);
  let scrolls = 0;

  while (!card && scrolls < maxScrolls) {
    const r = await scrollOnce({
      cardSelector: SEL.jobCard,
      containerSelector: SEL_EXT.jobListContainer,
      maxWaitMs: 600,
    });
    scrolls += 1;
    card = findJobCardByUrl(url);
    // 已到底且没有新内容 → 再滚也不会出现，提前退出
    if (!card && !r.grew && r.atBottom) break;
  }

  if (!card) return false;
  clickWithPointerEvents(card);
  // 等待右侧面板切换，最多 3s
  return waitForDetailPanel(3000);
}

/** 从当前页面右侧详情面板提取 JobBrief。
 *  此函数**只读**，不做任何写入或 DOM 修改。
 *  调用前应确保右侧面板已加载（looksLikeDetailPage() === true）。
 *  @param salaryRect 可选：薪资元素视口坐标（由 extractJobBriefAsync 计算，供 D1 视觉判定） */
export function extractJobBrief(
  url: string,
  index: number,
  salaryRect?: JobBrief['salary_rect'],
): JobBrief {
  // ---- 1. 岗位名（右侧面板 span.job-name，非卡片的 a.job-name） ----
  const title =
    readText(queryOne(SEL_EXT.jobTitle)) ||
    readText(queryOne(SEL_EXT.jobName)) ||
    readText(queryOne('h1')) ||
    '';

  // ---- 2. 公司名（从 boss-info-attr 解析，回退到选中卡片的 boss-name） ----
  const attrText = readText(queryOne(SEL_EXT.bossInfoAttr));
  const company =
    parseCompanyFromAttr(attrText) ||
    readText(queryOne(SEL_EXT.activeJobCardWrap + ' ' + SEL_EXT.companyName)) ||
    readText(queryOne(SEL_EXT.companyName)) ||
    '';

  // ---- 3. 薪资（原文，不拆解） ----
  const salary =
    readText(queryOne(SEL_EXT.jobDetailSalary)) ||
    readText(queryOne(SEL_EXT.jobSalary)) ||
    '';

  // ---- 4. 城市（详情面板 tag-list 第一个 li，铁律 B6：禁止 indexOf 整页文本） ----
  const city =
    readText(queryOne(SEL_EXT.jobDetailArea)) ||
    readText(queryOne(SEL.jobArea)) ||
    '';

  // ---- 5. Boss 活跃状态（详情面板 span.boss-active-time 有文本） ----
  const boss_active =
    readText(queryOne(SEL_EXT.bossActiveTime)) ||
    readText(queryOne(SEL_EXT.bossActive)) ||
    '';

  // ---- 6. JD 正文（用 readJDText 剥离 <style> 反爬噪声） ----
  const jdText =
    readJDText(queryOne(SEL.jdText)) ||
    readJDText(queryOne(SEL_EXT.jdDetailBody)) ||
    '';

  // ---- 7. JD 指纹 ----
  const fp = jdText ? jdFingerprint(jdText) : '';

  return {
    job_index: index,
    job_key: buildJobKey(company, title, url),
    url,
    job_title: title,
    company_name: company,
    salary_range: salary,
    city,
    boss_active,
    jd_text: jdText,
    jd_fingerprint: fp,
    ...(salaryRect ? { salary_rect: salaryRect } : {}),
  };
}

/**
 * 完整提取链路：点击左侧卡片打开右侧面板 → 等待加载 → 滚动薪资到视口 → 提取 JD。
 * EXTRACT_JD 命令使用此函数，保证详情面板与目标岗位一致。
 */
export async function extractJobBriefAsync(url: string, index: number): Promise<JobBrief> {
  // 每次提取都先点击目标卡片，确保右侧面板切换到对应岗位。
  // 点击本身幂等，重复点同一卡片不会破坏状态；不点击则可能仍在上一岗位的详情。
  await openJobDetailByUrl(url);

  // 滚动薪资元素到视口中央，让 SW 截图能拍到渲染后的真实薪资（BOSS 字体编码反爬）
  let salaryRect: JobBrief['salary_rect'] | undefined;
  const salaryEl =
    queryOne<HTMLElement>(SEL_EXT.jobDetailSalary) ||
    queryOne<HTMLElement>(SEL_EXT.jobSalary);
  if (salaryEl) {
    try {
      salaryEl.scrollIntoView({ block: 'center' });
    } catch {
      /* ignore */
    }
    await sleep(250); // 等滚动渲染稳定
    const r = salaryEl.getBoundingClientRect();
    if (r && r.width > 0 && r.height > 0) {
      salaryRect = {
        x: Math.max(0, Math.round(r.left)),
        y: Math.max(0, Math.round(r.top)),
        width: Math.round(r.width),
        height: Math.round(r.height),
        vw: window.innerWidth,
        vh: window.innerHeight,
      };
    }
  }

  const brief = extractJobBrief(url, index, salaryRect);
  // 在右侧面板仍停在本岗时，提前读出「查看更多信息」的安全 URL（含 securityId）。
  // 这样 N7 发送时不必再依赖发送时刻的右侧面板状态，避免同一批次内多个岗位复用
  // 最后一个岗位的 URL，导致所有消息发到同一个聊天会话。
  const detailUrl = extractDetailUrlFromPanel();
  if (detailUrl) {
    brief.detail_url = detailUrl;
  }
  return brief;
}

/** 从列表页单张卡片提取摘要（无 JD 文本的轻量版，供滚动发现用） */
export function extractCardBrief(card: Element, index: number): JobBrief {
  const urlEl = queryOne<HTMLAnchorElement>(SEL_EXT.jobLink, card);
  const url = urlEl?.href ?? '';

  const title = readText(queryOne(SEL_EXT.jobName, card));
  const company = readText(queryOne(SEL_EXT.companyName, card));
  const salary = readText(queryOne(SEL_EXT.jobSalary, card));
  const city = readText(queryOne(SEL.jobArea, card));
  const boss_active = readText(queryOne(SEL_EXT.bossActive, card));

  const key = buildJobKey(company, title, url);

  return {
    job_index: index,
    job_key: key,
    url,
    job_title: title,
    company_name: company,
    salary_range: salary,
    city,
    boss_active,
    jd_text: '',
    jd_fingerprint: '',
  };
}

/**
 * 从列表页右侧面板提取「查看更多信息」的完整 URL。
 * BOSS 详情页必须携带 securityId 参数，否则会被重定向到首页；
 * 该参数只在右侧面板的 more-job-btn 链接里出现，卡片 a.job-name 没有。
 */
export function extractDetailUrlFromPanel(): string | null {
  const moreBtn = queryOne<HTMLAnchorElement>(SEL_EXT.jobDetailMoreBtn);
  if (!moreBtn) return null;
  const href = moreBtn.getAttribute('href') || '';
  if (!href.includes('securityId')) return null;
  // 如果 href 是相对路径，补全为绝对 URL（保留 query）
  if (href.startsWith('http')) return href;
  const base = location.origin;
  return base + href;
}

/** 只读检查：右侧详情面板是否已加载（有 job-detail-container） */
export function looksLikeDetailPage(): boolean {
  return queryOne(SEL_EXT.jobDetailContainer) !== null;
}
