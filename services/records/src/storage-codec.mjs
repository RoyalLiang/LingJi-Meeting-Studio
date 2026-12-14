import { createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { deflateRaw, deflateRawSync, inflateRaw, inflateRawSync } from 'node:zlib';
import { DomainError } from '../../../packages/records/src/record.mjs';

const magic = Buffer.from('LJZ1');
const compress = promisify(deflateRaw);
const decompress = promisify(inflateRaw);
const headerBytes = 41;
const maxBytes = 64 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest();

export function encodeStorage(input) {
  const bytes = Buffer.from(input);
  if (bytes.length < 1024 || bytes.length > maxBytes) return { bytes, compressed: false };
  return packaged(bytes, deflateRawSync(bytes, { level: 1 }));
}

// SQLite aggregate codecs are synchronous inside transactions. PCM is always
// processed outside those transactions and can use the libuv worker pool.
export async function encodeAudioStorage(bytes, digest) {
  if (bytes.length < 1024 || bytes.length > maxBytes) return { bytes, compressed: false };
  return packaged(bytes, await compress(bytes, { level: 3 }), digest);
}

function packaged(bytes, compressed, digest) {
  if (compressed.length + headerBytes >= bytes.length) return { bytes, compressed: false };
  const header = Buffer.alloc(headerBytes);
  magic.copy(header); header[4] = 1; header.writeUInt32BE(bytes.length, 5); (digest || hash(bytes)).copy(header, 9);
  return { bytes: Buffer.concat([header, compressed]), compressed: true };
}

function declaredSize(bytes) {
  if (bytes.length >= headerBytes && bytes.subarray(0, 4).equals(magic) && bytes[4] === 1) {
    const size = bytes.readUInt32BE(5);
    if (size > 0 && size <= maxBytes) return size;
  }
  return 0;
}

function validDecoded(bytes, decoded, size, expectedHash) {
  if (decoded.length !== size) return false;
  const actual = hash(decoded);
  return timingSafeEqual(actual, bytes.subarray(9, headerBytes)) &&
    (!expectedHash || actual.toString('hex') === expectedHash);
}

export function decodeStorage(input, expectedHash) {
  const bytes = Buffer.from(input), size = declaredSize(bytes);
  if (size) {
    try {
      const decoded = inflateRawSync(bytes.subarray(headerBytes), { maxOutputLength: size });
      if (validDecoded(bytes, decoded, size, expectedHash)) return decoded;
    } catch { /* Raw input can start with the compressed magic. */ }
  }
  return verifiedRaw(bytes, expectedHash);
}

export async function decodeAudioStorage(bytes, expectedHash) {
  const size = declaredSize(bytes);
  // The object key authenticates the advertised digest before allocating
  // an output buffer. A raw PCM collision must not inflate arbitrary data.
  if (size && (!expectedHash || bytes.toString('hex', 9, headerBytes) === expectedHash)) {
    try {
      const decoded = await decompress(bytes.subarray(headerBytes), { maxOutputLength: size });
      if (validDecoded(bytes, decoded, size, expectedHash)) return decoded;
    } catch { /* Never reject raw PCM only because the first bytes spell LJZ1. */ }
  }
  return verifiedRaw(bytes, expectedHash);
}

function verifiedRaw(bytes, expectedHash) {
  if (expectedHash && hash(bytes).toString('hex') === expectedHash) return bytes;
  throw new DomainError('storage_corrupt', 500);
}
