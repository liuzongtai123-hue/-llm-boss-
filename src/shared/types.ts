// ============================================================================
// 全局类型契约 —— 整个系统的骨架
// 五个决策节点（D1-D5）的输入输出必须先定型，实现层才能照着写。
// 身份类型按用户最新要求分为：全职 / 兼职 / 实习。
// ============================================================================

/* ---------- 决策节点标识 ---------- */
export type DecisionNode = 'D1' | 'D2' | 'D3' | 'D4' | 'D5' | 'D6' | 'D7';

/* ---------- 统一决策结果包装 ---------- */
export interface DecisionResult<T> {
  node: DecisionNode;
  data: T;
  raw: string; // LLM 原始返回，便于排查
  latencyMs: number;
  fromCache: boolean;
}

/* ---------- 身份类型（用户最新要求：全职/兼职/实习） ---------- */
export type IdentityType = 'fulltime' | 'parttime' | 'intern';

/** 薪资单位：月薪 / 日薪 / 时薪（求职期望中可分别设置范围） */
export type SalaryUnit = 'monthly' | 'daily' | 'hourly';

/** 单个薪资单位的范围；未启用则该单位不出现在 salary_ranges 中 */
export interface SalaryRange {
  min: number; // 下限（0 表示不限制下限）
  max: number; // 上限（0 表示不限制上限）
}

/* ---------- 岗位简述（D1 输入 / D2 输入 / JD 提取产物） ---------- */
export interface JobBrief {
  job_index: number;
  job_key: string; // hashJobKey(company, title)，去重主键
  url: string;
  job_title: string;
  company_name: string;
  salary_range: string; // 原文，如 "15-25K·14薪"（注意：BOSS 用 @font-face 字体编码，textContent 可能是乱码）
  city: string;
  boss_active: string;
  jd_text: string;
  jd_fingerprint: string;
  /** 薪资元素在视口内的位置 + 视口宽高（D1 视觉判定用，SW 据此裁剪截图） */
  salary_rect?: {
    x: number;
    y: number;
    width: number;
    height: number;
    vw: number; // 视口宽（CSS px），截图坐标换算用
    vh: number;
  };
  /**
   * 岗位详情页完整 URL（含 securityId），在 N4 提取 JD 时从右侧面板「查看更多信息」读取。
   * 用于 N7 新标签页详情投递，避免发送时右侧面板已切到其它岗位导致 URL 错位、重复投递同一岗位。
   */
  detail_url?: string;
  /**
   * 本岗位卡片所在处的页面滚动位置（CSS px），N4 提取时记录。
   * 用途：薪资截图为了拍清薪资可能临时把页面滚到别处（旧实现 block:'center'
   * 会把页面一路拉回顶部，导致列表发现进度丢失、下一轮从第一屏重扫）。
   * SW 截完图后按此值把页面复位，保证「页面停在的岗位 = 正在处理的岗位」。
   */
  anchor_scroll_y?: number;
}

/* ----------- 异常预检信号（Content Script 只出「疑似」，结论由 D4 给） -----------
 * suspected_login_expired / suspected_captcha：疑似，需 D4 看截图定性
 * daily_limit_reached：页面明示的事实文案，但是否停机仍由 D4 + 编排器决定
 */
export type AnomalySignal = 'suspected_login_expired' | 'suspected_captcha' | 'daily_limit_reached';

/* ---------- D1 岗位筛选（批量，纯文本） ---------- */
export interface D1Input {
  user_config: {
    job_keywords: string[];
    salary_ranges: Partial<Record<SalaryUnit, SalaryRange>>; // 各单位独立范围，启用即参与筛选
    experience_years: number; // -1 表示不限
    boss_active_filter: string[];
    cities?: string[]; // 多选；缺省/空数组表示不限城市（由 D1 大模型筛岗）
    education?: string[]; // 多选；缺省/空数组表示不限学历
    identity_type?: IdentityType; // 全职/兼职/实习
  };
  resume_summary: string;
  jobs: JobBrief[]; // 一次 3-5 个
  /** 薪资区域截图（渲染后的真实薪资，因 BOSS 字体编码导致文本乱码，视觉判定为准） */
  salary_screenshots?: Array<{ job_index: number; data_url: string }>;
}
export interface D1Output {
  results: Array<{
    job_index: number;
    match: boolean;
    reason: string;
    confidence: number; // 0-1
    /**
     * 薪资视觉通道（架构分层 2026-08-23）：LLM 从薪资截图中读出的岗位薪资原文
     * （如 "150-200元/天"）。仅乱码岗位（salary_range 无法解析）需要输出；
     * 系统拿到后用它做确定性区间裁决，LLM 不再负责薪资算术。
     * 文本可读薪资岗位可为空/缺省。
     */
    salary_text?: string;
  }>;
}

/* ---------- D2 开场白（带缓存，纯文本） ---------- */
export interface ResumeFacts {
  raw_text: string; // 完整原文（C1 必须每轮从 IndexedDB 重载）
  identity_type: IdentityType;
  summary: string; // 给 LLM 的摘要
  highlights?: string[];
}
export interface D2Input {
  job: JobBrief;
  resume_facts: ResumeFacts;
  identity_type: IdentityType;
}
export type D2Output = string; // 开场白正文（≤300 字）

/* ---------- D3 发送校验（截图，仅 DOM 失败时调用） ---------- */
export interface D3Input {
  screenshot: string; // dataURL
  context: {
    bubble_count_before: number;
    opening_prefix: string; // 开场白前 20 字
  };
}
export interface D3Output {
  sent: boolean;
  error_type: 'silent_blocked' | 'input_lost' | 'button_disabled' | 'unknown' | null;
}

/* ---------- D4 异常检测（截图，仅规则预检命中时调用） ---------- */
export interface D4Input {
  screenshot: string;
  signal: string; // 规则预检命中的信号描述
}
export interface D4Output {
  is_risk: boolean;
  type: 'login_expired' | 'captcha' | 'daily_limit' | 'false_alarm' | 'unknown';
  action: 'pause_and_notify' | 'terminate' | 'continue';
}

/* ---------- D5 标签切换（纯文本，极少调用） ---------- */
export interface D5Input {
  current_tag: string;
  stats: { scanned: number; matched: number; sent: number; skipped: number };
  available_tags: string[];
  user_config: { job_keywords: string[]; target_count: number; total_sent: number };
}
export interface D5Output {
  next_tag: string | null;
  reason: string;
}

/* ---------- D7 分区标签视觉定位（截图+视觉，纯 LLM 决策，无代码层实现） ----------
 * 设计哲学（PRD）：代码只告诉 LLM「要切换分区」，怎么干（点哪个 tab、坐标在哪）
 * 完全由 LLM 视觉决定。彻底摒弃代码层的 DOM 扫描（listJobSectionTabs）与文本匹配
 * （findSectionTab）—— 那套因选择器/标签名千变万化而脆弱。
 * 流程：运行时截图顶部导航区 → D7 视觉模型认读真实 tab 文字 + 选中态 + 归一化坐标
 * → 代码只负责把坐标换算成像素点（CLICK_AT，真实 Pointer 序列）并执行，不做任何业务判断。
 * current_label：LLM 从截图高亮/下划线识别的「当前选中分区」（代码据此去重，不预知名字）。
 * next_label + bbox_frac：LLM 选出的「下一个要点的分区」及其在截图中的坐标。
 */
export interface D7Input {
  /** 当前列表页截图（dataURL，已压缩到 1024 宽） */
  screenshot: string;
  /** 当前已激活的分区标签（可选，由运行时从页面读到的真实文字，供模型参考） */
  current_tag?: string;
  /** 已经投过/已经切过的分区名列表（代码维护的去重集合，仅供 LLM 排除、避免原地打转） */
  switched_tags?: string[];
  /** 文本扫描未命中的上下文提示（可选） */
  hint?: string;
  /**
   * 确认模式：true 时 LLM 只需回答「当前选中的分区叫什么」（current_label），
   * next_label/bbox_frac 可为 null。用于点击后二次截图验证是否真的切过去了。
   */
  confirm_only?: boolean;
}
export interface D7Output {
  /** 是否还有可切换的未投分区（found=false 表示已遍历完，任务可结束） */
  found: boolean;
  /** 当前截图中选中的分区文字（LLM 从视觉高亮/下划线识别；可能为空） */
  current_label: string | null;
  /** 建议切换到的下一个分区文字（与 current 不同、不在 switched_tags 中；无则 null） */
  next_label: string | null;
  /** 该分区在截图中的位置（归一化 0..1，x/y/w/h），代码据此换算像素点击 */
  bbox_frac: { x: number; y: number; w: number; h: number } | null;
  /** 决策理由（可观测） */
  reason: string;
}

/* ---------- D6 页面操作决策（LLM 决定"点哪里、怎么点"，阶段 8 N2 用） ---------- */
/** 页面可交互元素快照（CS 侧只读收集，供 D6 决策） */
export interface UiActionSnapshotItem {
  index: number;
  /** 元素可见文本（≤24 字，已去重） */
  text: string;
  /** 元素标签名（BUTTON/A/SPAN/LI/DIV…） */
  tag: string;
  /** 是否处于选中态（selected/active/checked/aria-selected） */
  selected: boolean;
  /** 是否位于当前打开的弹窗/下拉面板内（帮助 LLM 区分入口按钮与弹窗选项） */
  inPopup?: boolean;
}

/* ---------- N2 URL 参数导航筛选（2026-08-14 起替代 D6 页面操作的主路径） ----------
 * BOSS 搜索页（/web/geek/jobs）支持用 URL 参数直接筛选。
 * ⚠️ PRD 两层架构：URL 参数只承载「第一层 BOSS 页面筛选器」的 城市/求职类型/学历；
 *    薪资、经验属于「第二层 D1 LLM 决策」，不走 URL。
 * 编码映射见 src/content/boss-url.ts（用户实测 + 多个 GitHub 项目交叉验证）。
 */
export interface JobSearchFilters {
  /** 城市编码（单选，如 101010100=北京） */
  city?: string;
  /** 求职类型编码（1901=全职 / 1902=实习 / 1903=兼职） */
  jobType?: string;
  /** 学历编码，逗号多选（如 203,202=本科,大专） */
  degree?: string;
}
export interface D6Input {
  /** 当前目标，如「在筛选栏选中 求职类型=全职」 */
  goal: string;
  /** 当前第几步（1-based） */
  step: number;
  /** 页面当前可交互元素快照 */
  snapshot: UiActionSnapshotItem[];
  /** 之前几步做了什么（最近 5 条），供 LLM 避免原地打转 */
  history: string[];
}
export interface D6Output {
  action: 'click' | 'hover' | 'esc' | 'done' | 'fail';
  /** click/hover 时：目标元素文本（必须来自 snapshot） */
  target_text?: string;
  /** 点击后等待毫秒（默认 400） */
  wait_ms?: number;
  /** 决策理由（可观测） */
  reason?: string;
  /**
   * action=done 时必填：完成证据 = 当前快照中**已选中（selected=true）**、
   * 且与目标值一致的元素文本。编排器会机械校验该文本在快照中确实 selected=true，
   * 校验不通过则驳回 done 并继续操作——防止 LLM 未真正选中就宣称完成。
   */
  evidence_text?: string;
}

/* ============================================================================
 * LLM 配置
 * - 持久化形态：apiKey 以密文存储（C4 AES-GCM），故字段为 encryptedApiKey。
 * - 运行时形态：由 storage 层解密后注入 adapter，adapter 内部只持有明文 apiKey。
 * ============================================================================ */
export interface LLMConfig {
  protocol: 'openai' | 'anthropic' | 'custom' | 'gemini';
  baseUrl: string;
  encryptedApiKey: string; // AES-GCM 密文（C4），绝不明文落盘
  model: string;
  supportsVision: boolean;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
  customHeaders?: Record<string, string>;
  /** 自定义协议专属：用户提供的请求体模板（JSON 对象），与默认 OpenAI 兼容字段深合并 */
  customBodyTemplate?: Record<string, unknown>;
}

/* ============================================================================
 * 存储层实体（9 张 Dexie 表）
 * 表清单：resumes / configs / jobs / matches / sent_records /
 *        tasks / templates / llm_cache / daily_communicated_jobs
 * 任务断点状态（保活恢复）复用 tasks 表的 state 字段，不另开表，凑齐「9 张表」。
 * ============================================================================ */

export interface ResumeRecord {
  id: string; // 'active'
  raw_text: string; // 完整原文（C1 必须保留）
  name?: string;
  education?: string[];
  skills?: string[];
  experience_years?: number;
  highlights?: string[];
  summary: string;
  updatedAt: number;
}

export interface ConfigRecord {
  id: string; // 'default'
  job_keywords: string[];
  /** 关键词黑名单：岗位标题包含任一黑名单词 → 一律判不投（硬性排除，2026-08-21 新增） */
  blocked_keywords: string[];
  salary_ranges: Partial<Record<SalaryUnit, SalaryRange>>; // 月薪/日薪/时薪各自独立范围，启用即参与筛选
  experience_years: number; // -1 表示不限
  boss_active_filter: string[];
  identity_type: IdentityType;
  education: string[]; // 多选
  cities: string[]; // 多选
  /** 兼职模式（identity_type='parttime'）专属筛选：结算方式（单选，空数组=不限） */
  parttime_payment?: string[];
  /** 兼职模式专属筛选：兼职时间（单选，空数组=不限） */
  parttime_time?: string[];
  target_count: number;
  daily_limit: number;
  llm: LLMConfig;
  template_mode?: 'default' | 'custom' | 'ai';
  opening_template?: string;
  /** AI 生成模式：用户自定义的开场白生成指令（注入 D2 提示词，如"突出实习时长与到岗时间"） */
  opening_instruction?: string;
  quota_warn_threshold?: number; // 高级：今日累计达此数弹配额预警
  updatedAt: number;
}

export interface JobRecord {
  jobKey: string; // hashJobKey(company, title) —— 去重主键
  url: string;
  title: string;
  company: string;
  city: string;
  salary: string; // 原文
  bossActive: string;
  jdText: string;
  jdFingerprint: string;
  status: 'discovered' | 'filtered' | 'matched' | 'sent' | 'skipped' | 'failed';
  discoveredAt: number;
  lastCommunicatedAt?: number;
}

export interface MatchRecord {
  id: string; // jobKey + ':' + round
  jobKey: string;
  job_index: number;
  match: boolean;
  reason: string;
  confidence: number;
  createdAt: number;
}

export interface SentRecord {
  id: string; // jobKey + ':' + round
  jobKey: string;
  opening_message: string;
  sent: boolean;
  sentAt: number;
  error_type?: string | null;
}

export interface TaskRecord {
  id: string;
  status: 'idle' | 'running' | 'paused' | 'terminated' | 'done';
  startedAt: number;
  endedAt?: number;
  processed: number;
  sent: number;
  skipped: number;
  failed: number;
  current_tag?: string;
  // 断点恢复用的节点状态（保活持久化，阶段 8 填充）
  state?: Record<string, unknown>;
  /** 暂停原因（D4 pause_and_notify 记录：login_expired / captcha；UI 据此显示对应的「继续」按钮） */
  pause_reason?: string;
  /** 任务终态生成的最终报告（阶段 10），可经 GET_STATE 回传导出 */
  final_report?: { markdown: string; json: string };
}

export interface TemplateRecord {
  id: string;
  type: 'default' | 'custom' | 'ai';
  content: string;
  updatedAt: number;
}

export interface CacheRecord {
  cacheKey: string; // 含 JD 指纹（C2）
  node: DecisionNode;
  content: string; // D2 骨架 / 正文
  createdAt: number;
}

export interface DailyCommRecord {
  jobKey: string;
  date: string; // YYYY-MM-DD，跨天归零（C5）
  count: number;
}
