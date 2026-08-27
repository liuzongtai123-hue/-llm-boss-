// ============================================================================
// boss-url.ts —— BOSS 搜索页 URL 参数体系（N2 筛选主路径，2026-08-14 新增）
//
// 思路转变：BOSS 的「求职类型」「学历要求」是**鼠标悬停(hover)才展开**的菜单，
// 合成事件无法触发 CSS :hover，D6 页面操作不可靠（反复"未选中/未展开"）。
// 改为**URL 参数导航**：按用户配置直接拼带筛选参数的搜索页 URL 整页加载，
// 零交互、零反爬风险，加载完成即筛选完成。
//
// ⚠️ 作用域（PRD 两层筛选架构，2026-08-14 修正）：
//   URL 参数只承载 PRD「第一层 = BOSS 页面筛选器」的三项：城市 / 求职类型 / 学历。
//   **薪资、经验属于「第二层 = D1 LLM 决策」，绝不能用 URL 参数过滤**——
//   PRD 5.2：最低薪资由 D1 判断；经验同理。硬校验（hard-filter）负责确定性兜底。
//
// 编码来源：
//  - 用户 2026-08-14 实测：city=101010100(北京)、jobType=1901(全职)/1902(实习)、
//    degree=203(本科)/202(大专)/208(中专中技)/206(高中)/205(博士)，多选用逗号。
//  - 交叉验证（degree/jobType 与以下项目一致）：GitHub fee233/auto-job、
//    nothing248/boss-scrapy、EnterIen/boss-job-spider。
//  - 用户两处笔误已纠正：兼职=1903（非 1901）、硕士=204（非 206）。
// ============================================================================
import type { ConfigRecord, JobSearchFilters } from '../shared/types';

/** 求职类型 → jobType 编码 */
export const JOB_TYPE_CODES: Record<string, string> = {
  fulltime: '1901', // 全职
  intern: '1902', // 实习
  parttime: '1903', // 兼职
};

/** 学历名 → degree 编码（多选逗号拼接；值 201=不限 表示"学历不限"时可不传） */
export const DEGREE_CODES: Record<string, string> = {
  不限: '201',
  大专: '202',
  本科: '203',
  硕士: '204',
  博士: '205',
  高中: '206',
  中专: '208',
  中技: '208',
  '中专中技': '208',
  初中: '209',
  初中及以下: '209',
};

/** 常用城市名 → city 编码（非全覆盖；未命中时放弃 city 参数，由 D1+硬校验兜底城市过滤） */
export const CITY_CODES: Record<string, string> = {
  北京: '101010100',
  上海: '101020100',
  天津: '101030100',
  重庆: '101040100',
  哈尔滨: '101050100',
  长春: '101060100',
  沈阳: '101070100',
  呼和浩特: '101080100',
  石家庄: '101090100',
  太原: '101100100',
  西安: '101110100',
  济南: '101120100',
  乌鲁木齐: '101130100',
  拉萨: '101140100',
  西宁: '101150100',
  兰州: '101160100',
  银川: '101170100',
  郑州: '101180100',
  南京: '101190100',
  武汉: '101200100',
  杭州: '101210100',
  合肥: '101220100',
  福州: '101230100',
  南昌: '101240100',
  长沙: '101250100',
  贵阳: '101260100',
  成都: '101270100',
  广州: '101280100',
  深圳: '101280600',
  昆明: '101290100',
  南宁: '101300100',
  海口: '101310100',
  香港: '101320300',
  澳门: '101330100',
  台湾: '101341100',
};

/**
 * 从用户配置计算可用的 URL 筛选参数；无法识别的配置项自动跳过（不阻断任务）。
 * ⚠️ PRD 两层架构：只映射「第一层 BOSS 筛选器」的 城市/求职类型/学历；
 *    薪资、经验属于第二层 D1 LLM 决策，一律不生成 URL 参数。
 */
export function filtersFromConfig(
  config: Pick<ConfigRecord, 'identity_type' | 'education' | 'cities'>,
): JobSearchFilters {
  const f: JobSearchFilters = {};

  // 求职类型（单选）
  if (config.identity_type) {
    const jt = JOB_TYPE_CODES[config.identity_type];
    if (jt) f.jobType = jt;
  }

  // 学历（多选，逗号拼接；「不限」编码 201 与具体学历同时传会互相矛盾，忽略之）
  const degrees = (config.education || [])
    .map((e) => DEGREE_CODES[(e || '').trim()])
    .filter((c): c is string => !!c && c !== '201');
  if (degrees.length > 0) f.degree = [...new Set(degrees)].join(',');

  // 城市（BOSS 的 city 参数单选，取第一个；未识别则跳过）
  if (config.cities && config.cities.length > 0) {
    const c = CITY_CODES[(config.cities[0] || '').trim()];
    if (c) f.city = c;
  }

  return f;
}

/** 把筛选参数拼到搜索页 URL 上（无参数则原样返回） */
export function buildJobSearchUrl(baseUrl: string, f: JobSearchFilters): string {
  const params: string[] = [];
  if (f.city) params.push(`city=${encodeURIComponent(f.city)}`);
  if (f.jobType) params.push(`jobType=${encodeURIComponent(f.jobType)}`);
  if (f.degree) params.push(`degree=${encodeURIComponent(f.degree)}`);
  if (params.length === 0) return baseUrl;
  return `${baseUrl}?${params.join('&')}`;
}
