import './AccountStorage.css';

export type AccountStorageUsage = { meetings: number; audio: number; quota: number; reclaimableAudio?: number };

export function storageSize(bytes: number) {
  if (bytes === 0) return '0 B';
  const [divisor, unit] = bytes >= 1024 ** 3 ? [1024 ** 3, 'GiB']
    : bytes >= 1024 ** 2 ? [1024 ** 2, 'MiB'] : bytes >= 1024 ? [1024, 'KiB'] : [1, 'B'];
  return (bytes / divisor).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + ' ' + unit;
}

export function AccountStorageUsageView({ usage, compact = false }: { usage: AccountStorageUsage; compact?: boolean }) {
  const used = usage.meetings + usage.audio;
  const meetings = usage.quota > 0 ? Math.min(100, usage.meetings / usage.quota * 100) : 0;
  const audio = usage.quota > 0 ? Math.min(100 - meetings, usage.audio / usage.quota * 100) : 0;
  const percent = usage.quota > 0 ? Math.min(100, used / usage.quota * 100) : 0;
  const percentLabel = used > 0 && percent < 0.1 ? '<0.1%' : `${percent.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}%`;
  const Group = compact ? 'span' : 'div';
  return <Group className={compact ? 'account-storage is-compact' : 'account-storage'}>
    <Group className="storage-total">
      <span className="storage-total-label">{compact ? '同步存储' : '已用空间'}{!compact && <em className="storage-percent">{percentLabel}</em>}</span>
      <strong>{storageSize(used)} <small>/ {storageSize(usage.quota)}</small></strong>
    </Group>
    <Group className="storage-meter" role="meter" aria-label="同步存储用量" aria-valuemin={0}
      aria-valuemax={usage.quota} aria-valuenow={Math.min(used, usage.quota)}
      aria-valuetext={`${storageSize(used)}，共 ${storageSize(usage.quota)}`}>
      {usage.meetings > 0 && <span className="storage-meetings" title={`会议与纪要 ${storageSize(usage.meetings)}`} style={{ width: `${meetings}%` }}/>}
      {usage.audio > 0 && <span className="storage-audio" title={`手机录音 ${storageSize(usage.audio)}`} style={{ width: `${audio}%` }}/>}
    </Group>
    {!compact && <dl className="storage-breakdown">
      <div><dt className="storage-meetings">会议与纪要</dt><dd>{storageSize(usage.meetings)}</dd></div>
      <div><dt className="storage-audio">手机录音</dt><dd>{storageSize(usage.audio)}</dd></div>
      <div><dt>可用空间</dt><dd>{storageSize(Math.max(0, usage.quota - used))}</dd></div>
    </dl>}
  </Group>;
}
