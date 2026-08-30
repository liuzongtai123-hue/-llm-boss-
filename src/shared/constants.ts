// 全局常量：超时、间隔、阈值。集中在这一处便于统一调参。
export const TIMEOUT = {
  JOB_CARD: 15000, // N1 等待 .job-card-wrapper
  CHAT_INPUT: 4000, // 等 .chat-input
  NAV: 15000,
  SINGLE_JOB: 60000, // 单岗 60 秒熔断（B11）
} as const;

export const DELAY = { MIN: 200, MAX: 500 } as const; // B8 每步随机等待
export const BATCH = { MIN: 3, MAX: 5 } as const; // D1 批量 3-5 岗（A4）
export const ANOMALY_CHECK_EVERY = 5; // N10 每 5 岗预检（2026-08-30 从 10 降到 5：上限/风控弹窗出现后最多 5 岗内发现）
export const SCREENSHOT_MAX_WIDTH = 1024; // 截图压到 1024 宽（铁律 13）
export const SCREENSHOT_QUALITY = 70; // JPEG 70（铁律 13）
/** N1 / N9 列表页（推荐/期望职位主页）。
 *  注意：必须用复数 /web/geek/jobs —— 用户 2026-08-14 实测带筛选参数（city/jobType/degree）有效；
 *  单数 /web/geek/job 是旧版路径，带参数会触发「搜索模式」返回空结果（PRD M8 记录）。 */
export const LIST_URL = 'https://www.zhipin.com/web/geek/jobs';

/**
 * 岗位分区（用于 N1 进入 与 N11 切分区，而非关键词搜索）。
 *
 * ⚠️ 重要：分区标签「每个用户都不一样」，是用户在 BOSS 设置的求职意向方向
 * （如「后端开发」「前端开发」「产品经理」…），页面上**不存在**名为
 * "推荐职位"/"期望职位"的固定按钮——那只是用户对"求职意向分类"的统称。
 * 因此这里**不写死任何分区名**，运行期完全由 LIST_JOB_SECTIONS 从真实页面
 * 扫描出顶部的全部 tab，再逐个遍历。任何硬编码分区名都会导致永远点不到。
 */

// ============================================================================
// 配置中心选项集合（Options 页多选 / 单选用的枚举）
// ============================================================================

/** 求职类型（单选）—— 按用户最新要求分为全职/兼职/实习 */
export const IDENTITY_OPTIONS: Array<{ value: 'fulltime' | 'parttime' | 'intern'; label: string }> = [
  { value: 'fulltime', label: '全职' },
  { value: 'parttime', label: '兼职' },
  { value: 'intern', label: '实习' },
];

/** 学历（多选） */
export const EDUCATION_OPTIONS: string[] = [
  '大专',
  '本科',
  '硕士',
  '博士',
  '不限',
];

/** Boss 活跃度（多选） */
export const BOSS_ACTIVE_OPTIONS: string[] = [
  '正在活跃',
  '刚刚活跃',
  '今日活跃',
  '昨日活跃',
  '本周活跃',
];

/** 薪资单位（多选）：月薪 / 日薪 / 时薪；筛选时符合任一单位即通过 */
export const SALARY_UNIT_OPTIONS: Array<{ value: 'monthly' | 'daily' | 'hourly'; label: string }> = [
  { value: 'monthly', label: '月薪' },
  { value: 'daily', label: '日薪' },
  { value: 'hourly', label: '时薪' },
];

/** 工作年限（单选，含不限） */
export const EXPERIENCE_OPTIONS: Array<{ value: number; label: string }> = [
  { value: -1, label: '不限' },
  { value: 0, label: '应届 / 在校' },
  { value: 1, label: '1 年以上' },
  { value: 3, label: '3 年以上' },
  { value: 5, label: '5 年以上' },
  { value: 10, label: '10 年以上' },
];

/** 兼职专属：结算方式（单选；空/不限 = 不限） */
export const PARTTIME_PAYMENT_OPTIONS: string[] = ['不限', '日结', '周结', '月结', '完工结'];

/** 兼职专属：兼职时间（单选；空/不限 = 不限） */
export const PARTTIME_TIME_OPTIONS: string[] = [
  '不限',
  '周末/节假日',
  '寒暑假',
  '短期兼职',
  '长期兼职',
  '工作日',
  '夜班',
];

/** 开场白模板模式（单选） */
export const TEMPLATE_MODE_OPTIONS: Array<{ value: 'default' | 'custom' | 'ai'; label: string }> = [
  { value: 'default', label: '默认模板' },
  { value: 'custom', label: '自定义模板' },
  { value: 'ai', label: 'AI 生成' },
];

/** LLM 协议类型 */
export const PROTOCOL_OPTIONS: Array<{ value: 'openai' | 'anthropic' | 'custom' | 'gemini'; label: string }> = [
  { value: 'openai', label: 'OpenAI 兼容' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'gemini', label: 'Gemini' },
  { value: 'custom', label: '自定义' },
];

/** 默认开场白模板（D2 走 default 模式时使用，阶段 4 实际由 LLM 生成，此处为兜底展示） */
export const DEFAULT_OPENING_TEMPLATE =
  '您好，看到贵司【{job_title}】岗位与我的背景较为契合，{highlight}，希望能有机会进一步沟通。';
