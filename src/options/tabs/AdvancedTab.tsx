// 高级 Tab：限额预警阈值 / 数据清理
import { useState } from 'react';
import { Field, NumberInput, Button } from '../ui';
import { useOptionsStore } from '../store';
import { clearOperationalData } from '../../storage/repositories';

export function AdvancedTab() {
  const config = useOptionsStore((s) => s.config);
  const patchConfig = useOptionsStore((s) => s.patchConfig);
  const [cleared, setCleared] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const onClear = async () => {
    await clearOperationalData();
    setCleared(true);
    setConfirming(false);
    setTimeout(() => setCleared(false), 3000);
  };

  return (
    <div className="max-w-2xl">
      <Field label="限额预警阈值" hint="今日累计沟通达到该数量时，运行时弹出配额预警（不影响投递）。">
        <NumberInput
          value={config.quota_warn_threshold ?? 40}
          onChange={(v) => patchConfig({ quota_warn_threshold: v })}
          suffix="个/天"
          min={1}
          max={1000}
        />
      </Field>

      <hr className="my-5 border-gray-200" />

      <Field label="数据清理" hint="仅清空运行期数据（岗位/匹配/发送/任务/缓存/今日沟通），保留简历与配置。此操作不可撤销。">
        {!confirming ? (
          <Button variant="danger" onClick={() => setConfirming(true)}>
            清理运行期数据
          </Button>
        ) : (
          <div className="flex items-center gap-3">
            <span className="text-sm text-red-600">确认清空所有运行期数据？</span>
            <Button variant="danger" onClick={onClear}>
              确认清空
            </Button>
            <Button variant="secondary" onClick={() => setConfirming(false)}>
              取消
            </Button>
          </div>
        )}
        {cleared && <p className="mt-2 text-sm text-green-600">✓ 运行期数据已清空</p>}
      </Field>
    </div>
  );
}
