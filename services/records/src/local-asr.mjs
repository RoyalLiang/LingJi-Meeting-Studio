import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { lstat, readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { normalizedVoice, validDiarization } from './local-speakers.mjs';
import { DomainError, requireThat } from '../../../packages/records/src/record.mjs';

export const LOCAL_ASR_MODEL = 'sensevoice-small-2024-07-17-int8';
export const LOCAL_SPEAKER_MODEL = 'pyannote3-eres2net-base-512-v1';
export const LOCAL_STREAMING_ASR_MODEL = 'zipformer-small-bilingual-zh-en-2023-02-16-int8-chunk32';
export async function localAsrAvailable(config) {
  if (!config.LINGJI_LOCAL_ASR_DIR) return false;
  try { return (await stat(join(config.LINGJI_LOCAL_ASR_DIR, 'manifest.json'))).isFile(); }
  catch { return false; }
}
// Only synchronous consumers of this exact config, in this turn, can reuse
// the probe. An explicit config read or the next I/O always probes again.
const observed = new WeakMap();
export function withLocalAsrStatus(config, available) {
  if (available !== undefined) {
    observed.set(config, {directory:config.LINGJI_LOCAL_ASR_DIR, available});
    process.nextTick(() => observed.delete(config));
  }
  return config;
}
export function localAsrConfigured(config) {
  const probe = observed.get(config);
  if (probe && probe.directory === config.LINGJI_LOCAL_ASR_DIR) return probe.available;
  return Boolean(config.LINGJI_LOCAL_ASR_DIR && existsSync(join(config.LINGJI_LOCAL_ASR_DIR, 'manifest.json')));
}
const worker = fileURLToPath(new URL('./local-asr-worker.mjs', import.meta.url));
const clients = new Map();
const capabilityCache = new Map();
function manifestVersion(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}
function rememberCapabilities(path, version, text) {
  const manifest = JSON.parse(text);
  const models = { streaming: manifest.streamingModel?.model, speakers: manifest.speakerModels?.model };
  if (capabilityCache.size >= 32) capabilityCache.delete(capabilityCache.keys().next().value);
  capabilityCache.set(path, { version, models });
  return models;
}
// Legacy synchronous settings and setup callers require a boolean.
function localModels(config) {
  if (!config.LINGJI_LOCAL_ASR_DIR) return {};
  const path = join(config.LINGJI_LOCAL_ASR_DIR, 'manifest.json');
  try {
    const version = manifestVersion(statSync(path)), cached = capabilityCache.get(path);
    return cached?.version === version ? cached.models : rememberCapabilities(path, version, readFileSync(path, 'utf8'));
  } catch { return {}; }
}
// Resolve once before entering a batch transaction, never inside its source loop.
export async function localAsrCapabilities(config) {
  if (!config.LINGJI_LOCAL_ASR_DIR) return {};
  const path = join(config.LINGJI_LOCAL_ASR_DIR, 'manifest.json');
  try {
    const version = manifestVersion(await stat(path)), cached = capabilityCache.get(path);
    const models = cached?.version === version ? cached.models : rememberCapabilities(path, version, await readFile(path, 'utf8'));
    return { streaming: models.streaming === LOCAL_STREAMING_ASR_MODEL, speakers: models.speakers === LOCAL_SPEAKER_MODEL };
  } catch { return {}; }
}
export const localStreamingAsrConfigured = config => localModels(config).streaming === LOCAL_STREAMING_ASR_MODEL;
export const localSpeakersConfigured = config => localModels(config).speakers === LOCAL_SPEAKER_MODEL;

const failure = code => new DomainError(code, 503);

export async function verifyLocalAsrAssets(directory, { model = LOCAL_ASR_MODEL, deferSpeakerWeights = false } = {}) {
  let manifest;
  try { manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')); }
  catch { throw failure('local_asr_assets_missing'); }
  requireThat(manifest.model === LOCAL_ASR_MODEL && manifest.runtime === '1.13.8' && Array.isArray(manifest.files) && manifest.files.length > 5, 'local_asr_assets_invalid', 503);
  requireThat(manifest.platform === process.platform && manifest.arch === process.arch && Array.isArray(manifest.nativeFiles) && manifest.nativeFiles.length >= 3, 'local_asr_assets_invalid', 503);
  const streaming = model === LOCAL_STREAMING_ASR_MODEL, speakers = model === LOCAL_SPEAKER_MODEL;
  const required = speakers ? ['speakers/segmentation.int8.onnx', 'speakers/embedding.onnx'] : streaming ? ['zipformer/encoder-epoch-99-avg-1.int8.onnx', 'zipformer/decoder-epoch-99-avg-1.int8.onnx', 'zipformer/joiner-epoch-99-avg-1.int8.onnx', 'zipformer/tokens.txt'] : ['sensevoice/model.int8.onnx', 'sensevoice/tokens.txt', 'silero_vad.onnx'];
  requireThat(required.every(name => manifest.files.some(file => file.path === name)), 'local_asr_assets_invalid', 503);
  for (const path of manifest.nativeFiles) {
    requireThat(typeof path === 'string' && /^node_modules\/sherpa-onnx-[a-z0-9-]+\/[^/\\]+\.(node|dylib|dll|so(?:\.\d+)*)$/.test(path), 'local_asr_assets_invalid', 503);
    try { requireThat((await lstat(join(directory, path))).isFile(), 'local_asr_assets_invalid', 503); }
    catch { throw failure('local_asr_assets_missing'); }
  }
  for (const file of manifest.files) {
    requireThat(typeof file.path === 'string' && /^[a-f0-9]{64}$/.test(file.sha256), 'local_asr_assets_invalid', 503);
    const path = resolve(directory, file.path), rel = relative(directory, path);
    requireThat(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`), 'local_asr_assets_invalid', 503);
    if (file.path.startsWith('zipformer/') && !streaming || (file.path.startsWith('speakers/') || file.path.startsWith('licenses/speaker-')) && !speakers || (file.path.startsWith('sensevoice/') || file.path === 'silero_vad.onnx') && (streaming || speakers)) continue;
    try {
      const stat = await lstat(path);
      requireThat(stat.isFile() && stat.size === file.bytes, 'local_asr_assets_invalid', 503);
      // The speaker child hashes its weights once before loading the SDK.
      // The parent still verifies the native libraries before spawning it.
      if(deferSpeakerWeights && speakers && required.includes(file.path))continue;
      const hash = createHash('sha256');
      for await (const bytes of createReadStream(path)) hash.update(bytes);
      requireThat(hash.digest('hex') === file.sha256, 'local_asr_assets_invalid', 503);
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw failure('local_asr_assets_missing');
    }
  }
  return manifest;
}

// Own the native process behind one request interface. A crash cannot terminate
// the record backend, and the event loop never performs native inference.
function stopWorker(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
  timer.unref();
  child.once('close', () => clearTimeout(timer));
  child.kill();
}

export class LocalAsrClient {
  #child; #starting; #verified = false; #pending = new Map(); #sequence = 0;
  #streams = new Map();
  #queue = Promise.resolve(); #queued = 0; #stopped = false; #idle;
  constructor(directory, { workerPath = worker, model = LOCAL_ASR_MODEL, verify = verifyLocalAsrAssets, timeoutMs = 120000, idleMs = 180000 } = {}) {
    this.directory = directory; this.workerPath = workerPath; this.model = model; this.verify = verify;
    this.timeoutMs = timeoutMs; this.idleMs = idleMs;
  }
  async #start() {
    if (this.#stopped) throw failure('local_asr_shutdown');
    if (this.#child && !this.#starting) return this.#child;
    if (this.#starting) return this.#starting;
    this.#starting = (async () => {
      if (!this.#verified) { await this.verify(this.directory, { model: this.model }); this.#verified = true; }
      if (this.#stopped) throw failure('local_asr_shutdown');
      const env = { ...process.env };
      if (process.platform === 'darwin') env.DYLD_LIBRARY_PATH = join(this.directory, 'node_modules', `sherpa-onnx-darwin-${process.arch}`);
      const child = spawn(process.execPath, [this.workerPath, this.directory], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.#child = child;
      this.#streams.clear();
      return new Promise((resolveStart, rejectStart) => {
        let buffer = '', ready = false;
        const decoder = new StringDecoder('utf8');
        const timer = setTimeout(() => abort('local_asr_timeout'), this.model===LOCAL_SPEAKER_MODEL?Math.max(30000,this.timeoutMs):this.timeoutMs); timer.unref();
        const abort = code => {
          clearTimeout(timer);
          if (this.#child !== child) return;
          this.#child = undefined;
          rejectStart(failure(code));
          for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(failure(code)); }
          this.#pending.clear(); stopWorker(child);
        };
        child.once('error', () => abort('local_asr_unavailable'));
        child.once('close', () => abort(this.#stopped ? 'local_asr_shutdown' : 'local_asr_unavailable'));
        child.stdin.on('error', () => abort('local_asr_unavailable'));
        child.stderr.on('data', () => {}); // Drain native diagnostics; never log audio/text.
        child.stdout.on('data', bytes => {
          buffer += decoder.write(bytes);
          if (buffer.length > 1000000) return abort('local_asr_invalid_response');
          for (;;) {
            const end = buffer.indexOf('\n'); if (end < 0) break;
            const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
            let message;
            try { message = JSON.parse(line); } catch { return abort('local_asr_invalid_response'); }
            if (!ready) {
              if (message.protocol !== 1 || message.ready !== true || message.model !== this.model) return abort('local_asr_invalid_response');
              ready = true; clearTimeout(timer); resolveStart(child); continue;
            }
            const pending = this.#pending.get(message.id);
            if (!pending) return abort('local_asr_invalid_response');
            if (!message.error && (typeof message.text !== 'string' || message.text.length > 8000 || (message.language !== undefined && !['zh', 'en', 'ja', 'ko', 'yue'].includes(message.language)))) return abort('local_asr_invalid_response');
            if (message.voices !== undefined) {
              if (!pending.diarize || !Array.isArray(message.voices) || message.voices.length>64 ||
                  !message.voices.every(normalizedVoice) || !Array.isArray(message.diarization) || message.diarization.length>64)
                return abort('local_asr_invalid_response');
              for(const turn of message.diarization)if(turn?.voice!==undefined){
                if(!Number.isSafeInteger(turn.voice)||!message.voices[turn.voice])return abort('local_asr_invalid_response');
                turn.embedding=message.voices[turn.voice];delete turn.voice;
              }
              delete message.voices;
            }
            if (!message.error && (message.diarization !== undefined && (!pending.diarize || !validDiarization(message.diarization, pending.durationMs)) || pending.diarize && message.diarization === undefined || message.embedding !== undefined && (!pending.embedding || !normalizedVoice(message.embedding)) || pending.embedding && message.embedding === undefined || message.diarizationError !== undefined && message.diarizationError !== 'local_diarization_unavailable')) return abort('local_asr_invalid_response');
            if (!message.error && pending.context && (message.startSample !== pending.context.sampleOffset || message.endSample !== pending.context.endSample)) return abort('local_asr_invalid_response');
            this.#pending.delete(message.id); clearTimeout(pending.timer);
            if (message.error) pending.reject(failure(message.error === 'local_asr_stream_reset' ? message.error : 'local_asr_inference_failed'));
            else pending.resolve({ text: message.text, ...(message.diarization ? { diarization: message.diarization } : {}), ...(message.embedding ? { embedding: message.embedding } : {}), ...(message.diarizationError ? { diarizationError: message.diarizationError } : {}), ...(message.language ? { language: message.language } : {}), ...(Number.isSafeInteger(message.startSample)&&Number.isSafeInteger(message.endSample)&&message.startSample>=0&&message.endSample>=message.startSample?{startSample:message.startSample,endSample:message.endSample}:{}) });
          }
        });
      });
    })();
    try { return await this.#starting; }
    finally { this.#starting = undefined; }
  }
  transcribe(bytes, { metadata = false, context, diarize = false, embedding = false } = {}) {
    const fragmented = Array.isArray(bytes);
    if (fragmented) requireThat(context && this.model === LOCAL_STREAMING_ASR_MODEL && bytes.length <= 128
      && bytes.every(part => Buffer.isBuffer(part) && part.length > 0 && part.length % 2 === 0), 'invalid_funasr_audio', 422);
    const length = fragmented ? bytes.reduce((n, part) => n + part.length, 0) : Buffer.isBuffer(bytes) ? bytes.length : 0;
    requireThat(length > 0 && length <= 960000 && length % 2 === 0, 'invalid_funasr_audio', 422);
    // Existing online streams usually need just the last packet. Materialize
    // the entire window only on first use or a decoder reset.
    function tail(start) {
      if (!fragmented) return bytes.subarray(start);
      let i = 0;
      while (start >= bytes[i].length) start -= bytes[i++].length;
      const first = bytes[i].subarray(start);
      return i === bytes.length - 1 ? first : Buffer.concat([first, ...bytes.slice(i + 1)]);
    }
    requireThat(typeof diarize === 'boolean' && typeof embedding === 'boolean' && !(diarize && embedding), 'invalid_local_asr_audio', 422);
    if (context) requireThat(typeof context.key === 'string' && context.key.length > 0 && context.key.length <= 200 && Number.isSafeInteger(context.sampleOffset) && context.sampleOffset >= 0 && Number.isSafeInteger(context.sampleOffset + length / 2) && typeof context.final === 'boolean', 'invalid_local_asr_audio', 422);
    if (this.#stopped) return Promise.reject(failure('local_asr_shutdown'));
    clearTimeout(this.#idle); this.#queued++;
    const result = this.#queue.then(async () => {
      const child = await this.#start();
      if (this.#stopped) throw failure('local_asr_shutdown');
      const online = context && this.model === LOCAL_STREAMING_ASR_MODEL;
      const previous = online && this.#streams.get(context.key);
      const end = online && context.sampleOffset + length / 2;
      const send = (pcm, requestContext) => new Promise((resolveRequest, rejectRequest) => {
        const id = ++this.#sequence;
        const timer = setTimeout(() => {
          if (this.#child === child) this.#child = undefined;
          stopWorker(child); this.#pending.delete(id); rejectRequest(failure('local_asr_timeout'));
        }, this.timeoutMs); timer.unref();
        this.#pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer, diarize, embedding, durationMs: length / 32, ...(context ? { context: { sampleOffset: context.sampleOffset, endSample: context.sampleOffset + length / 2 } } : {}) });
        child.stdin.write(JSON.stringify({ id, pcm: pcm.toString('base64'), ...(diarize ? { diarize: true } : {}), ...(embedding ? { embedding: true } : {}),...(requestContext?{context:requestContext}:{}) }) + '\n', error => {
          if (error) { clearTimeout(timer); this.#pending.delete(id); rejectRequest(failure('local_asr_unavailable')); }
        });
      });
      if (!online) return send(bytes, context);
      this.#streams.delete(context.key);
      const interval = { key: context.key, sampleOffset: context.sampleOffset, final: context.final };
      let value;
      if (previous && previous.start === context.sampleOffset && previous.end < end) {
        try {
          value = await send(tail((previous.end - context.sampleOffset) * 2), { ...interval, appendOffset: previous.end });
        } catch (error) {
          if (error.code !== 'local_asr_stream_reset' || this.#child !== child) throw error;
        }
      }
      value ??= await send(tail(0), interval);
      if (!context.final && this.#child === child) {
        if (this.#streams.size >= 32) this.#streams.delete(this.#streams.keys().next().value);
        this.#streams.set(context.key, { start: context.sampleOffset, end });
      }
      return value;
    });
    this.#queue = result.catch(() => {});
    return result.then(value => metadata ? value : value.text).finally(() => {
      this.#queued--;
      if (!this.#queued && !this.#stopped) {
        this.#idle = setTimeout(() => { const child = this.#child; this.#child = undefined; stopWorker(child); }, this.idleMs); this.#idle.unref();
      }
    });
  }
  async close() {
    this.#stopped = true; clearTimeout(this.#idle);
    for (const pending of this.#pending.values()) { clearTimeout(pending.timer); pending.reject(failure('local_asr_shutdown')); }
    this.#pending.clear();
    const child = this.#child;
    if (child) {
      const closed = new Promise(done => child.once('close', done));
      stopWorker(child);
      await closed;
    }
  }
}

let accepting = true;
// Reopened only by a newly started desktop backend.
export function openLocalAsr() { accepting = true; }
const speakerRetryAt = new Map();
function localClient(directory, speakers = false) {
  requireThat(accepting, 'local_asr_shutdown', 503);
  const key = speakers ? directory + ':speakers' : directory;
  if (!clients.has(key)) clients.set(key, new LocalAsrClient(directory, speakers ? { workerPath: fileURLToPath(new URL('./local-speaker-worker.mjs', import.meta.url)), model: LOCAL_SPEAKER_MODEL, verify:(path,options)=>verifyLocalAsrAssets(path,{...options,deferSpeakerWeights:true}), timeoutMs: 8000 } : {}));
  return clients.get(key);
}
export async function transcribeLocalAsr(bytes, config, options = {}) {
  requireThat(accepting, 'local_asr_shutdown', 503);
  requireThat(await localAsrAvailable(config), 'local_asr_assets_missing', 503);
  const directory = resolve(config.LINGJI_LOCAL_ASR_DIR);
  if (options.embedding) return localClient(directory, true).transcribe(bytes, { metadata: true, embedding: true });
  if (!options.diarize) return localClient(directory).transcribe(bytes, options);
  let slices;
  try {
    requireThat((speakerRetryAt.get(directory) || 0) <= Date.now(), 'local_asr_unavailable', 503);
    const identified = (await localClient(directory, true).transcribe(bytes, { metadata: true, diarize: true })).diarization;
    slices = []; let offset = 0;
    for (const slice of identified) {
      if (slice.start > offset) slices.push({ start: offset, end: slice.start, overlap: false });
      slices.push(slice); offset = slice.end;
    }
    if (offset < bytes.length / 2) slices.push({ start: offset, end: bytes.length / 2, overlap: false });
    requireThat(slices.length <= 64, 'local_asr_invalid_response', 503);
    speakerRetryAt.delete(directory);
  } catch {
    if((speakerRetryAt.get(directory)||0)<=Date.now()){
      if (speakerRetryAt.size >= 32) speakerRetryAt.delete(speakerRetryAt.keys().next().value);
      speakerRetryAt.set(directory, Date.now() + 30000);
    }
    const result = await localClient(directory).transcribe(bytes, { metadata: true });
    return options.metadata ? { ...result, diarizationError: 'local_diarization_unavailable' } : result.text;
  }
  if (!slices.length) return localClient(directory).transcribe(bytes, { metadata: options.metadata });
  const turns = [];
  for (const slice of slices) {
    const result = await localClient(directory).transcribe(bytes.subarray(slice.start * 2, slice.end * 2), { metadata: true });
    if (result.text) turns.push({ ...result, startMs: slice.start / 16, endMs: slice.end / 16, overlap: slice.overlap, ...(slice.embedding ? { embedding: slice.embedding } : {}) });
  }
  if (!turns.length) return localClient(directory).transcribe(bytes, { metadata: options.metadata });
  const result = { text: turns.map(turn => turn.text).join(' '), turns, ...(turns[0].language ? { language: turns[0].language } : {}) };
  return options.metadata ? result : result.text;
}

export async function transcribeLocalStreaming(bytes,config,context){
  requireThat((await localAsrCapabilities(config)).streaming,'local_asr_assets_missing',503);
  requireThat(accepting,'local_asr_shutdown',503);
  const directory=resolve(config.LINGJI_LOCAL_ASR_DIR),key=directory+':streaming';
  if(!clients.has(key))clients.set(key,new LocalAsrClient(directory,{workerPath:fileURLToPath(new URL('./local-streaming-asr-worker.mjs',import.meta.url)),model:LOCAL_STREAMING_ASR_MODEL,timeoutMs:5000}));
  return clients.get(key).transcribe(bytes,{metadata:true,context});
}
export async function closeLocalAsr() {
  accepting = false;
  const active = [...clients.values()]; clients.clear(); speakerRetryAt.clear();
  await Promise.all(active.map(client => client.close()));
}

export function bundledAsrDirectory() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../local-asr');
}
