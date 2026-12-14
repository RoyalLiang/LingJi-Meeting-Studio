// Keep active callers' limits intact at capacity. New callers share bounded overflow buckets.
export function requestBudget(capacity, quota) {
  const entries = new Map(), overflow = new Map();
  return (request, now = Date.now()) => {
    let key = request.headers.get('cf-connecting-ip') || 'unknown';
    for (const [id, entry] of entries) {
      if (entry.reset > now) break;
      entries.delete(id);
    }
    let map = entries;
    if (entries.size >= capacity && !entries.has(key)) {
      let bucket = 0;
      for (let i=0; i<key.length; i++) bucket = (bucket * 31 + key.charCodeAt(i)) & 1023;
      map = overflow;
      key = bucket;
    }
    let value = map.get(key);
    if (!value || value.reset <= now) {
      value = {count:0, reset:now+60000};
      map.set(key, value);
    }
    if (value.count >= quota) return null;
    value.count++;
    return value;
  };
}
