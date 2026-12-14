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
  // Predict only bounded, correlated 16-bit PCM. A hot recording never
  // performs two compression passes to choose a format.
  const predicted = predictPcm(bytes);
  const compressed = await compress(predicted ?? bytes, { level: 3 });
  return packaged(bytes, compressed, digest, predicted ? 2 : 1);
}

const predictionLimit = 256_000;

function predictPcm(bytes) {
  if (bytes.length % 2 || bytes.length > predictionLimit) return;
  // A sample of adjacent pairs distinguishes smooth audio from silence
  // (already cheap to compress) and uncorrelated noise.
  let change = 0, amplitude = 0;
  const stride = 2 * Math.max(1, Math.floor(bytes.length / 512));
  for (let at = 2; at < bytes.length; at += stride) {
    const sample = bytes.readInt16LE(at);
    amplitude += Math.abs(sample);
    change += Math.abs(sample - bytes.readInt16LE(at - 2));
  }
  if (!change || change * 2 > amplitude) return;
  const count = bytes.length / 2, output = Buffer.allocUnsafe(bytes.length);
  let previous = 0;
  for (let i = 0; i < count; i++) {
    const sample = bytes.readUInt16LE(i * 2), diff = sample - previous;
    output[i] = diff;
    output[count + i] = diff >> 8;
    previous = sample;
  }
  return output;
}

function restorePcm(decoded, codec) {
  if (codec !== 2) return decoded;
  const count = decoded.length / 2, output = Buffer.allocUnsafe(decoded.length);
  let sample = 0;
  for (let i = 0; i < count; i++) {
    sample = (sample + decoded[i] + (decoded[count + i] << 8)) & 65535;
    output.writeUInt16LE(sample, i * 2);
  }
  return output;
}

function packaged(bytes, compressed, digest, codec = 1) {
  if (compressed.length + headerBytes >= bytes.length) return { bytes, compressed: false };
  const header = Buffer.alloc(headerBytes);
  magic.copy(header); header[4] = codec; header.writeUInt32BE(bytes.length, 5); (digest || hash(bytes)).copy(header, 9);
  return { bytes: Buffer.concat([header, compressed]), compressed: true };
}

function declaredSize(bytes) {
  if (bytes.length >= headerBytes && bytes.subarray(0, 4).equals(magic) && (bytes[4] === 1 || bytes[4] === 2)) {
    const size = bytes.readUInt32BE(5);
    if (bytes[4] === 2 && (size % 2 || size > predictionLimit)) return 0;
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
      const raw = inflateRawSync(bytes.subarray(headerBytes), { maxOutputLength: size });
      const decoded = raw.length === size ? restorePcm(raw, bytes[4]) : raw;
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
      const raw = await decompress(bytes.subarray(headerBytes), { maxOutputLength: size });
      const decoded = raw.length === size ? restorePcm(raw, bytes[4]) : raw;
      if (validDecoded(bytes, decoded, size, expectedHash)) return decoded;
    } catch { /* Never reject raw PCM only because the first bytes spell LJZ1. */ }
  }
  return verifiedRaw(bytes, expectedHash);
}

function verifiedRaw(bytes, expectedHash) {
  if (expectedHash && hash(bytes).toString('hex') === expectedHash) return bytes;
  throw new DomainError('storage_corrupt', 500);
}
