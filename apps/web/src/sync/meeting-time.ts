export function copyMeetingTime(copy: { recordedAt?: number; firstSyncedAt?: number; at: number }) {
  return copy.recordedAt ?? copy.firstSyncedAt ?? copy.at;
}
