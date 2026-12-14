import {useDesktopIntegrationKey} from './integrations/secret-store.mjs';
import {installNetworkProxy} from './network-proxy.mjs';
import {installSandboxDirectories} from './macos-sandbox.mjs';
import { automaticMinutesAt } from '../../../packages/records/src/automation.mjs';
import {queueLearningReview} from '../../../packages/records/src/learning.mjs';
// Private bundled runtime entry; never imports a developer .env or starts Vite.
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile, opendir, rm, realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createRepository } from './repository.mjs';
import { createRecordServer } from './server.mjs';
import { runWorkerLane } from './worker.mjs';
import { createWorkerWakeup } from './worker-wakeup.mjs';
import { closeRealtime } from './realtime-minutes.mjs';
import { closeSpeakerStreams } from './speaker-streams.mjs';
import { emit } from '../../../packages/records/src/record.mjs';
import { readConfig, saveConfig, defaults } from './config.mjs';
import { closeLocalAsr, openLocalAsr, localAsrAvailable } from './local-asr.mjs';

export async function recoverTemporaryAudio(root) {
  let pending;
  try { pending = await opendir(join(root, 'audio', '.pending')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (pending) {
    let removed = 0;
    for await (const file of pending) if (/^\.tmp-[a-f0-9-]{36}$/.test(file.name)) {
      await rm(join(root, 'audio', '.pending', file.name), { force: true });
      if (++removed >= 10000) break;
    }
  }
  let directories;
  try { directories = await opendir(join(root, 'audio')); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  let checked = 0;
  for await (const directory of directories) {
    if (!directory.isDirectory() || !/^[a-f0-9-]{36}$/.test(directory.name)) continue;
    for await (const file of await opendir(join(root, 'audio', directory.name))) {
      if (/^\.tmp-[a-f0-9-]{36}$/.test(file.name)) await rm(join(root, 'audio', directory.name, file.name), { force: true });
      if (++checked >= 10000) return;
    }
  }
}

export async function migrateBundledAsr(repo) {
  const config = await readConfig(repo.root);
  // Only migrate the old, unauthenticated default loopback deployment. Preserve
  // cloud providers and deliberately configured private/custom FunASR services.
  if (config.ASR_PROVIDER !== 'funasr' || config.FUNASR_API_URL !== defaults.FUNASR_API_URL || config.FUNASR_MODEL !== 'sensevoice' || config.FUNASR_API_KEY || !await localAsrAvailable(config)) return false;
  for await (const record of repo.recoveryRecords?.({failedFunasrOnly:true}) ?? await repo.list()) {
    if (record.deleted || !record.sources.some(source => source.asr?.provider === 'funasr' && source.asr.state === 'failed')) continue;
    await repo.change(record.id, r => {
      const sources = new Set(r.sources.filter(source => source.asr?.provider === 'funasr' && source.asr.state === 'failed').map(source => source.id));
      for (const chunk of r.chunks) if (sources.has(chunk.sourceId) && chunk.state !== 'done' && !chunk.expired) { chunk.attempts = 0; chunk.retryAt = 0; delete chunk.error; }
      for (const source of r.sources) if (sources.has(source.id)) source.asr = { provider: 'sensevoice-local', state: 'queued', attempts: 0 };
      r.transcription = 'queued'; r.transcriptionRetryVersion = (r.transcriptionRetryVersion || 0) + 1;
      emit(r, 'transcription.local-model-migrated');
    });
  }
  // Commit the provider only after every record is recovered. On interruption,
  // the old configuration lets startup repeat this idempotent migration.
  await saveConfig(repo.root, { ASR_PROVIDER: 'sensevoice-local' });
  return true;
}

export async function recoverLocalWork(repo) {
  const learningEnabled = process.env.RECORD_LEARNING_ENABLED !== 'false';
  const needsReview = record => learningEnabled && record.capture === 'completed' && !record.deleted &&
    record.learning?.enabled !== false && queueLearningReview(record, true);
  for await (const record of repo.recoveryRecords?.({pendingOnly:true,learningEnabled}) ?? await repo.list()) {
    if (record.deleted) continue;
    const minutesAt = automaticMinutesAt(record);
    if (['paused', 'completed'].includes(record.capture) && minutesAt < (record.nextWorkAt ?? Infinity)) {
      await repo.change(record.id, current => emit(current, 'minutes.recovery-scheduled'));
    }
    // Avoid serializing and rebuilding projections for unchanged history.
    if (needsReview(record)) await repo.change(record.id,r=>{if (needsReview(r)) emit(r,'learning.queued');});
    const interrupted = record.jobs.some(job => job.status === 'running') || record.chunks.some(chunk => chunk.lease) || record.intentLease || record.sources.some(source => source.asr?.state === 'running' || source.asr?.lease) || record.segments.some(segment => segment.translationLease);
    if (learningEnabled && record.learning?.enabled && record.learning.status === 'running') await repo.change(record.id,r=>{
      if (r.deleted || !r.learning?.enabled || r.learning.status !== 'running') return;
      r.learning.status='queued'; delete r.learning.lease; delete r.learning.fence; emit(r,'learning.recovered');
    });
    if (!interrupted) continue;
    await repo.change(record.id, r => {
      for (const chunk of r.chunks) if (chunk.lease) { delete chunk.lease; delete chunk.fence; if (chunk.state !== 'done') chunk.state = 'pending'; }
      for (const job of r.jobs) if (job.status === 'running') { job.status = 'queued'; delete job.lease; delete job.fence; }
      for (const source of r.sources) if (source.asr) { delete source.asr.lease; delete source.asr.fence; }
      delete r.intentLease;
      for (const segment of r.segments) { delete segment.translationLease; delete segment.translationFence; }
      emit(r, 'client.recovered');
    });
  }
  for(const job of await repo.list('learning-training'))if(job.status==='running')await repo.change(job.id,state=>{state.status='queued';state.sequence++;state.round='r'+String(state.sequence).padStart(3,'0');delete state.lease;delete state.fence;});
  for (const job of await repo.list('workspace-analysis')) if (job.status === 'running') {
    await repo.change(job.id, value => { value.status = 'queued'; delete value.lease; delete value.fence; });
  }
}

// Startup reports must identify a failing SQL boundary without retaining queries or credentials.
export function startupDiagnostic(error) {
  const safe=value=>typeof value==='string'&&/^[A-Za-z0-9_ .-]{1,100}$/.test(value)?value:undefined;
  return {code:safe(error?.code)||safe(error?.name)||'startup_failed',stage:safe(error?.startupStage),...(error?.code==='ERR_SQLITE_ERROR'?{sqlite:{errcode:Number.isSafeInteger(error.errcode)?error.errcode:undefined,errstr:safe(error.errstr),category:/database is locked|database is busy|unable to open database file|disk I\/O error|no such table|no such column|syntax error|database disk image is malformed/i.exec(error.message||'')?.[0]}}:{}),frames:String(error?.stack||'').split('\n').slice(1).flatMap(line=>{const match=line.match(/([A-Za-z0-9_.-]+\.(?:mjs|js):\d+:\d+)\)?$/);return match?[match[1]]:[];}).slice(0,5)};
}

export async function startDesktopBackend({ root, port = 0, workers = true, nativeInstance } = {}) {
  let stage='filesystem', network, closeDirectories;
  try {
  if (!root) throw new Error('client_data_root_required');
  process.umask(0o077);
  process.env.NODE_ENV = 'desktop';
  process.env.RECORD_DEV_ACCOUNT = 'off';
  process.env.RECORD_CONFIG_ADMIN = 'local@device.invalid';
  // A generated persistent session key stays under the client root, not in env.
  for (const key of ['RECORD_DATABASE_URL', 'RECORD_S3_BUCKET', 'RECORD_SESSION_SECRET', 'RECORD_PUBLIC_ORIGIN']) delete process.env[key];
  await mkdir(root, { recursive: true, mode: 0o700 });
  // Native has acquired the client lock; no previous owner is still writing.
  await recoverTemporaryAudio(root);
  stage='sqlite_runtime';
  const db = new DatabaseSync(':memory:');
  const sqlite = db.prepare('SELECT sqlite_version() version').get().version;
  db.exec('CREATE VIRTUAL TABLE verify_fts USING fts5(content)'); db.close();
  const version = sqlite.split('.').map(Number);
  if (version[0] < 3 || (version[0] === 3 && (version[1] < 51 || (version[1] === 51 && version[2] < 3)))) throw new Error('client_sqlite_runtime_too_old');
  stage='repository';
  network = installNetworkProxy(root);
  const repo = await createRepository({ root, databaseUrl: '', s3: { bucket: '' }, compressAggregates: true, compressAudio: true });
  stage='sandbox_directories';
  closeDirectories=await installSandboxDirectories(repo);
  stage='asr_migration';
  await migrateBundledAsr(repo);
  stage='work_recovery';
  await recoverLocalWork(repo);
  stage='record_server';
  const app = await createRecordServer({ repo, port, host: '127.0.0.1', seedDevelopment: false, localAccount: true, nativeInstance });
  stage='listen';
  const detachTunnel = nativeInstance ? network.attachNativeTunnel(app.server, nativeInstance) : () => {};
  const address = await app.start();
  stage='local_session';
  const session = await app.localSession();
  const state = { pid: process.pid, url: `http://127.0.0.1:${address.port}`, node: process.version, sqlite, startedAt: new Date().toISOString() };
  stage='runtime_state';
  await writeFile(join(root, 'runtime-state.json'), JSON.stringify(state) + '\n', { mode: 0o600 });
  openLocalAsr();
  let stopping = false;
  const wakeup = workers ? createWorkerWakeup(repo) : undefined;
  const loops = wakeup ? ['audio', 'backup', 'realtime', 'minutes', 'translation', 'translation-live', 'translation-preview',
    'intents', 'workspace', 'learning', 'voiceprints'].map(lane => runWorkerLane(repo, lane, wakeup, () => stopping,
    lane === 'audio' ? 100 : 250, error => console.error('[client-worker]', lane, error.code || error.name))) : [];
  return { repo, sqlite, url: `http://127.0.0.1:${address.port}`, session,
    async stop() { stopping = true;
      wakeup?.close();
      await closeLocalAsr(); closeSpeakerStreams(repo); await Promise.all(loops); closeRealtime(repo); detachTunnel(); await app.stop();
      await closeDirectories?.(); await network.close(); },
  };
  } catch(error) {
    await Promise.resolve(closeDirectories?.()).catch(()=>{});
    await network?.close(); if(error&&typeof error==='object'&&Object.isExtensible(error))error.startupStage=stage;throw error; }
}

// Node resolves module paths; argv can retain Windows 8.3 paths or directory aliases.
if (process.argv[1] && await realpath(process.argv[1]).catch(() => null) === fileURLToPath(import.meta.url)) {
  // The native parent closes its stdout reader after the one-line handshake.
  process.stdout.on('error', error => { if (error.code !== 'EPIPE') throw error; });
  let backend;
  try {
    if (!process.argv[2]) throw new Error('client_data_root_required');
    const nativeInput = process.env.LINGJI_NATIVE_INPUT === '1';
    const keyInput = process.env.LINGJI_DESKTOP_KEY_INPUT === '1';
    // Older signed shells supply the native identifier in the environment.
    let nativeInstance = process.env.LINGJI_NATIVE_INSTANCE;
    delete process.env.LINGJI_NATIVE_INSTANCE;
    if (nativeInput || keyInput) {
      const size = (nativeInput ? 16 : 0) + (keyInput ? 32 : 0);
      const payload = await new Promise((resolveKey,reject) => {
        const input = process.stdin;
        function cleanup() {
          clearTimeout(timeout);
          input.off('readable',read); input.off('end',ended); input.off('error',ended);
        }
        function ended() { cleanup(); reject(new Error('integrations_key_unavailable')); }
        function read() {
          const bytes=input.read(size);
          if (bytes && bytes.length===size) { cleanup(); resolveKey(bytes); }
        }
        const timeout=setTimeout(ended,5000);
        input.on('readable',read); input.once('end',ended); input.once('error',ended);
        read();
      });
      try {
        if (nativeInput) nativeInstance = payload.toString('hex', 0, 16);
        if (keyInput) useDesktopIntegrationKey(process.argv[2], Buffer.from(payload.subarray(nativeInput ? 16 : 0)));
      } finally { payload.fill(0); }
    }
    backend = await startDesktopBackend({ root: resolve(process.argv[2]), workers: true, nativeInstance });
    console.log(JSON.stringify({ protocol: 1, url: backend.url, cookie: backend.session, sqlite: backend.sqlite, nonce: randomBytes(8).toString('hex') }));
  } catch (error) { console.error('[client-backend]', JSON.stringify(startupDiagnostic(error))); process.exit(1); }
  openLocalAsr();
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    const deadline = setTimeout(() => process.exit(0), 3000); deadline.unref();
    try { await backend.stop(); } finally { process.exit(0); }
  };
  process.stdin.resume(); process.stdin.once('end', stop);
  if (process.stdin.readableEnded) void stop();
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
