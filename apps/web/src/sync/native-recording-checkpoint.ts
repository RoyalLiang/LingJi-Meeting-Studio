import { WAV_PCM_LIMIT } from './mobile-pcm';

export type NativeCheckpoint = { id: string; at: number; offset: number; sequence: number; marks: number[] };

export function readNativeCheckpoint(key: string): NativeCheckpoint | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null');
    if (typeof value?.id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.id)
      || !Number.isSafeInteger(value.at) || value.at < 0 || value.at > 8.64e15
      || !Number.isSafeInteger(value.offset) || value.offset < 0 || value.offset > WAV_PCM_LIMIT / 2
      || !Number.isSafeInteger(value.sequence) || value.sequence < 0 || value.sequence > value.offset
      || !Array.isArray(value.marks) || !value.marks.every((n: number) => Number.isSafeInteger(n) && n >= 0)) return null;
    return value;
  } catch { return null; }
}
