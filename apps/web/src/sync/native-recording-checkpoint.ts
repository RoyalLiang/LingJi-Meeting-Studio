import { MOBILE_PCM_BYTES, WAV_PCM_LIMIT } from './mobile-pcm';

export type PhoneDelivery = 'local' | 'legacy' | 'live' | 'held' | 'held-legacy';

// Keep an unknown server retryable when offline, but never create a cloud
// queue after that vault explicitly reported no upload support.
export function phoneDelivery(held: boolean, legacy: boolean, live: boolean, online: boolean,
  ready: boolean, localOnly: boolean): PhoneDelivery {
  if (held) return legacy ? 'held-legacy' : 'held';
  if (legacy) return 'legacy';
  if (live) return 'live';
  return localOnly || (online && ready) ? 'local' : 'live';
}

export type NativeCheckpoint = { id: string; at: number; offset: number; sequence: number; marks: number[]; meeting?: true; delivery?: PhoneDelivery };

// A short block can only be the final one. Replaying from the middle
// would use a different byte range for a previously committed sequence.
export function meetingRecoveryIssue(saved: NativeCheckpoint, bytes: number): string {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > WAV_PCM_LIMIT + 1) return '无法确认会议临时文件大小，已保留恢复信息';
  const length = bytes - bytes % 2;
  const start = saved.offset * 2;
  if (start > length || (start < length && start % MOBILE_PCM_BYTES !== 0)) {
    return '临时文件长度与保存进度不符，已暂停恢复。请保留应用数据并检查已保存的回听';
  }
  return '';
}

// A missing file at attach can salvage a verified prefix. Both mobile
// readers also return read:<offset>:interrupted at EOF after an input
// failure. A bare interruption or one before the last known byte is unsafe.
export function recoveryStoppedEarly(event: string, attaching: boolean, captured: number,
  expected: number, readReply = false) {
  if (event === 'permission') return true;
  if (event === 'missing') return !attaching;
  if (event === 'interrupted' && (!readReply || !captured)) return true;
  return (event === 'end' || event === 'interrupted') && (attaching || captured < expected);
}

export function readNativeCheckpoint(key: string): NativeCheckpoint | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null');
    if (typeof value?.id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.id)
      || !Number.isSafeInteger(value.at) || value.at < 0 || value.at > 8.64e15
      || !Number.isSafeInteger(value.offset) || value.offset < 0 || value.offset > WAV_PCM_LIMIT / 2
      || !Number.isSafeInteger(value.sequence) || value.sequence < 0 || value.sequence > value.offset
      || (value.meeting !== undefined && (value.meeting !== true || value.sequence !== Math.ceil(value.offset * 2 / MOBILE_PCM_BYTES)))
      || (value.delivery !== undefined && !['local', 'legacy', 'live', 'held', 'held-legacy'].includes(value.delivery))
      || !Array.isArray(value.marks) || !value.marks.every((n: number) => Number.isSafeInteger(n) && n >= 0)) return null;
    return value;
  } catch { return null; }
}

export function deferredCheckpointKey(key: string, id: string) {
  return key + ':deferred:' + id;
}

// Preserve the exact sequence, marks and route of any already-saved prefix.
// A failed secondary write must leave the primary handle intact.
export function deferNativeMeeting(key: string, id: string) {
  const previous = readNativeCheckpoint(key);
  if (!previous?.meeting || previous.id !== id) return false;
  const backup = deferredCheckpointKey(key, id);
  localStorage.setItem(backup, JSON.stringify(previous));
  if (readNativeCheckpoint(backup)?.id !== id || readNativeCheckpoint(key)?.id !== id) return false;
  localStorage.removeItem(key);
  return true;
}

// Stable only for this unlocked vault. Never send the vault key to native.
export async function nativeRecordingOwner(vaultId: string, root: Uint8Array<ArrayBuffer>) {
  if (root.length !== 32) throw new Error('请重新解锁资料库');
  const key = await crypto.subtle.importKey('raw', root, {name:'HMAC', hash:'SHA-256'}, false, ['sign']);
  const proof = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('lingji:manual-owner/1:' + vaultId));
  return Array.from(new Uint8Array(proof), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function discoveredManual(owner: string, reply: string): NativeCheckpoint | null {
  const [kind, token, id, at, delivery, extra] = reply.split(':');
  if (kind !== 'native-found' || !/^[0-9a-f]{64}$/.test(owner) || token !== owner || extra !== undefined ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) || !/^\d{1,13}$/.test(at) ||
      !['local', 'legacy', 'live', 'held', 'held-legacy'].includes(delivery)) return null;
  return {id, at: Number(at), delivery: delivery as PhoneDelivery, sequence: 0, offset: 0, marks: []};
}
