export function segmentRange(start: number, end: number, count: number, pinned = -1) {
  // Keep one viewport on either side, bounded for unusually small rows.
  const overscan = Math.min(12, Math.max(5, end - start + 1));
  const first = Math.max(0, start - overscan), last = Math.min(count - 1, end + overscan);
  const indexes = Array.from({ length: Math.max(0, last - first + 1) }, (_, index) => first + index);
  if (pinned >= 0 && pinned < count && pinned < first) indexes.unshift(pinned);
  if (pinned > last && pinned < count) indexes.push(pinned);
  return indexes;
}
