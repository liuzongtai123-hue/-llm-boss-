// ============================================================================
// debug-fixtures.ts —— 调试台样例数据（仅供 Options 调试台使用，不参与生产流程）
//
// 这些样例刻意覆盖"应该匹配 / 薪资不达标 / 经验不符 / 完全跨领域"四种情形，
// 用来检验 D1 的 reason 是不是具体（能说出是技能对口还是薪资低），而不是空泛的"不匹配"。
// ============================================================================
import type { JobBrief, ResumeFacts, D5Input } from '../shared/types';
import { hashJobKey, jdFingerprint } from '../shared/utils';

function mkJob(
  i: number,
  company: string,
  title: string,
  salary: string,
  city: string,
  active: string,
  jd: string,
): JobBrief {
  return {
    job_index: i,
    job_key: hashJobKey(company, title),
    url: `https://www.zhipin.com/job_detail/debug-${i}.html`,
    job_title: title,
    company_name: company,
    salary_range: salary,
    city,
    boss_active: active,
    jd_text: jd,
    jd_fingerprint: jdFingerprint(jd),
  };
}

/** D1 样例：4 个岗位，预期 1 匹配 / 3 各因不同原因不匹配 */
export const SAMPLE_JOBS: JobBrief[] = [
  mkJob(
    0,
    '星河网络科技',
    '前端开发工程师',
    '18-28K·14薪',
    '深圳',
    '刚刚活跃',
    '岗位职责：负责公司 B 端管理后台的前端开发与性能优化。任职要求：1) 3 年以上前端经验；2) 精通 React、TypeScript，熟悉 Vite 构建；3) 有 Ant Design 中后台项目经验；4) 熟悉 ECharts 数据可视化优先。',
  ),
  mkJob(
    1,
    '慧通信息',
    '前端开发工程师',
    '6-9K',
    '深圳',
    '本周活跃',
    '岗位职责：维护公司官网及活动页。任职要求：1) 熟悉 HTML/CSS/JavaScript；2) 会用 Vue 或 React 之一；3) 有响应式布局经验；4) 接受偶尔加班。',
  ),
  mkJob(
    2,
    '云启数据',
    '前端架构师',
    '40-60K·16薪',
    '北京',
    '正在活跃',
    '岗位职责：负责集团前端技术体系顶层设计、微前端架构落地、跨部门技术治理。任职要求：1) 8 年以上前端经验，其中 3 年以上架构或团队负责经验；2) 主导过千万级 DAU 产品的前端重构；3) 有自研框架或开源项目经验。',
  ),
  mkJob(
    3,
    '恒安人力',
    '销售代表（教育行业）',
    '8-15K',
    '深圳',
    '今日活跃',
    '岗位职责：负责教育培训课程的电话邀约与到店转化，完成月度业绩指标。任职要求：1) 大专及以上学历；2) 有销售或客服经验优先；3) 抗压能力强，接受业绩考核；4) 普通话标准。',
  ),
];

/** D2 样例简历（用户没填简历时的兜底，实际调试台会优先用你在"简历"页存的真实简历） */
export const SAMPLE_RESUME: ResumeFacts = {
  raw_text:
    '李某，前端开发工程师，4 年经验，本科。技能：React、TypeScript、Vite、Ant Design、ECharts、Node.js。项目经历：1) 主导某电商中后台重构，用 React 18 + TS 重写 60+ 页面，首屏从 3.2s 降到 1.1s；2) 独立开发数据看板系统，基于 ECharts 封装 20+ 图表组件，被 3 个业务线复用；3) 搭建团队组件库与 CI 流水线，发布效率提升 40%。',
  identity_type: 'fulltime',
  summary:
    '4 年前端开发经验，精通 React + TypeScript，主导过中后台重构（首屏 3.2s→1.1s）与 ECharts 数据看板组件库建设。',
  highlights: [
    '主导电商中后台重构，React 18 + TS 重写 60+ 页面，首屏 3.2s→1.1s',
    '独立开发 ECharts 数据看板，封装 20+ 图表组件被 3 条业务线复用',
    '搭建组件库与 CI 流水线，发布效率提升 40%',
  ],
};

/** D5 样例：推荐列表已耗尽，让模型在剩余期望标签里挑下一个 */
export const SAMPLE_D5_INPUT: D5Input = {
  current_tag: '推荐',
  stats: { scanned: 120, matched: 8, sent: 8, skipped: 112 },
  available_tags: ['前端开发工程师', 'Web前端', 'React开发', '数据可视化'],
  user_config: { job_keywords: ['前端', 'React', 'TypeScript'], target_count: 30, total_sent: 8 },
};

/** 解析器三形态样例：裸 JSON / ```json 包裹 / 带前言解释 */
export const MALFORMED_SAMPLES: Array<{ label: string; raw: string }> = [
  {
    label: '① 裸 JSON（无任何包裹）',
    raw: '{"results":[{"job_index":0,"match":true,"reason":"React+TS 技能完全对口，薪资 18-28K 达标","confidence":0.92}]}',
  },
  {
    label: '② ```json 代码块包裹',
    raw: '```json\n{\n  "results": [\n    {"job_index": 0, "match": false, "reason": "薪资 6-9K 低于期望下限", "confidence": 0.88}\n  ]\n}\n```',
  },
  {
    label: '③ 带前言解释 + 尾巴',
    raw: '好的，我已经分析完这些岗位。以下是我的判断结果：\n\n{"results":[{"job_index":0,"match":false,"reason":"岗位要求 8 年经验，候选人仅 4 年，差距过大","confidence":0.85}]}\n\n希望这个结果对你有帮助！',
  },
];

/** 用于"批量 10 条开场白差异化"测试的岗位变体：同领域不同公司，最容易生成雷同文案 */
export const DIVERSITY_JOBS: JobBrief[] = [
  ['星河网络', '前端开发工程师', 'React 中后台，Ant Design，性能优化'],
  ['蓝湾科技', 'Web前端工程师', 'Vue3 + TS，组件库建设，单元测试'],
  ['云启数据', '前端开发', 'ECharts 数据可视化大屏，WebGL 加分'],
  ['明途软件', '前端工程师', 'React Native 跨端，App 混合开发'],
  ['汇智信息', '高级前端', '微前端 qiankun 落地，多团队协作'],
  ['天工互联', '前端开发工程师', 'Node.js BFF 层，SSR 服务端渲染'],
  ['锐思科技', 'Web开发工程师', 'Webpack/Vite 构建优化，CI/CD'],
  ['新元数字', '前端开发', '低代码平台搭建，可视化拖拽引擎'],
  ['方舟网络', '前端工程师', 'TypeScript 类型体操，Monorepo 工程化'],
  ['久信科技', '前端开发工程师', '小程序 + H5 双端，性能与埋点'],
].map(([company, title, jd], i) =>
  mkJob(
    i,
    company,
    title,
    '15-25K·13薪',
    '深圳',
    '刚刚活跃',
    `岗位职责：${jd}。任职要求：3 年以上前端经验，熟悉现代前端工程化，有良好的代码规范意识与团队协作能力。`,
  ),
);
