// ============================================================================
// BOSS 页面选择器集中管理（TECH_STACK 8.1 / 工程约束 3）
//
// 本文件是**唯一**允许出现 BOSS 页面 CSS 选择器的地方。
// 页面改版时只改这里，其余所有 content 模块通过 SEL.xxx 引用。
//
// 校准状态标记：
//   ✅ = 已通过真机校准（列表页 2026-08-11 / 聊天页 2026-08-12）
//   ⚠  = 仍需真机校准（详情页尚未导出结构样本）
//
// 真实卡片 DOM 层级（2026-08-11 列表页确认）：
//   div.card-area
//     div.job-card-wrap(.active)
//       li.job-card-box
//         img.job-tag-icon
//         div.job-info
//           div.job-title.clearfix
//             a.job-name (href="/job_detail/...")
//             span.job-salary
//           ul.tag-list > li (经验/学历)
//         div.job-card-footer
//           a.boss-info(.is-anonymous)
//             div.boss-logo > img + span.boss-online-icon
//             span.boss-name
//           span.company-location
//
// 真实聊天页 DOM 层级（2026-08-12 对话详情页确认）：
//   div.chat-container.page-container
//     div.chat-wrap
//       div.list-warp.v2               —— 左侧会话列表
//       div.chat-conversation           —— 右侧对话面板
//         div.top-info-content          —— 顶部对方信息
//           div.base-info
//             span.name-text            —— 对方姓名
//             .chat-online-stats        —— 在线状态
//         div.message-content           —— 消息区
//           ul.im-list > li.message-item(.item-friend / .item-myself)
//         div.message-controls          —— 输入区
//           div.chat-im.chat-editor
//             div.chat-controls         —— 工具栏（表情/文件/简历/电话/微信）
//             div.editor-container
//               div.chat-input          —— 输入框（contenteditable）
//               div.chat-op
//                 button.btn-v2.btn-sure-v2.btn-send(.disabled) —— 发送按钮
//
// 真实详情面板 DOM 层级（2026-08-12 列表页右侧面板确认）：
//   div.recommend-result-job.clearfix    —— 左右分栏父容器
//     div.job-list-container             —— 左侧岗位列表
//     div.job-detail-container           —— 右侧详情面板
//       div.job-detail-box
//         div.job-detail-header
//           div.job-header-info
//             div.job-detail-info
//               span.job-name            —— 岗位名（span，非 a）
//               span.job-salary          —— 薪资（同卡片 class）
//             ul.tag-list > li           —— 城市 / 周期 / 学历
//           div.job-detail-op.clearfix
//             a.op-btn.op-btn-like       —— 收藏
//             a.op-btn.op-btn-chat       —— 立即沟通
//         div.job-detail-body
//           h3.title                     —— 「职位描述」
//           ul.job-label-list > li       —— 技能标签
//           p.desc                       —— JD 正文（内含 style 反爬噪声）
//           div.job-boss-info
//             h2.name + span.boss-active-time —— Boss 名 + 活跃时间
//             div.boss-info-attr         —— 「公司名 · Boss头衔」
//           div.job-address
//             p.job-address-desc         —— 工作地址
// ============================================================================

export const SEL = {
  /** 列表页岗位卡片 ✅ */
  jobCard: '.card-area',
  /** 城市/地区（铁律 B6，禁止 indexOf 整页文本）✅ 列表页 .company-location */
  jobArea: '.company-location',
  /** JD 正文（右侧详情面板 p.desc）✅ 2026-08-12 真机确认 */
  jdText: '.job-detail-body p.desc',
  /** 聊天输入框 ✅ 2026-08-12 真机确认：div.chat-input（contenteditable） */
  chatInput: '.chat-input',
  /** 发送按钮 ✅ 2026-08-12 真机确认：button.btn-v2.btn-sure-v2.btn-send */
  sendButton: 'button.btn-send',
  /** 列表页筛选器容器 ⚠ 待校准（非卡片区域，尚未导出结构） */
  filterBar: '.filter-box',
  /** 详情面板「立即沟通」按钮 ✅ 2026-08-12 真机确认：a.op-btn-chat */
  startChatBtn: '.op-btn-chat',
} as const;

/* ---------------------------------------------------------------------------
 * 扩展选择器（阶段 6/7 使用）
 * 带 ⚠ 的条目为「需真机校准」，请用诊断面板核对命中数后再依赖。
 * ------------------------------------------------------------------------- */
export const SEL_EXT = {
  /* ---- 列表页 ✅（2026-08-11 真机校准） ---- */
  /** 岗位列表容器（滚动与 MutationObserver 的观察目标）✅ */
  jobListContainer: '.job-list-container',
  /** 列表页/筛选栏就绪判定（页面筛选前置等待用，任一命中即认为页面就绪）⚠ */
  listReadySelector:
    '.job-list-container, .filter-box, .recommend-job-btn-box, .expect-position-list',
  /** 推荐职位列表 UL ✅ */
  recJobList: 'ul.rec-job-list',
  /** 卡片外层包装（可带 .active 表示选中态）✅ */
  jobCardWrap: '.job-card-wrap',
  /** 卡片主体 LI ✅ */
  jobCardBox: 'li.job-card-box',
  /** 岗位信息区（含 job-name + salary + tags）✅ */
  jobInfo: '.job-info',
  /** 岗位标题行（含 job-name + salary）✅ */
  jobTitleRow: '.job-title',
  /** 卡片内岗位名（<a> 链接到详情页）✅ */
  jobName: 'a.job-name',
  /**
   * 卡片内薪资文本 ✅
   * 注意：BOSS 使用自定义 @font-face 编码数字（例：300-500→PUA byte），
   * textContent 返回编码后字符，readText 不做字体解码。
   * 浏览器渲染时字体映射正常显示，但脚本读到的 textContent 是编码值。
   */
  jobSalary: '.job-salary',
  /** 卡片内标签列表容器（经验 / 学历）✅ */
  jobTags: 'ul.tag-list',
  /** 卡片底部区域（公司/Boss 信息行）✅ */
  jobCardFooter: '.job-card-footer',
  /** 卡片内公司/Boss 名（span.boss-name）✅ */
  companyName: '.boss-name',
  /** 卡片内 Boss 信息容器（a.boss-info，可带 .is-anonymous）✅ */
  bossInfo: 'a.boss-info',
  /** Boss 在线/活跃图标（span.boss-online-icon）✅ */
  bossActive: '.boss-online-icon',
  /** 卡片跳转链接（a.job-name 即为详情页链接）✅ */
  jobLink: 'a.job-name',
  /** 卡片内城市/地点 ✅ */
  companyLocation: '.company-location',
  /** 猎头标签图标 ✅ */
  jobTagIcon: 'img.job-tag-icon',

  /* ---- 分类标签栏 ⚠ ---- */
  /**
   * 顶部「求职期望①/②…」标签容器 ⚠ 已按 2026-08-20 真机结构重写
   * 历史命中：.job-recommend-main .expect-list / .recommend-job-btn-box / .expect-position-list
   * 当前 BOSS 真机结构（overseas/普通列表页均确认）：
   *   .expect-list(.has-add / .has-more) ⊂ .c-expect-select ⊂ .expect-and-search ⊂ .page-jobs-main
   * 同一容器里混有 .expect-item（动态期望）+ .synthesis（推荐）+ 顶部 .more 入口；
   * 后续剔除 .nav / .header-nav-group / .c-filter-condition 以防整页扫描时误纳。
   */
  tagBar:
    '.expect-list',
  /** 「更多」求职意向下拉容器 ⚠ */
  moreSectionContainer: '.expect-select-filter',
  /** 「更多」求职意向下拉列表 ⚠ */
  moreSectionDropdown: 'ul.dropdown-expect-list',
  /**
   * 顶部一级导航频道容器（首页/职位/校园/海外…），不是期望职位分区，遍历时须排除
   * 实测容器（2026-08-20 真机）：
   *   - .nav  ⊂ .header-v2
   *   - .header-nav-group ⊂ UL ⊂ .nav   (子组如「校园」)
   * 历史类名 .job-menu-list 已不存在
   */
  navMenuContainer: '.nav, .header-nav-group',
  /**
   * 「薪资 X-Y 元/天」「学历本科」这类**筛选条件**所在容器，不是分区，遍历时须排除。
   * 实测容器（2026-08-20 真机）：.c-filter-condition ⊂ .filter-condition
   */
  filterConditionContainer: '.c-filter-condition, .filter-condition',
  /** 卡片内标签项（技能/经验/学历 tag）✅ 如「4天/周」「3个月」「本科」「大模型算法」 */
  tagItem: '.tag-list li, .job-info .tag-list li',

  /* ---- 详情面板 ✅（2026-08-12 真机校准，右侧 job-detail-container） ---- */
  /** 右侧详情面板根容器 ✅ */
  jobDetailContainer: '.job-detail-container',
  /** 详情面板内容盒 ✅ */
  jobDetailBox: '.job-detail-box',
  /** 详情面板头部（含岗位名/薪资/标签/操作按钮）✅ */
  jobDetailHeader: '.job-detail-header',
  /** 岗位名 + 薪资行 ✅ */
  jobDetailInfo: '.job-detail-info',
  /** 详情面板岗位名（span.job-name，非卡片的 a.job-name）✅ */
  jobTitle: '.job-detail-info .job-name',
  /** 详情面板薪资（span.job-salary，与卡片同 class 但在详情容器内）✅ */
  jobDetailSalary: '.job-detail-info .job-salary',
  /** 详情面板城市标签（tag-list 第一个 li）✅ */
  jobDetailArea: '.job-detail-header .tag-list li:first-child',
  /** 详情面板标签列表（城市/周期/学历）✅ */
  jobDetailTagList: '.job-detail-header .tag-list',
  /** 操作栏（收藏 + 立即沟通）✅ */
  jobDetailOp: '.job-detail-op',
  /** 右侧面板「查看更多信息」按钮（href 含 securityId，用于新标签页详情投递） */
  jobDetailMoreBtn: '.job-detail-container a.more-job-btn, .job-detail-container a[href*="job_detail"]',
  /** 详情面板正文区 ✅ */
  jdDetailBody: '.job-detail-body',
  /** 技能标签列表 ✅ */
  jobLabelList: '.job-label-list',
  /** Boss 活跃时间文本（span.boss-active-time）✅ */
  bossActiveTime: '.boss-active-time',
  /** 「公司名 · Boss头衔」组合文本 ✅ */
  bossInfoAttr: '.boss-info-attr',
  /** 工作地址描述 ✅ */
  jobAddressDesc: '.job-address-desc',
  /** 详情面板公司信息（从 boss-info-attr 解析）✅ */
  companyInfo: '.job-boss-info .boss-info-attr',
  /**
   * 沟通按钮候选容器（详情面板/详情页顶部按钮）。
   * 用于 detectChatButtonState 判定「立即沟通 / 继续沟通」——"继续沟通"=已沟通过，必须跳过。
   * ⚠ 铁律：选择器必须集中在本文件，业务代码不得出现裸选择器字面量（iron-rules 约束 3）。
   */
  chatButtonCandidates:
    '.op-btn-chat, .job-detail-op a, .job-detail-header a, .job-detail-box a, .job-op a, a[class*="chat"], a[class*="op-btn"]',
  /** 左侧列表中当前选中卡片的包装器（带 .active）✅ */
  activeJobCardWrap: '.job-card-wrap.active',

  /* ---- 聊天页 ✅（2026-08-12 真机校准） ---- */
  /** 聊天页主容器（含左侧会话列表 + 右侧对话面板）✅ */
  chatMessageList: '.chat-container',
  /** 右侧对话面板容器 ✅ */
  chatConversation: '.chat-conversation',
  /** 对话页顶部对方信息区（含姓名 + 在线状态 + 岗位信息）✅ */
  chatTopInfo: '.top-info-content',
  /** 顶部对方姓名（span.name-text）✅ */
  chatPeerName: '.name-text',
  /** 顶部对方在线状态图标 ✅ */
  chatOnlineStatus: '.chat-online-stats',
  /** 消息列表 ul（含所有消息 li）✅ */
  messageListUl: 'ul.im-list',
  /** 单条消息 li（.item-friend 为对方，.item-myself 为己方）✅ */
  messageItemLi: '.message-item',
  /** 消息时间戳 span ✅ */
  messageTime: '.time',
  /** 己方发出的消息气泡（.message-item.item-myself 与 .item-friend 对称）✅ */
  chatMyMessage: '.message-item.item-myself .text, .item-myself .text',
  /** 己方消息 li 元素（用于计数"我发出的气泡数量"）✅ */
  chatMyBubble: '.message-item.item-myself',
  /** 输入区容器（含工具栏 + 输入框 + 发送按钮）✅ */
  chatEditor: '.chat-im',
  /** 工具栏（表情/文件/简历/电话/微信按钮）✅ */
  chatToolbar: '.chat-controls',
  /** 输入框 + 发送按钮容器 ✅ */
  editorContainer: '.editor-container',
  /** 发送操作栏（提示文字 + 发送按钮）✅ */
  chatOp: '.chat-op',

  /* ---- 风控 / 噪声 ---- */
  /**
   * 真风控滑块容器（配合文案双重判定，仍只出「疑似」信号）
   * 注意：元素存在 ≠ 风控，必须同时可见，见 anomaly-signal.ts
   */
  riskSlider:
    '.geetest_panel_box, .geetest_holder, .nc-container, #nc_1_wrapper, [class*="verify-slider"], [class*="slider-verify"]',
  /**
   * 页面噪声区（铁律 B9）：底部常驻「安全提示」与首页轮播。
   * 这两块**不是**风控，预检时会把它们的文本从整页文本里剔除。
   */
  noiseRegions:
    '[class*="omnibus-slider"], [class*="safety-tip"], [class*="safe-tips"], .job-safety-tips, .warning-tips, footer, .footer-wrap, .job-footer',
} as const;

/** 底部「安全提示」标题的文案特征（B9 白名单，剔除噪声用） */
export const NOISE_HEADING_RE = /安全提示|防骗|请勿(轻信|缴纳|向)|温馨提示/;

/** 噪声标题所在的标题标签，命中后连同其父容器一起剔除 */
export const NOISE_HEADING_TAGS = 'h1, h2, h3, h4';

/** 所有选择器的扁平清单，供 checkSelectors() 逐条统计命中数 */
export const ALL_SELECTORS: Array<{ key: string; group: 'CORE' | 'EXT'; value: string }> = [
  ...Object.entries(SEL).map(([key, value]) => ({ key, group: 'CORE' as const, value })),
  ...Object.entries(SEL_EXT).map(([key, value]) => ({ key, group: 'EXT' as const, value })),
];

/** 需真机校准的选择器 key（checkSelectors 会高亮提示 ⚠）
 *  2026-08-11 列表页校准完成。
 *  2026-08-12 聊天对话页校准完成。
 *  2026-08-12 右侧详情面板校准完成（jdText / startChatBtn / jobTitle /
 *    jobDetailSalary / jobDetailArea / companyInfo 等全部验证命中）。
 *  仍需校准：filterBar（筛选器非卡片区域）、tagBar（顶部标签栏）。 */
export const NEEDS_CALIBRATION: readonly string[] = [
  'filterBar',    // 列表页筛选器（.filter-box 未在 dump 中出现，可能不存在或改版）
  'tagBar',       // 顶部「推荐/期望职位」标签容器（需列表页非卡片区 dump）
];
