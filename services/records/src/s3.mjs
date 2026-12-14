import { networkAgent } from './network-proxy.mjs';
import { createHash } from 'node:crypto';
import { requireThat } from '../../../packages/records/src/record.mjs';

// All object operations stay within this application's record-specific prefix.
export async function createS3Objects(options = {}) {
  const bucket = options.bucket || process.env.RECORD_S3_BUCKET;
  if (!bucket) return null;
  const { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command, DeleteObjectsCommand, GetBucketVersioningCommand } = await import('@aws-sdk/client-s3');
  const shared = networkAgent();
  // Smithy destroys both agents when its client closes. Route requests through
  // the owner's pool, but leave the lifetime of that pool with installNetworkProxy.
  const agent = shared && Object.create(shared, {
    addRequest: { value: shared.addRequest.bind(shared) },
    destroy: { value() {} },
  });
  const client = options.client || new S3Client({
    requestHandler:{connectionTimeout:10000,requestTimeout:30000,throwOnRequestTimeout:true,...(agent?{httpAgent:agent,httpsAgent:agent}:{})},
    region: process.env.AWS_REGION || 'us-east-1', endpoint: process.env.RECORD_S3_ENDPOINT || undefined,
    forcePathStyle: process.env.RECORD_S3_PATH_STYLE === 'true', maxAttempts: 3 });
  try {
    const versioning = await client.send(new GetBucketVersioningCommand({ Bucket: bucket }));
    requireThat(!versioning.Status, 's3_bucket_must_have_versioning_disabled', 500);
  } catch (error) {
    if (!options.client) client.destroy();
    throw error;
  }
  const prefix = 'meeting-audio/';
  const keyFor = object => { requireThat(/^[a-f0-9-]{36}\/[a-f0-9]{64}$/.test(object), 'invalid_object', 400); return prefix + object; };
  async function read(object) {
    const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: keyFor(object) }));
    const limit = 1024 * 1024;
    const parts = [];
    let size = 0;
    try {
      requireThat(!(response.ContentLength > limit),'audio_object_too_large',500);
      // Node SDK bodies are streams. Keep compatibility with the byte-array test adapter.
      const stream = response.Body[Symbol.asyncIterator] ? response.Body : [await response.Body.transformToByteArray()];
      for await (const part of stream) {
        size += part.byteLength;
        requireThat(size <= limit,'audio_object_too_large',500);
        parts.push(part);
      }
    } finally { response.Body.destroy?.(); }
    const bytes = parts.length === 1 && Buffer.isBuffer(parts[0]) ? parts[0] : Buffer.concat(parts, size);
    requireThat(createHash('sha256').update(bytes).digest('hex') === object.split('/')[1], 'audio_object_corrupt', 500); return bytes;
  }
  return {
    async put(recordId, bytes) {
      requireThat(bytes.length<=1024*1024,'audio_object_too_large',500);
      const checksum=createHash('sha256').update(bytes).digest(),hash=checksum.toString('hex'), object = `${recordId}/${hash}`;
      try { await client.send(new PutObjectCommand({ Bucket: bucket, Key: keyFor(object), Body: bytes,
        ContentType: 'application/octet-stream', ChecksumSHA256: checksum.toString('base64'), IfNoneMatch: '*' })); }
      catch (error) { if (![409,412].includes(error.$metadata?.httpStatusCode)) throw error; await read(object); }
      return { digest: hash, object };
    },
    read,
    async clean(recordId, live = new Set(), olderThan = Infinity) {
      requireThat(/^[a-f0-9-]{36}$/.test(recordId), 'invalid_record_id', 400);
      let token;
      do {
        const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${prefix}${recordId}/`, ContinuationToken: token, MaxKeys: 1000 }));
        const objects = (page.Contents || []).filter(item => item.Key?.startsWith(`${prefix}${recordId}/`) && !live.has(item.Key.slice(prefix.length)) && (olderThan===Infinity || +item.LastModified < olderThan)).map(item => ({ Key: item.Key }));
        if (objects.length) { const result = await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects, Quiet: true } })); requireThat(!result.Errors?.length, 's3_cleanup_incomplete', 503); }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    },
    close() { client.destroy?.(); }
  };
}
