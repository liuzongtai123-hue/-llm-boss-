// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import {
  ANOMALY_PATTERNS,
  collectNoiseElements,
  hasVisibleRiskSlider,
  precheckAnomaly,
  precheckAnomalyDetail,
  stripNoise,
} from './anomaly-signal';

/** BOSS 列表页的常见骨架：主内容 + 底部常驻安全提示 + 首页轮播（后两者是噪声） */
const NORMAL_PAGE = `
  <div class="job-list-container">
    <div class="job-card-wrapper">
      <span class="job-name">前端开发工程师</span>
      <span class="job-area">深圳·南山区</span>
      <span class="salary">18-28K·14薪</span>
    </div>
  </div>
  <div class="omnibus-slider-main">BOSS直聘安全验证体系，保障每一次沟通</div>
  <footer class="job-footer">
    <h3>安全提示</h3>
    <p>BOSS直聘严禁用人单位收取费用。如遇要求拖动滑块的钓鱼页面，请立即举报。</p>
  </footer>
`;

beforeEach(() => {
  document.body.innerHTML = '';
});

/* ========================================================================== */
describe('语义约束：只出「疑似」，不下结论', () => {
  it('信号值只有三种，前两种带 suspected_ 前缀', () => {
    const signals = ANOMALY_PATTERNS.map((p) => p.signal);
    expect(signals).toEqual([
      'suspected_login_expired',
      'suspected_captcha',
      'daily_limit_reached',
    ]);
    expect(signals.filter((s) => s.startsWith('suspected_'))).toHaveLength(2);
  });

  it('返回值里没有 isRisk / blocked 这类断言字段', () => {
    document.body.innerHTML = NORMAL_PAGE;
    const detail = precheckAnomalyDetail();
    const keys = Object.keys(detail);
    expect(keys).not.toContain('isRisk');
    expect(keys).not.toContain('blocked');
    expect(keys).toContain('signal');
  });
});

/* ========================================================================== */
describe('正常页面不误触发（铁律 B9）', () => {
  it('普通岗位列表返回 null', () => {
    document.body.innerHTML = NORMAL_PAGE;
    expect(precheckAnomaly()).toBeNull();
  });

  it('底部「安全提示」H3 与 omnibus-slider 轮播被识别为噪声并剔除', () => {
    document.body.innerHTML = NORMAL_PAGE;
    const noise = collectNoiseElements();
    expect(noise.length).toBeGreaterThan(0);

    const detail = precheckAnomalyDetail();
    expect(detail.signal).toBeNull();
    expect(detail.excludedRegions).toBeGreaterThan(0);
  });

  it('即使噪声区里出现「安全验证」「拖动滑块」字样，也不会误报', () => {
    // 轮播文案含「安全验证」、底部提示含「拖动滑块」——都在噪声区内
    document.body.innerHTML = NORMAL_PAGE;
    expect(document.body.textContent).toContain('安全验证');
    expect(document.body.textContent).toContain('拖动滑块');
    expect(precheckAnomaly()).toBeNull();
  });

  it('「安全提示」四个字本身就不在关键词表里', () => {
    const captcha = ANOMALY_PATTERNS.find((p) => p.signal === 'suspected_captcha');
    expect(captcha?.re.test('安全提示')).toBe(false);
    expect(captcha?.re.test('安全验证')).toBe(true);
  });

  it('隐藏的滑块容器不算数', () => {
    document.body.innerHTML = '<div class="geetest_panel_box" style="display:none">滑块</div>';
    expect(hasVisibleRiskSlider()).toBe(false);
    expect(precheckAnomaly()).toBeNull();
  });
});

/* ========================================================================== */
describe('真异常能被预检出来', () => {
  it('主内容出现「请按住滑块」→ suspected_captcha', () => {
    document.body.innerHTML = `
      <div class="main-content"><div class="verify-tip">请按住滑块，拖动到最右边</div></div>
      ${NORMAL_PAGE}
    `;
    expect(precheckAnomaly()).toBe('suspected_captcha');
  });

  it('「登录已过期」→ suspected_login_expired', () => {
    document.body.innerHTML = `<div class="dialog">登录已过期，请重新登录</div>${NORMAL_PAGE}`;
    expect(precheckAnomaly()).toBe('suspected_login_expired');
  });

  it('「今日沟通次数已用完」→ daily_limit_reached', () => {
    document.body.innerHTML = `<div class="toast">今日沟通次数已用完，明天再来吧</div>${NORMAL_PAGE}`;
    expect(precheckAnomaly()).toBe('daily_limit_reached');
  });

  it('BOSS 真实弹窗「您已达到沟通上限」→ daily_limit_reached（2026-08-30 回归）', () => {
    document.body.innerHTML = `
      <div class="dialog">
        <div class="dialog-title">您已达到沟通上限</div>
        <div class="dialog-content">您今天已与150位BOSS沟通，休息一下，明天再来吧~</div>
        <button>好</button>
      </div>${NORMAL_PAGE}`;
    expect(precheckAnomaly()).toBe('daily_limit_reached');
  });

  it('BOSS 真实弹窗正文「您今天已与150位BOSS沟通，休息一下，明天再来吧~」→ daily_limit_reached（命中"明天再来"）', () => {
    document.body.innerHTML = `
      <div class="toast">您今天已与150位BOSS沟通，休息一下，明天再来吧~</div>${NORMAL_PAGE}`;
    expect(precheckAnomaly()).toBe('daily_limit_reached');
  });

  it('正常列表页（含底部安全提示）不误报 daily_limit', () => {
    document.body.innerHTML = NORMAL_PAGE;
    expect(precheckAnomaly()).toBeNull();
  });

  it('命中时给出取证片段，供 D4 判定', () => {
    document.body.innerHTML = '<div class="toast">系统提示：请按住滑块完成校验</div>';
    const d = precheckAnomalyDetail();
    expect(d.signal).toBe('suspected_captcha');
    expect(d.matchedText).toContain('请按住滑块');
    expect(d.matchedBy).toBe('text:请按住滑块');
    expect(d.scannedLength).toBeGreaterThan(0);
  });
});

/* ========================================================================== */
describe('stripNoise', () => {
  it('按整行剔除噪声文本', () => {
    document.body.innerHTML = '<div class="n">拖动滑块提示语</div>';
    const el = document.querySelector('.n')!;
    const out = stripNoise('岗位列表\n拖动滑块提示语\n更多岗位', [el]);
    expect(out).not.toContain('拖动滑块');
    expect(out).toContain('岗位列表');
  });

  it('按子串剔除（无换行的 textContent 环境）', () => {
    document.body.innerHTML = '<div class="n">拖动滑块提示语</div>';
    const el = document.querySelector('.n')!;
    const out = stripNoise('岗位列表拖动滑块提示语更多岗位', [el]);
    expect(out).not.toContain('拖动滑块');
  });

  it('没有噪声元素时原样返回', () => {
    expect(stripNoise('原文', [])).toBe('原文');
  });
});
