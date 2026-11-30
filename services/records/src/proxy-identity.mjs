import { createHmac, timingSafeEqual } from 'node:crypto';

export function sameProxyValue(expected, supplied) {
  if (typeof expected !== 'string' || expected.length < 32 || typeof supplied !== 'string') return false;
  const a=Buffer.from(expected), b=Buffer.from(supplied);
  return a.length===b.length && timingSafeEqual(a,b);
}

export function addressSignature(secret, address) {
  return typeof secret==='string' && secret.length>=32 && typeof address==='string'
    ? createHmac('sha256',secret).update('record-client-ip:'+address).digest('hex') : undefined;
}
