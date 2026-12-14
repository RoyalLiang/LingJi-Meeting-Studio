// Keep active callers' limits intact at capacity. New callers share bounded overflow buckets.
export function requestBudget(capacity, quota) {
  const entries = new Map(), overflow = new Map();
  let salt;
  return (request, now = Date.now()) => {
    let key = request.headers.get('cf-connecting-ip') || 'unknown';
    for (const [id, entry] of entries) {
      if (entry.reset > now) break;
      entries.delete(id);
    }
    let map = entries;
    if (entries.size >= capacity && !entries.has(key)) {
      // A per-budget random table prevents the same public collision sets
      // across clients and isolates. Generate it only on an overflow request.
      salt ??= crypto.getRandomValues(new Uint32Array(256));
      let bucket = 0;
      for (let i=0; i<key.length; i++) bucket = Math.imul(bucket ^ salt[key.charCodeAt(i) & 255], 0x9e3779b1);
      map = overflow;
      key = bucket >>> 22;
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
