// 求职期望 Tab：求职类型 / 学历 / 城市 / 关键词(自由填写) / 薪资(各单位独立范围) /
// 年限(含不限) / 活跃度 / 目标数 / 每日上限
// 兼职模式（identity_type='parttime'）下额外展示「结算方式 / 兼职时间」筛选
import { useEffect, useState } from 'react';
import { Field, RadioGroup, MultiChips, NumberInput, TextArea, Select } from '../ui';
import { useOptionsStore } from '../store';
import type { SalaryUnit, SalaryRange } from '../../shared/types';
import {
  IDENTITY_OPTIONS,
  EDUCATION_OPTIONS,
  BOSS_ACTIVE_OPTIONS,
  SALARY_UNIT_OPTIONS,
  EXPERIENCE_OPTIONS,
  PARTTIME_PAYMENT_OPTIONS,
  PARTTIME_TIME_OPTIONS,
} from '../../shared/constants';

export function ExpectationTab() {
  const config = useOptionsStore((s) => s.config);
  const patchConfig = useOptionsStore((s) => s.patchConfig);
  const set = <K extends keyof typeof config>(k: K, v: (typeof config)[K]) =>
    patchConfig({ [k]: v } as any);

  // 关键词输入框：用本地文本态作为唯一编辑源，避免受控 textarea 在回车时被
  // 数组 round-trip 的 filter(Boolean) 吃掉尾部空行，导致第三行无法换行。
  // 仍实时把文本解析成 job_keywords 数组供下游筛选使用。
  const [kwText, setKwText] = useState(() => (config.job_keywords ?? []).join('\n'));

  // 关键词黑名单输入框：与白名单关键词同一编辑模式（多行/逗号分隔），
  // 语义相反——岗位标题包含任一黑名单词 → 一律判不投（硬性排除）。
  const [blkText, setBlkText] = useState(() => (config.blocked_keywords ?? []).join('\n'));

  // 外部加载/重置配置时（如导入、清空），若 store 的数组与本地解析结果不一致再同步，
  // 这样不会在用户正常输入时把尾部换行又覆盖掉。
  useEffect(() => {
    const storeText = (config.job_keywords ?? []).join('\n');
    const parsedLocal = kwText
      .split(/[\n,，、]/)
      .map((x) => x.trim())
      .filter(Boolean)
      .join('\n');
    if (parsedLocal !== storeText) setKwText(storeText);
  }, [config.job_keywords]); // eslint-disable-line react-hooks/exhaustive-deps

  // 黑名单文本态与 store 双向同步（同关键词模式）
  useEffect(() => {
    const storeText = (config.blocked_keywords ?? []).join('\n');
    const parsedLocal = blkText
      .split(/[\n,，、]/)
      .map((x) => x.trim())
      .filter(Boolean)
      .join('\n');
    if (parsedLocal !== storeText) setBlkText(storeText);
  }, [config.blocked_keywords]); // eslint-disable-line react-hooks/exhaustive-deps

  // 兼职专属筛选：直接以多选数组存放（空数组=不限）。MultiChips 原生支持数组，
  // 选中「不限」等同于不选任何具体项（筛选引擎会按不限处理）。
  const setParttimePayment = (v: string[]) => set('parttime_payment', v);
  const setParttimeTime = (v: string[]) => set('parttime_time', v);

  // 薪资：每个单位独立范围，勾选即启用
  const salaryRanges = config.salary_ranges ?? {};
  const toggleSalaryUnit = (unit: SalaryUnit, on: boolean) => {
    const next = { ...salaryRanges };
    if (on) {
      if (!next[unit]) next[unit] = { min: 0, max: 0 };
    } else {
      delete next[unit];
    }
    set('salary_ranges', next);
  };
  const setSalaryRange = (unit: SalaryUnit, patch: Partial<SalaryRange>) => {
    const cur = salaryRanges[unit] ?? { min: 0, max: 0 };
    set('salary_ranges', { ...salaryRanges, [unit]: { ...cur, ...patch } });
  };

  return (
    <div className="max-w-2xl">
      <Field label="求职类型（单选）">
        <RadioGroup
          options={IDENTITY_OPTIONS}
          value={config.identity_type}
          onChange={(v) => set('identity_type', v)}
        />
      </Field>

      <Field label="学历要求（多选）">
        <MultiChips options={EDUCATION_OPTIONS} value={config.education} onChange={(v) => set('education', v)} />
      </Field>

      <Field
        label="期望城市（多选，可自定义）"
        hint="城市判定运行时会读取岗位页 .job-area，这里仅作筛选偏好。"
      >
        <MultiChips
          options={['北京', '上海', '广州', '深圳', '杭州', '成都', '武汉', '南京']}
          value={config.cities}
          onChange={(v) => set('cities', v)}
          allowCustom
        />
      </Field>

      {config.identity_type === 'parttime' && (
        <>
          <Field
            label="结算方式（兼职，可多选）"
            hint="仅在「求职类型=兼职」时生效；不勾选或仅勾「不限」表示不限定结算节奏。"
          >
            <MultiChips
              options={PARTTIME_PAYMENT_OPTIONS}
              value={config.parttime_payment ?? []}
              onChange={setParttimePayment}
            />
          </Field>

          <Field
            label="兼职时间（兼职，可多选）"
            hint="仅在「求职类型=兼职」时生效；不勾选或仅勾「不限」表示不限定兼职时段。"
          >
            <MultiChips
              options={PARTTIME_TIME_OPTIONS}
              value={config.parttime_time ?? []}
              onChange={setParttimeTime}
            />
          </Field>
        </>
      )}

      <Field
        label="关键词（自由填写）"
        hint="每行或逗号分隔一个关键词，由你自行填写，用于列表初步粗筛。"
      >
          <TextArea
            value={kwText}
            onChange={(v) => {
              setKwText(v);
              set(
                'job_keywords',
                v.split(/[\n,，、]/).map((x) => x.trim()).filter(Boolean),
              );
            }}
            rows={3}
            placeholder={'前端\n数据分析\nPython'}
          />
      </Field>

      <Field
        label="关键词黑名单（自由填写）"
        hint="每行或逗号分隔一个词。岗位标题只要包含其中任一黑名单词，一律判不投（硬性排除，优先级最高）。"
      >
          <TextArea
            value={blkText}
            onChange={(v) => {
              setBlkText(v);
              set(
                'blocked_keywords',
                v.split(/[\n,，、]/).map((x) => x.trim()).filter(Boolean),
              );
            }}
            rows={3}
            placeholder={'销售\n电话客服\n外包'}
          />
      </Field>

      <Field
        label="薪资范围（各单位独立设置）"
        hint="勾选计薪单位后分别填写范围；筛选时只要岗位的计薪单位命中任一启用单位且数值落在该范围即达标。"
      >
        <div className="space-y-2">
          {SALARY_UNIT_OPTIONS.map((opt) => {
            const unit = opt.value as SalaryUnit;
            const enabled = unit in salaryRanges;
            const range = salaryRanges[unit] ?? { min: 0, max: 0 };
            return (
              <div key={unit} className="flex items-center gap-3 rounded-md border border-gray-200 px-3 py-2">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => toggleSalaryUnit(unit, e.target.checked)}
                    className="h-4 w-4"
                  />
                  {opt.label}
                </label>
                {enabled && (
                  <>
                    <span className="text-xs text-gray-400">下限</span>
                    <input
                      type="number"
                      value={range.min}
                      min={0}
                      onChange={(e) => setSalaryRange(unit, { min: Number(e.target.value) })}
                      className="w-24 rounded border border-gray-300 px-2 py-1 text-sm"
                    />
                    <span className="text-xs text-gray-400">上限（0=不限）</span>
                    <input
                      type="number"
                      value={range.max}
                      min={0}
                      onChange={(e) => setSalaryRange(unit, { max: Number(e.target.value) })}
                      className="w-24 rounded border border-gray-300 px-2 py-1 text-sm"
                    />
                  </>
                )}
              </div>
            );
          })}
        </div>
      </Field>

      <Field label="工作年限">
        <Select
          options={EXPERIENCE_OPTIONS}
          value={config.experience_years}
          onChange={(v) => set('experience_years', v)}
        />
      </Field>

      <Field label="Boss 活跃度（多选）">
        <MultiChips
          options={BOSS_ACTIVE_OPTIONS}
          value={config.boss_active_filter}
          onChange={(v) => set('boss_active_filter', v)}
        />
      </Field>

      <Field label="目标投递数">
        <NumberInput
          value={config.target_count}
          onChange={(v) => set('target_count', v)}
          suffix="个"
          min={1}
          max={1000}
        />
      </Field>

      <Field label="每日上限">
        <NumberInput
          value={config.daily_limit}
          onChange={(v) => set('daily_limit', v)}
          suffix="个/天"
          min={1}
          max={1000}
        />
      </Field>
    </div>
  );
}
