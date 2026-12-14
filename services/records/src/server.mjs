import {addressSignature,sameProxyValue} from './proxy-identity.mjs';
import { networkInterfaces } from 'node:os';
import { restorePrivateMeeting, preparePrivateRecording, privateRecordingResults } from './private-sync-restore.mjs';
import { createDesktopPrivateSync } from './private-sync-desktop.mjs';
import { createPrivateSyncRoutes, privateSyncOrigin } from './private-sync-routes.mjs';
import {meetingScreenshotFrames,saveMeetingScreenshot} from './meeting-screenshots.mjs';
import { installNetworkProxy, proxySettings, saveProxySettings } from './network-proxy.mjs';
import {voiceprintRoutes} from './voiceprint-routes.mjs';
import {enterModelUsage} from './model-usage.mjs';
import {createConnectors,connectorRoutes} from './connectors.mjs';
import { createNativeAudio } from './native-audio.mjs';
import { minutesModelRouting } from './model-roles.mjs';
import {createMeetingTaskProducers} from './meeting-task-producers.mjs';
import {meetingTasks} from './meeting-tasks.mjs';
import {sendHttpPayload} from './http-response.mjs';
import {audioBackupSettings,saveAudioBackupSettings,prepareAudioBackup} from './audio-backup.mjs';
import { createMeetingAgentRuntime } from './meeting-agent.mjs';
import { createEncryptedSharing } from './encrypted-sharing.mjs';
import { truncateText } from '../../../packages/records/src/text.mjs';
import { isIP } from 'node:net';
import { manualMinutesContent, minutesActionText } from '../../../packages/records/src/minutes-quality.mjs';
import { recordingWaveform, waveformKey, validWaveform } from './waveform.mjs';
import { meetingAutomationConfig, doubaoAudioEnabled } from './config.mjs';
import { audioMinutesEnabled, recordMinutesConfig } from './config.mjs';
import { testDoubaoAudio } from './doubao-audio-minutes.mjs';
import {learningRoutes} from './learning-routes.mjs';
import {learningServiceFor} from './learning-service.mjs';
import { telemetry } from './telemetry.mjs';
import { clientUpdateBarrier } from './client-update.mjs';
import { performance } from 'node:perf_hooks';
import { setTranslationTarget } from '../../../packages/records/src/translation.mjs';
import { workspaceRoutes, requireWorkspace } from './workspace-routes.mjs';
import { loadCorrectionVocabulary, correctionCandidates } from './vocabulary.mjs';
import { acceptVocabularyCorrection } from '../../../packages/records/src/vocabulary.mjs';
import { setAutomation } from '../../../packages/records/src/automation.mjs';
import http from 'node:http';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRecord, addSource, seal, pause, publicRecord, editSegment, requestMinutes, validateMinutes,
  digest, DomainError, requireThat, emit, autoNameRecord } from '../../../packages/records/src/record.mjs';
import { createRepository } from './repository.mjs';
import { createAuth } from './auth.mjs';
import { readConfig, saveConfig, publicConfig, canConfigure } from './config.mjs';
import { minutesModelVersion } from './config.mjs';
import { testRealtime, realtimeEnabled } from './realtime-minutes.mjs';
import { providerFeatures, providerStatus, transcribe, completeJson, waveHeader } from './providers.mjs';
import { sharedMinutes } from '../../../packages/records/src/shared-content.mjs';
import { exportMinutesMarkdown, attachmentHeader } from './markdown-export.mjs';
import { createExtensions } from './integrations/extensions.mjs';
import {createGitSync} from './git-sync.mjs';
import {gitSyncRoutes} from './git-sync-routes.mjs';
import { extensionRoutes } from './integrations/extension-routes.mjs';
import { createFeishu } from './integrations/feishu.mjs';
import { feishuRoutes } from './integrations/feishu-routes.mjs';

async function readBytes(request, max = 600000) {
  if (Number(request.headers['content-length']) > max) {
    request.resume();
    throw new DomainError('body_too_large', 413);
  }
  let size = 0; const chunks = [];
  for await (const chunk of request) { size += chunk.length; requireThat(size <= max, 'body_too_large', 413); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
async function readBody(request, max = 600000) {
  try { return JSON.parse((await readBytes(request, max)).toString() || '{}'); }
  catch (error) { if (error instanceof DomainError) throw error; throw new DomainError('invalid_json', 400); }
}
async function readAudio(request) {
  if (request.headers['content-type']?.split(';')[0] === 'application/octet-stream') {
    const header = request.headers['x-record-audio'];
    requireThat(typeof header === 'string' && header.length <= 2048, 'invalid_audio_metadata', 400);
    let body;
    try { body = JSON.parse(header); } catch { throw new DomainError('invalid_audio_metadata', 400); }
    requireThat(body && typeof body === 'object' && !Array.isArray(body), 'invalid_audio_metadata', 400);
    return { body, bytes: await readBytes(request, 480000) };
  }
  const body = await readBody(request, 640000 + 2048);
  requireThat(body && typeof body.pcm === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(body.pcm), 'invalid_pcm', 400);
  const bytes = Buffer.from(body.pcm, 'base64');
  requireThat(bytes.length <= 480000, 'body_too_large', 413);
  return { body, bytes };
}
const escapeIcs = text => String(text).replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/[,;]/g, '\\$&');
export function exportRecord(record, format = 'markdown') {
  if (format === 'json') return JSON.stringify(publicRecord(record), null, 2);
  if (format === 'issues' || format === 'ics') requireThat(record.minutes?.actions?.length, 'minutes_actions_unavailable', 409);
  if (format === 'issues') return JSON.stringify({ recordId: record.id, minutesRevision: record.minutesRevision,
    candidates: (record.minutes?.actions || []).map(action => ({ title: minutesActionText(action,record.minutes.topics),
      body: `${minutesActionText(action,record.minutes.topics)}\n\n负责人：${action.owner || '待确认'}\n日期：${action.due || '待确认'}\n来源：${action.evidence.map(e => `${e.segmentId}@${e.revision}`).join(', ')}`,
      evidence: action.evidence })) }, null, 2);
  if (format === 'ics') return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Meeting Studio//Actions//ZH',
    ...(record.minutes?.actions || []).flatMap((a, i) => ['BEGIN:VTODO', `UID:${record.id}-${i}@meeting.local`,
      `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`, `SUMMARY:${escapeIcs(minutesActionText(a,record.minutes.topics))}`,
      ...(/^\d{4}-\d{2}-\d{2}$/.test(a.due || '') ? [`DUE;VALUE=DATE:${a.due.replace(/-/g, '')}`] : []), 'STATUS:NEEDS-ACTION', 'END:VTODO']), 'END:VCALENDAR', ''].join('\r\n');
  return exportMinutesMarkdown(record);
}
const virtualInterfacePattern = /^(?:docker|br-|veth|utun|tun|tap|vmnet|vboxnet|tailscale|awdl|llw|feth|lo)/i;
const physicalInterfacePattern = /^(?:en|eth|wlan)/i;
const privateIpv4Pattern = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

export function selectDirectAddresses(interfaces = networkInterfaces()) {
  const candidates = [];
  for (const [name, entries] of Object.entries(interfaces || {})) {
    if (virtualInterfacePattern.test(name) || !Array.isArray(entries)) continue;
    const priority = physicalInterfacePattern.test(name) ? 0 : 1;
    for (const entry of entries) {
      if (entry?.family === 'IPv4' && !entry.internal && privateIpv4Pattern.test(entry.address)) {
        candidates.push({ address: entry.address, priority });
      }
    }
  }
  candidates.sort((left, right) => left.priority - right.priority);
  return [...new Set(candidates.map(item => item.address))].slice(0, 4);
}

export async function createRecordServer(options = {}) {
  const repo = options.repo || await createRepository(options); const nativeAudio = options.localAccount && options.nativeInstance ? await createNativeAudio(repo, { instanceId: options.nativeInstance }) : null;
  await nativeAudio?.idle();
  const syncOrigin = options.localAccount ? null : privateSyncOrigin(options.syncOrigin ?? process.env.RECORD_SYNC_ORIGIN);
  const canManageSettings = user => (options.localAccount && user.email === 'local@device.invalid') || canConfigure(user);
  const auth = await createAuth(repo, { seedDevelopment: !options.repo, ...options, trackDevices: Boolean(syncOrigin) });
  if (syncOrigin && process.env.NODE_ENV === 'production') {
    requireThat(repo.backend === 'postgres', 'private_sync_postgres_required', 500);
  }
  const syncStore = syncOrigin && await repo.privateSync();
  const syncRoutes = syncOrigin && createPrivateSyncRoutes({ store: syncStore, origin: syncOrigin, repo, auth,
    iceEnv: options.syncIceEnv, offerOrderedAudio: options.offerOrderedAudio });
  const accountAuth = syncOrigin && await (await import('./account-auth.mjs')).createAccountAuth({ repo, auth, store: syncStore, origin: syncOrigin });
  const desktopSync = options.localAccount && createDesktopPrivateSync({ root: repo.root, ...options.desktopSync });

  const encryptedSharing = createEncryptedSharing(repo, options.encryptedSharing);
  const feishu = await createFeishu(repo, options.feishuOptions);
  const extensions = await createExtensions(repo, {localAccount:Boolean(options.localAccount),...options.extensionOptions});
  let agentError = 'agent_storage_unavailable';
  const agent = await createMeetingAgentRuntime({repo, extensions, ...options.agentOptions}).catch(error => {
    if (['agent_runtime_busy','agent_storage_upgrade_required'].includes(error.code)) agentError=error.code;
    console.error('[meeting-agent]', agentError);
    return null;
  });
  const taskProducers=createMeetingTaskProducers(repo),stopTaskEvents=repo.subscribeChanges(ids=>taskProducers.sourceChanged(ids));
  const gitSync=agent?await createGitSync({repo,agent,extensions,localAccount:Boolean(options.localAccount),...options.gitSyncOptions}).catch(error=>{
    console.error('[git-sync]', ['SQLITE_BUSY','SQLITE_CANTOPEN','EACCES','ENOSPC','EROFS'].includes(error?.code)?error.code:'git_sync_unavailable');
    return null;
  }):null;
  const connectors=createConnectors(repo,{feishu,gitSync});
 const learningEnabled=async()=>{const config=await readConfig(repo.root);return config.RECORD_LEARNING_ENABLED==='true'||(config.RECORD_LEARNING_ENABLED!=='false'&&Boolean(options.localAccount));};
  const learningService = learningServiceFor(repo, options.learningProbe);
  const requireLearning = async ({offline=false}={}) => {
    requireThat(await learningEnabled(), 'learning_disabled', 503);
    requireThat(repo.backend === 'sqlite', 'learning_requires_local_store', 503);
    if (!offline) requireThat((await learningService.check()).available, 'learning_service_unavailable', 503);
  };
  const deltaEnabled=options.deltaEnabled ?? (process.env.RECORD_DELTA_ENABLED!=='false');
  const streams = new Map(); const attempts = new Map(); const feeds = new Map();
  const overflow = new Map(), rateKey = randomBytes(32);
  let nextSweep = 0;
  const proxySecret = options.proxySecret ?? process.env.RECORD_PROXY_SECRET;
  const clientAddress = req => {
    const address = req.socket.remoteAddress, forwarded = req.headers['x-record-client-ip'];
    return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) && typeof forwarded === 'string' && isIP(forwarded)
      && sameProxyValue(addressSignature(proxySecret,forwarded),req.headers['x-record-client-signature']) ? forwarded : address;
  };
  const localLimit = (key, limit, code) => {
    const now = Date.now();
    if (now >= nextSweep) {
      nextSweep = now + 60000;
      for (const [id, entry] of overflow) if (entry.reset <= now) overflow.delete(id);
      for (const [id, entry] of attempts) if (entry.reset <= now) attempts.delete(id);
    }
    let buckets = attempts;
    if (!attempts.has(key) && (attempts.size >= 10000 || overflow.size)) {
      // Keep active limits intact while unrelated request classes can still admit new clients.
      const slot = createHmac('sha256', rateKey).update(key).digest()[0];
      const overflowKey = key.split(':', 1)[0] + ':' + limit + ':' + slot;
      if (attempts.size >= 10000 || (overflow.get(overflowKey)?.reset || 0) > now) {
        key = overflowKey;
        buckets = overflow;
      }
    }
    const previous = buckets.get(key), entry = previous && previous.reset > now ? previous : { count: 0, reset: now + 60000 };
    requireThat(entry.count < limit, code, 429); entry.count++; buckets.set(key, entry); return entry;
  };
  const sharedLimits = syncStore || (repo.backend === 'postgres' && await repo.privateSync());
  const limitRequest = async (key, limit, code = 'request_rate_limited') => {
    if (!sharedLimits) {
      const entry = localLimit(key, limit, code);
      return () => { entry.count--; };
    }
    const bucket = auth.rateBucket(key);
    const reset = await sharedLimits.reserveRate(bucket, limit);
    requireThat(reset, code, 429);
    return () => sharedLimits.releaseRate(bucket, reset);
  };
  const feedAfter = (id, cursor) => {
    const key = `${id}:${cursor}`;
    if (feeds.has(key)) return feeds.get(key);
    const request = Promise.resolve().then(() => repo.eventsAfter(id, cursor));
    feeds.set(key, request);
    const release = () => { if (feeds.get(key) === request) feeds.delete(key); };
    void request.then(release, release);
    return request;
  };
  const sendPayload = (res,status,payload,headers={}) => sendHttpPayload(res,status,payload,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...headers})
    .catch(() => { if (!res.destroyed) res.destroy(); });
  const send = (res,status,data,headers) => sendPayload(res,status,JSON.stringify(data),headers);
  const recordResponses=new Map();let responseBytes=0;
  const forgetResponse=id=>{const cached=recordResponses.get(id);if(cached){responseBytes-=cached.payload.length;recordResponses.delete(id);}};
  async function readableRecordAccess(id,user){
    const [access]=await repo.getRecordAccess([id]);
    requireThat(access?.kind==='record'&&access.owner===user.id,'not_found',404);
    requireThat(!access.deleted&&Date.parse(access.deleteAt)>Date.now(),'record_deleted',410);
    return access;
  }
  async function readRecordResponse(id,user){
    const access=await readableRecordAccess(id,user);
    const cached=recordResponses.get(id);
    if(cached?.version===access.version){recordResponses.delete(id);recordResponses.set(id,cached);return cached.payload;}
    forgetResponse(id);
    const payload=Buffer.from(JSON.stringify(publicRecord(await owned(id,user))));
    if(payload.length<=24*1024*1024){
      while(recordResponses.size>=32||responseBytes+payload.length>24*1024*1024)forgetResponse(recordResponses.keys().next().value);
      recordResponses.set(id,{version:access.version,payload});responseBytes+=payload.length;
    }
    return payload;
  }
  async function owned(id, user) { const r = await repo.get(id); requireThat(r && r.kind === 'record' && r.owner === user.id, 'not_found', 404); requireThat(!r.deleted && Date.parse(r.deleteAt) > Date.now(), 'record_deleted', 410); return r; }
  const changeOwned = (id, user, mutate) => repo.change(id, r => {
    requireThat(r.owner === user.id && !r.deleted && Date.parse(r.deleteAt) > Date.now(), 'record_deleted', 410);
    return mutate(r);
  });
  const server = http.createServer({ keepAliveTimeout: 65_000 }, async (req, res) => {
    const started = performance.now();
    const traceId = /^[A-Za-z0-9-]{16,80}$/.test(req.headers['x-record-trace'] || '') ? req.headers['x-record-trace'] : randomUUID();
    res.setHeader('X-Record-Trace', traceId);
    res.once('finish', () => telemetry.event('http.complete', { traceId, durationMs:performance.now()-started, outcome:res.statusCode<400?'ok':'error', bytes:Number(res.getHeader('Content-Length')) }));
    try {
      const url = new URL(req.url, 'http://localhost'), path = url.pathname;
      if (path === '/api/health') { await repo.list('health-probe'); send(res, 200, { ok: true, service: 'records', storage: repo.backend, audioStorage: repo.audioBackend }); return; }
      requireThat(path.startsWith('/api/'), 'not_found', 404);
      if (syncOrigin) requireThat(req.headers.host === syncOrigin.host, 'origin_rejected', 403);
      requireThat(!options.localAccount || !/^\/api\/auth\/(register|login|logout)$/.test(path), 'not_found', 404);
      if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin) {
        const allowed = syncOrigin?.origin || options.origin || process.env.RECORD_PUBLIC_ORIGIN;
        const host = req.headers.host;
        requireThat(allowed ? req.headers.origin === allowed : (URL.canParse(req.headers.origin) && new URL(req.headers.origin).host === host), 'origin_rejected', 403);
      }
      if (path === '/api/auth/account') {
        if (req.method === 'GET') { send(res, 200, { opaque: Boolean(accountAuth) }); return; }
        requireThat(accountAuth, 'not_found', 404);
        await limitRequest('account-ip:' + clientAddress(req), 60, 'login_rate_limited');
        await accountAuth({ req, res, readBody, send, limit: limitRequest });
        return;
      }
      if (/^\/api\/auth\/(register|login)$/.test(path) && req.method === 'POST') {
        await limitRequest(`auth:${clientAddress(req)}`, 20, 'login_rate_limited');
        const body = await readBody(req, 4000); const user = path.endsWith('register') ? await auth.register(body) : await auth.login(body);
        send(res, 200, { email: user.email, csrf: auth.csrf(user) }, { 'Set-Cookie': await auth.issue(user, req) }); return;
      }
      const shared = path.match(/^\/api\/shared\/([A-Za-z0-9_-]{40,100})$/);
      if (shared && req.method === 'GET') {
        const permit = await limitRequest(`share-invalid:${clientAddress(req)}`, 60, 'share_rate_limited');
        const tokenHash = digest(shared[1]); let r;
        try { r = await repo.findShare(tokenHash); } catch (error) { await permit(); throw error; }
        const share = r?.shares.find(s => s.hash === tokenHash && !s.revoked && s.expires > Date.now());
        const allowed = r && !r.deleted && Date.parse(r.deleteAt) > Date.now() && share;
        if (allowed) await permit();
        requireThat(allowed, 'share_expired_or_revoked', 404);
        const minutes = r.capture === 'completed' ? r.minutes || r.liveMinutes : r.liveMinutes || r.minutes;
        send(res, 200, { title: r.title, minutes: sharedMinutes(minutes),  }); return;
      }
      if (path === '/api/development-account' && req.method === 'GET') {
        requireThat(process.env.NODE_ENV !== 'production' && process.env.RECORD_DEV_ACCOUNT !== 'off', 'not_found', 404);
        send(res, 200, { email: process.env.RECORD_DEV_EMAIL || 'dev@local.test', password: process.env.RECORD_DEV_PASSWORD ? null : 'LocalMeeting2026!' }); return;
      }
      const user = await auth.user(req);
      enterModelUsage({repo,owner:user.id,kind:path.includes('automation')?'automation':'assistant'});
      if (path === '/api/client/update-barrier' && req.method === 'GET') { send(res, 200, await clientUpdateBarrier(repo, user.id)); return; }
      if (!['GET', 'HEAD'].includes(req.method)) auth.checkCsrf(req, user);
      if (path.startsWith('/api/private-sync/')) {
        if (path === '/api/private-sync/account-upgrade' && accountAuth) {
          await limitRequest('account-upgrade:' + user.id, 18, 'login_rate_limited');
          await accountAuth({ req, res, user, readBody, send, limit: limitRequest });
          return;
        }
        if (options.localAccount && path === '/api/private-sync/direct-addresses' && req.method === 'GET') {
          send(res, 200, { addresses: selectDirectAddresses(networkInterfaces()) });
          return;
        }
        if (path === '/api/private-sync/recording' && req.method === 'POST') {
          requireThat(options.localAccount, 'not_found', 404);
          send(res, 200, publicRecord(await preparePrivateRecording(repo, user.id, await readBody(req, 1024))));
          return;
        }
        if (path === '/api/private-sync/mobile-results' && req.method === 'POST') {
          requireThat(options.localAccount, 'not_found', 404);
          send(res, 200, { records: await privateRecordingResults(repo, user.id, await readBody(req, 1024)) });
          return;
        }
        if (path === '/api/private-sync/restore' && req.method === 'POST') {
          requireThat(options.localAccount, 'not_found', 404);
          send(res, 200, await restorePrivateMeeting(repo, user.id, await readBody(req, 8 * 1024 * 1024 + 4096)));
          return;
        }
        const routeSync = desktopSync || syncRoutes;
        requireThat(routeSync, 'not_found', 404);
        await routeSync({ req, res, path, url, user, readBody, send, limit: limitRequest });
        return;
      }

      if (syncOrigin) {
        requireThat(['/api/bootstrap', '/api/auth/logout'].includes(path), 'not_found', 404);
      }
      if (path === '/api/client/native-captures' && req.method === 'POST') {
      requireThat(nativeAudio && req.headers['x-native-instance'] === options.nativeInstance, 'not_found', 404);
      const body = await readBody(req, 2048); send(res, 200, await (body.action === 'cancel' ? nativeAudio.cancel(user, body) : nativeAudio.bind(user, body))); return;
    }
    if(await voiceprintRoutes({req,res,path,user,repo,readBody,send}))return;
    if(await connectorRoutes({req,res,path,user,connectors,readBody,send}))return;
  if (await feishuRoutes({req,res,path,user,feishu,connectors,readBody,send})) return;
      if (await extensionRoutes({req,res,path,user,extensions,readBody,send})) return;
    if (await gitSyncRoutes({req,res,path,user,gitSync,connectors,readBody,send})) return;
      if (path === '/api/auth/logout' && req.method === 'POST') {
        await auth.logout(user, req); send(res, 200, { ok: true }, { 'Set-Cookie': auth.clear() }); return;
      }
      if (path === '/api/diagnostics/traces' && req.method === 'GET') { requireThat(canManageSettings(user), 'configuration_admin_required', 403); send(res,200,telemetry.snapshot()); return; }
      if (path === '/api/learning/status' && req.method === 'GET') {
        const enabled = await learningEnabled(), supported = repo.backend === 'sqlite';
        send(res, 200, { enabled, ...(enabled && supported ? learningService.read() : { available:false, status:'disabled', checkedAt:null }) }); return;
      }
      if (path === '/api/bootstrap' && req.method === 'GET') {
      if (syncOrigin) await auth.identifyDevice(user, req);
        send(res, 200, { email: user.email, csrf: auth.csrf(user), audioTransport: 'pcm-v1', nativeAudioTransport: nativeAudio ? 'native-file-v1' : null, audioMinutesDefault:user.autoAudioMinutes===true, localAccount: Boolean(options.localAccount), learning:{enabled:await learningEnabled(),...learningService.snapshot()}, meetingAutomation:meetingAutomationConfig(await readConfig(repo.root)), providers: providerStatus(await readConfig(repo.root)), limits: { maxMinutes: null, maxRecords: 200, maxChunkSeconds: 15 }, storage: repo.backend, canConfigure: canManageSettings(user), ...(desktopSync || syncOrigin?.host === req.headers.host ? { privateSync: true } : {}) }); return;
      }
      if(path==='/api/settings/audio-backup'){
        requireThat(canManageSettings(user),'configuration_admin_required',403);
        if(req.method==='GET'){send(res,200,await audioBackupSettings(repo,user.id));return;}
        if(req.method==='PUT'){try{send(res,200,await saveAudioBackupSettings(repo,user.id,await readBody(req,10000)));}catch(error){if(error instanceof DomainError)throw error;throw new DomainError('audio_backup_directory_unwritable',400);}return;}
        throw new DomainError('not_found',404);
      }
      if (path === '/api/settings/network-proxy') {
        requireThat(canManageSettings(user), 'configuration_admin_required', 403);
        if (req.method === 'GET') { send(res, 200, await proxySettings(repo.root)); return; }
        if (req.method === 'PUT') { send(res, 200, await saveProxySettings(repo.root, await readBody(req, 10000))); return; }
        throw new DomainError('not_found', 404);
      }
      if (path === '/api/settings/providers/test' && req.method === 'POST') {
        requireThat(canManageSettings(user), 'configuration_admin_required', 403);
        const {kind} = await readBody(req, 1000), config = await readConfig(repo.root);
        requireThat(['asr', 'minutes'].includes(kind), 'invalid_provider_test', 400);
        if (kind === 'asr') await transcribe(Buffer.alloc(6400), {language:'zh',realtimeAudioConsent:true}, {}, config);
        else if (realtimeEnabled(config)) await testRealtime(config);
      else if (doubaoAudioEnabled(config)) await testDoubaoAudio(config);
      else await completeJson([{role:'system', content:'Return JSON {ok:true}.'},{role:'user',content:'Synthetic connectivity check.'}], config);
        send(res, 200, {message: '连接测试通过。真实会议识别质量仍需试录核对。'}); return;
      }
      if (path === '/api/settings/providers') {
        requireThat(canManageSettings(user), 'configuration_admin_required', 403);
        if (req.method === 'GET') { send(res, 200, { values: {...publicConfig(await readConfig(repo.root,process.env,{probeLocal:true})),AUTO_AUDIO_MINUTES:String(user.autoAudioMinutes===true)} }); return; }
        if (req.method === 'PUT') {
        const input=await readBody(req,20000),audioDefault=input.AUTO_AUDIO_MINUTES;
        requireThat(audioDefault===undefined||['true','false'].includes(audioDefault),'invalid_minutes_default',400);
        const values=await saveConfig(repo.root,input);
        if(audioDefault!==undefined)await repo.change(user.id,value=>{value.autoAudioMinutes=audioDefault==='true';});
        const audioMinutesDefault=audioDefault===undefined?user.autoAudioMinutes===true:audioDefault==='true';
        learningService.invalidate();const config=await readConfig(repo.root);
        send(res,200,{values:{...values,AUTO_AUDIO_MINUTES:String(audioMinutesDefault)},providers:providerStatus(config),meetingAutomation:meetingAutomationConfig(config),audioMinutesDefault});return;
      }
      }
      if (path === '/api/deletions' && req.method === 'GET') {
        send(res, 200, { deletions: await Promise.all((await repo.listRecordHeaders(user.id)).filter(r=>r.deleted).map(async r=>({id:r.id,cleanup:r.cleanup||(await repo.get(r.id))?.cleanup||'pending'}))) }); return;
      }
      if(path==='/api/meeting-task-rules'){
      if(req.method==='GET')send(res,200,{rules:await taskProducers.list(user.id)});
      else if(req.method==='PUT')send(res,200,await taskProducers.save(user.id,await readBody(req,12000)));
      else throw new DomainError('not_found',404);
      return;
    }
    if(path==='/api/meeting-tasks'&&req.method==='POST'){send(res,202,await meetingTasks(repo).submit(user.id,await readBody(req,20000)));return;}
    const meetingTaskRoute=path.match(/^\/api\/meeting-tasks\/(meeting-task(?::|%3A)[a-f0-9]{64})(\/(cancel|diagnostics))?$/);
    if(meetingTaskRoute){
      const kernel=meetingTasks(repo),id=decodeURIComponent(meetingTaskRoute[1]);
      if(req.method==='GET'&&!meetingTaskRoute[2])send(res,200,await kernel.inspect(user.id,id));
      else if(req.method==='GET'&&meetingTaskRoute[3]==='diagnostics')send(res,200,await kernel.diagnostics(user.id,id));
      else if(req.method==='POST'&&meetingTaskRoute[3]==='cancel')send(res,200,await kernel.cancel(user.id,id));
      else throw new DomainError('not_found',404);
      return;
    }
    if (path === '/api/agent/tasks') {
        requireThat(agent, agentError, 503);
        if (req.method === 'GET' && url.searchParams.has('page')) {
          const page = url.searchParams.get('page');
          requireThat(/^\d{1,8}$/.test(page) && !url.searchParams.has('ids'), 'invalid_agent_request', 400);
          send(res, 200, await agent.history(user.id, {page:Number(page), filter:url.searchParams.get('filter')||'all',
            detailId:url.searchParams.get('detail')||undefined,requestId:url.searchParams.get('requestId')??undefined}));
          return;
        }
        if (req.method === 'GET') { send(res, 200, {tasks:await agent.list(user.id,{view:url.searchParams.get('view')||'detail',detailId:url.searchParams.get('detail')||undefined,ids:url.searchParams.get('ids')?.split(',')})}); return; }
        if (req.method === 'POST') { send(res, 202, await agent.request(user.id, await readBody(req, 20000))); return; }
        throw new DomainError('not_found', 404);
      }
      const agentRoute = path.match(/^\/api\/agent\/tasks\/([A-Za-z0-9_-]{1,128})(\/cancel)?$/);
      if (agentRoute) {
        requireThat(agent, agentError, 503);
        if (req.method === 'GET' && !agentRoute[2]) { send(res, 200, await agent.get(user.id,agentRoute[1])); return; }
        if (req.method === 'POST' && agentRoute[2]) { send(res, 200, await agent.cancel(user.id,agentRoute[1])); return; }
        throw new DomainError('not_found', 404);
      }
      if (await workspaceRoutes({ req, res, path, repo, user, readBody, send, agent })) return;
      if (path === '/api/records' && req.method === 'POST') {
        const all = (await repo.listRecordHeaders(user.id)).filter(r => !r.deleted);
        requireThat(all.length < 200, 'record_limit', 429); const input = await readBody(req, 4000);
        if (input.workspaceId) { requireThat(!['all', 'inbox'].includes(input.workspaceId), 'invalid_workspace', 400); await requireWorkspace(repo, user.id, input.workspaceId); }
        const savedConfig=await readConfig(repo.root);
      if(user.autoAudioMinutes===true&&audioMinutesEnabled(savedConfig)){
        if(input.realtimeAudioConsent===undefined)input.realtimeAudioConsent=true;
        if(input.autoMinutes===undefined)input.autoMinutes=providerFeatures(savedConfig).minutes;
      }
      const config = recordMinutesConfig(input,savedConfig);
      requireThat(!input.autoMinutes || providerFeatures(config).minutes, 'minutes_not_configured', 503);
      requireThat(!input.autoMinutes || !audioMinutesEnabled(config) || input.realtimeAudioConsent === true, 'realtime_audio_consent_required', 403);
        const value=createRecord(user.id, {...input,learningEnabled:await learningEnabled()});await prepareAudioBackup(repo,value);const r=await repo.insert(value);
        send(res, 201, publicRecord(r)); return;
      }
      if (path === '/api/records' && req.method === 'GET') {
        const query = (url.searchParams.get('q') || '').slice(0, 200);
        const scope = url.searchParams.get('workspace') || 'all'; await requireWorkspace(repo, user.id, scope);
        const records = await repo.listSummaries(user.id,scope,query);
        send(res, 200, { records }); return;
      }
      const route = path.match(/^\/api\/records\/([a-f0-9-]{36})(?:\/(.*))?$/);
      requireThat(route, 'not_found', 404); const id = route[1], action = route[2] || '';
      if(action===''&&req.method==='GET'){sendPayload(res,200,await readRecordResponse(id,user));return;}
      if (action === 'audio' && req.method === 'POST') {
        const {body,bytes}=await readAudio(req);
        requireThat(bytes.length===body.sampleCount*2&&bytes.length>0&&bytes.length<=480000,'audio_size_mismatch',400);
        requireThat(digest(bytes)===body.digest,'audio_digest_mismatch',400);
        const ack=await repo.ingestAudio(user.id,id,{...body,traceId},bytes);
        telemetry.event('audio.ack',{traceId,recordId:id,sourceId:body.sourceId,sequence:body.sequence,bytes:bytes.length,durationMs:performance.now()-started});
        send(res,200,ack);return;
      }
      if (action === 'events' && req.method === 'GET') {
        const heartbeat = 'event: heartbeat\ndata: {}\n\n';
        const record = deltaEnabled ? await readableRecordAccess(id, user) : await owned(id, user);
        let cursor = String(req.headers['last-event-id'] || url.searchParams.get('after') || record.cursor);
        requireThat(/^\d{1,20}$/.test(cursor), 'invalid_cursor', 400);
        const userStreams = [...streams.values()].filter(owner => owner === user.id).length;
      requireThat(streams.size < 512 && userStreams < (options.maxEventStreamsPerUser ?? 16), 'event_stream_limit', 429);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        let busy = false, dirty = false, closed = false, draining = false, timer, unsubscribe, lastHeartbeat = Date.now();
        const cleanup = () => { closed = true; clearInterval(timer); unsubscribe?.(); res.off('drain', drained); streams.delete(res); };
        const ended = () => closed || res.destroyed || res.writableEnded;
        const finish = () => { cleanup(); if (!res.destroyed && !res.writableEnded) res.end(); };
        const write = frame => {
          if (ended()) return false;
          try { draining = !res.write(frame); return true; } catch { /* The response can close during an asynchronous poll. */ }
          finish(); return false;
        };
        res.once('close', cleanup);
        res.once('error', () => { cleanup(); res.destroy(); });
        req.once('close', cleanup);
        streams.set(res,user.id);
        const flush = async () => {
          if (ended()) return;
          if (busy || draining) { dirty = true; return; }
          busy = true; dirty = false;
          try {
            await auth.user(req); if (ended()) return;
            const r = deltaEnabled ? await feedAfter(id, cursor) : await owned(id, user);
            if (ended()) return;
            requireThat(r && r.owner === user.id && !r.deleted && Date.parse(r.deleteAt) > Date.now(), 'record_deleted', 410);
            const first = BigInt(r.first || r.events[0]?.cursor || r.cursor);
            if (BigInt(cursor) < first - 1n || BigInt(cursor) > BigInt(r.cursor)) {
              if (!write(`event: reset\ndata: ${JSON.stringify({ cursor: r.cursor })}\n\n`)) return;
              cursor = r.cursor;
            }
            for (const event of r.events.filter(e => BigInt(e.cursor) > BigInt(cursor))) {
              if (!write(`id: ${event.cursor}\ndata: ${JSON.stringify(event)}\n\n`)) return;
              cursor = event.cursor; if (draining) break;
            }
            if (!draining && Date.now() - lastHeartbeat >= 15000) { lastHeartbeat = Date.now(); write(heartbeat); }
          } catch {
            if (!ended()) { write('event: revoked\ndata: {}\n\n'); finish(); }
          } finally { busy = false; if (dirty && !draining && !ended()) queueMicrotask(flush); }
        };
        const drained = () => {
          draining = false;
          void flush();
        };
        res.on('drain', drained);
        if (!write(`: connected\n\n${heartbeat}`)) return;
        unsubscribe = repo.subscribeChanges(ids => {
          if (!ids.length || ids.includes(id)) void flush();
        }, { all: true });
        // Separate API/worker processes retain a bounded cross-process fallback.
        timer = setInterval(flush, 5000);
        void flush();
        return;
      }
      const record = await owned(id, user);
      enterModelUsage({repo,owner:user.id,recordId:record.id,workspaceId:record.workspaceId||'inbox',kind:'record'});
      if(await learningRoutes({req,res,url,action,repo,user,record,readBody,send,csrf:auth.csrf(user),requireLearning,learningService}))return;
      if (action === 'automation' && req.method === 'PATCH') {
        const body = await readBody(req, 4000);
        const config = recordMinutesConfig({...record,realtimeAudioConsent:record.realtimeAudioConsent||body.realtimeAudioConsent},await readConfig(repo.root));
      requireThat(!body.enabled || providerFeatures(config).minutes, 'minutes_not_configured', 503);
      requireThat(!body.enabled || !audioMinutesEnabled(config) || record.realtimeAudioConsent || body.realtimeAudioConsent === true, 'realtime_audio_consent_required', 403);
        const result = await changeOwned(id, user, r => { setAutomation(r, body); return publicRecord(r); });
        send(res, 200, result); return;
      }
      if (action === 'insights' && req.method === 'POST') {
        requireThat(providerStatus(await readConfig(repo.root)).textMinutes, 'minutes_not_configured', 503);
        await changeOwned(id, user, r => { r.analysisConsent = true; r.insights = null; delete r.intentRetryAt; emit(r, 'intents.requested'); });
        send(res, 202, {queued:true}); return;
      }
      if (action === '' && req.method === 'GET') { send(res, 200, publicRecord(record)); return; }
      if (action === 'screenshots' && req.method === 'GET') {
        const through = Number(url.searchParams.get('through') || record.visualRevision || 0);
        requireThat(Number.isSafeInteger(through) && through >= 0 && through <= (record.visualRevision || 0), 'invalid_screenshot', 400);
        const after = Number(url.searchParams.get('after') || 0);
        requireThat(Number.isSafeInteger(after) && after >= 0 && after <= through, 'invalid_screenshot', 400);
        const frames = (await meetingScreenshotFrames(repo, record, through, after)).map(({revision,atMs,jpeg})=>({revision,atMs,jpeg}));
        send(res, 200, {frames}, {'Cache-Control':'no-store'}); return;
      }
      if (action === 'corrections' && req.method === 'GET') { send(res, 200, await correctionCandidates(repo, record)); return; }
      if (action === 'corrections/model' && req.method === 'POST') {
        const config = await readConfig(repo.root);
        requireThat(providerFeatures(config).textMinutes, 'minutes_not_configured', 503);
        send(res, 200, await correctionCandidates(repo, record, {model:true,config})); return;
      }
      if (action.startsWith('minutes/versions/') && req.method === 'GET') {
        const revision = Number(action.slice('minutes/versions/'.length));
        const minutes = [...(record.minutesHistory || []), record.minutes].find(m => m?.revision === revision);
        requireThat(minutes, 'version_not_found', 404); send(res, 200, minutes); return;
      }
      if (action.startsWith('audio/') && req.method === 'GET') {
        const source = record.sources.find(source => source.id === action.slice(6));
        requireThat(record.retainAudio && !record.audioPurged && !record.audioCleanup && ['sealed', 'completed'].includes(record.capture) &&
          source?.stopped && Number.isSafeInteger(source.lastSequence) && source.lastSequence >= 0 && source.watermark === source.lastSequence, 'audio_unavailable', 404);
        const chunks = record.chunks.filter(chunk => chunk.sourceId === source.id).sort((a, b) => a.sequence - b.sequence);
        let sampleOffset = 0;
        requireThat(chunks.length === source.lastSequence + 1 && chunks.every((chunk, index) => {
          const contiguous = chunk.sequence === index && chunk.sampleOffset === sampleOffset;
          sampleOffset += chunk.sampleCount; return contiguous;
        }), 'audio_unavailable', 404);
        const leadingSamples = Math.round((source.timelineOffsetMs || 0) * 16);
        requireThat(Number.isSafeInteger(leadingSamples) && leadingSamples >= 0, 'audio_unavailable', 404);
        let firstSample = 0, lastSample = leadingSamples + sampleOffset;
        const segmentId = url.searchParams.get('segment');
        if (segmentId !== null || url.searchParams.has('revision')) {
          const segment = record.segments.find(segment => segment.id === segmentId && segment.sourceId === source.id);
          requireThat(segment && String(segment.revision) === url.searchParams.get('revision'), 'segment_revision_conflict', 409);
          firstSample = Math.round(segment.startMs * 16);
          lastSample = Math.min(lastSample, Math.round(segment.endMs * 16));
          requireThat(Number.isSafeInteger(firstSample) && Number.isSafeInteger(lastSample) && firstSample >= leadingSamples && lastSample > firstSample, 'audio_unavailable', 404);
        } else if (url.searchParams.get('waveform') === '1') {
          const key = waveformKey(chunks,leadingSamples), samples = leadingSamples + sampleOffset;
          const cached = record.waveforms?.[source.id];
          if (cached?.key === key && validWaveform(cached.value,samples)) { send(res,200,cached.value); return; }
          const waveform = await recordingWaveform(chunks, object => repo.readAudio(object), () => res.destroyed || res.writableEnded, leadingSamples);
          if (waveform) {
            await changeOwned(id,user,r=>{
              const currentSource = r.sources.find(s=>s.id===source.id), currentChunks = r.chunks.filter(c=>c.sourceId===source.id).sort((a,b)=>a.sequence-b.sequence);
              requireThat(!r.deleted && r.retainAudio && !r.audioPurged && !r.audioCleanup && Date.parse(r.deleteAt)>Date.now() && currentSource?.stopped && currentSource.watermark===currentSource.lastSequence && waveformKey(currentChunks,Math.round((currentSource.timelineOffsetMs||0)*16))===key,'audio_unavailable',404);
              r.waveforms ||= {}; r.waveforms[source.id] = {key,value:waveform}; return true;
            });
            if (!res.destroyed && !res.writableEnded) send(res, 200, waveform);
          }
          return;
        }
        const leadingBytes = leadingSamples * 2;
        const length = (lastSample - firstSample) * 2, total = length + 44;
        requireThat(length <= 0xffffffff - 36, 'audio_unavailable', 413);
        const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
        const start = range ? Number(range[1]) : 0, end = range && range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
        requireThat(start <= end && start < total, 'range_not_satisfiable', 416);
        res.writeHead(range ? 206 : 200, { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
          ...(url.searchParams.get('download') === '1' ? { 'Content-Disposition': attachmentHeader(`${record.title}-${source.label || source.kind}-${source.id.slice(0,8)}`, 'wav') } : {}),
          'Content-Length': end - start + 1, ...(range ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {}) });
        res.once('error', () => res.destroy());
        const write = async bytes => {
          if (!res.write(bytes)) await new Promise(resolve => {
            const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
            res.once('drain', done); res.once('close', done);
            if (res.destroyed || res.writableEnded) done();
          });
        };
        const reads=new Map();
      const readChunk=async index=>{
        let nextOffset=offset;
        for(let next=index;next<Math.min(chunks.length,index+4)&&nextOffset<=end;next++){
          if(!reads.has(next))reads.set(next,repo.readAudio(chunks[next].object).then(bytes=>({bytes}),error=>({error})));
          nextOffset+=chunks[next].sampleCount*2;
        }
        const pending=reads.get(index);reads.delete(index);const result=await pending;
        if(result.error)throw result.error;return result.bytes;
      };
      if (start < 44) await write(waveHeader(length).subarray(start, Math.min(44, end + 1)));
      const payloadStart = Math.max(44, start);
      let offset = 44 - firstSample * 2;
        for (let i = -1; end >= 44 && i < chunks.length; i++) {
          if (res.destroyed || res.writableEnded) break;
          const size=i===-1?leadingBytes:chunks[i].sampleCount*2;
          if(offset+size<=payloadStart){offset+=size;continue;}
          const from = Math.max(0, payloadStart - offset), until = Math.min(size, end - offset + 1);
          if (i === -1) {
            // Virtual silence aligns resumed sources without copying or changing stored PCM.
            let remaining = until - from;
            const silence = Buffer.alloc(Math.min(65536, remaining));
            while (remaining > 0 && !res.destroyed && !res.writableEnded) {
              const count = Math.min(remaining, silence.length); await write(silence.subarray(0,count)); remaining -= count;
            }
          } else {
            const bytes = await readChunk(i);
            if (res.destroyed || res.writableEnded) break;
            await write(bytes.subarray(from,until));
          }
          offset += size; if (offset > end) break;
        }
        if (!res.destroyed && !res.writableEnded) res.end(); return;
      }
      if (action === 'export' && req.method === 'GET') {
        const format = url.searchParams.get('format') || 'markdown'; requireThat(['markdown', 'json', 'ics', 'issues'].includes(format), 'invalid_format', 400);
        const exported = exportRecord(record, format);
        res.writeHead(200, { 'Content-Type': ['json', 'issues'].includes(format) ? 'application/json' : format === 'ics' ? 'text/calendar; charset=utf-8' : 'text/markdown; charset=utf-8',
          'Content-Disposition': attachmentHeader(record.title, format === 'markdown' ? 'md' : format === 'issues' ? 'issues.json' : format), 'Cache-Control': 'no-store' }); res.end(exported); return;
      }
      if (action === 'shares' && req.method === 'GET') { send(res, 200, { shares: record.shares.map(({ hash, ...s }) => s) }); return; }
      if (action === 'encrypted-shares' && req.method === 'GET') { send(res, 200, { shares: await encryptedSharing.list(user.id, id) }); return; }
      const editBytes=action==='minutes'&&req.method==='PATCH'&&record.minutes?Math.max(Buffer.byteLength(JSON.stringify(record.minutes)),Buffer.byteLength(JSON.stringify(manualMinutesContent(record.minutes)))):0;
      const bodyLimit=editBytes?Math.min(16*1024*1024,Math.max(600000,editBytes*3+65536)):600000;
      const body = await readBody(req, bodyLimit);
      let result;
      if (action === 'screenshots' && req.method === 'POST') {
        send(res, 200, await saveMeetingScreenshot(repo, record, user.id, body)); return;
      }
      if (action === 'corrections' && req.method === 'POST') {
        const vocabulary = await loadCorrectionVocabulary(repo, record);
        requireThat(body.fingerprint === vocabulary.fingerprint, 'vocabulary_revision_conflict', 409);
        result = await changeOwned(id, user, r => {
          requireThat(r.workspaceId === record.workspaceId, 'vocabulary_revision_conflict', 409);
          acceptVocabularyCorrection(r, body, vocabulary.entries); return publicRecord(r);
        });
      }
      else if (action === 'sources' && req.method === 'POST') result = await changeOwned(id, user, r => addSource(r, body));
      else if (action === 'seal' && req.method === 'POST') result = await changeOwned(id, user, r => { seal(r, body.sources); return publicRecord(r); });
      else if (action === 'pause' && req.method === 'POST') result = await changeOwned(id, user, r => { pause(r, body.sources); return publicRecord(r); });
      else if (action === 'retry' && req.method === 'POST') result = await changeOwned(id, user, r => {
        requireThat(!r.chunks.some(c => c.expired), 'temporary_audio_expired', 410);
        for (const c of r.chunks) if (c.state !== 'done') { c.attempts = 0; c.retryAt = 0; }
        for (const source of r.sources) if (source.asr?.state==='failed') { source.asr.attempts=0;source.asr.retryAt=0; }
        r.transcriptionRetryVersion = (r.transcriptionRetryVersion || 0) + 1; r.transcription = 'queued'; emit(r, 'transcription.retry'); return publicRecord(r);
      });
      else if (action === 'import-text' && req.method === 'POST') result = await changeOwned(id, user, r => {
        requireThat(r.capture !== 'recording' && r.capture !== 'sealed', 'capture_active');
        requireThat(typeof body.text === 'string' && body.text.trim() && body.text.length <= 100000, 'invalid_import', 400);
        const parts = body.text.split(/\n+/).filter(Boolean); requireThat(parts.length <= 1000, 'import_segment_limit', 400);
        for (const text of parts) r.segments.push({ id: randomUUID(), revision: 1, sourceId: 'text-import', startMs: 0, endMs: 0, text, speaker: '', edited: false });
        r.transcriptRevision++; r.capture = 'completed'; r.transcription = 'ready'; autoNameRecord(r); emit(r, 'transcript.imported'); return publicRecord(r);
      });
      else if (action.startsWith('segments/') && req.method === 'PATCH') result = await changeOwned(id, user, r => { editSegment(r, action.slice(9), body); return publicRecord(r); });
      else if (action === 'minutes' && req.method === 'POST') {
        const config = recordMinutesConfig({...record,realtimeAudioConsent:record.realtimeAudioConsent||body.realtimeAudioConsent},await readConfig(repo.root)), mode = body.mode || 'model';
        requireThat(['model', 'extractive'].includes(mode), 'invalid_minutes_mode', 400);
        requireThat(mode === 'extractive' || providerFeatures(config).minutes || providerFeatures(config).fixture, 'minutes_not_configured', 503);
        requireThat(mode !== 'model' || !audioMinutesEnabled(config) || record.realtimeAudioConsent || body.realtimeAudioConsent === true, 'realtime_audio_consent_required', 403);
      result = await changeOwned(id, user, r => { if (mode === 'model' && body.realtimeAudioConsent === true) r.realtimeAudioConsent = true; return requestMinutes(r, { ...body, mode, modelVersion: mode === 'extractive' ? 'local-extractive-v1' : minutesModelVersion(config) || 'default', modelRouting: mode === 'extractive' ? '' : minutesModelRouting(config) }); });
      }
      else if (action === 'minutes' && req.method === 'PATCH') result = await changeOwned(id, user, r => {
        requireThat(r.minutes && body.revision === r.minutesRevision, 'minutes_revision_conflict');
        const sourceCount=new Set(r.minutes.evidenceSnapshot.map(segment=>`${segment.id}:${segment.revision}`)).size;
        const baseline=manualMinutesContent(r.minutes);
        const capacity=Math.max(r.minutes.sections.length,baseline.sections.length),options={aggregate:true,maxSections:capacity>20*Math.max(1,sourceCount)?capacity:undefined};
        validateMinutes(body.minutes,r.minutes.evidenceSnapshot,undefined,options);
        const manual=manualMinutesContent(body.minutes);
        validateMinutes(manual,r.minutes.evidenceSnapshot,undefined,options);
        r.minutesHistory = [...(r.minutesHistory || []), r.minutes].slice(-10);
        r.minutesRevision++;
          const previous = { ...r.minutes },unchanged=JSON.stringify(manual)===JSON.stringify(baseline);
          if(!unchanged)for (const key of ['highlights','visuals','topics','tables','decisions','speakerSummaries','currentDiscussion']) delete previous[key];
          r.minutes = { ...previous, ...(unchanged?{}:manual), revision: r.minutesRevision, edited: true };
        delete r.minutes.attributionBaseRevision; autoNameRecord(r,r.minutes.title); emit(r, 'minutes.edited'); return publicRecord(r);
      });
      else if (action === 'translation/retry' && req.method === 'POST') result = await changeOwned(id,user,r=>{
        requireThat(body.target === r.translationTarget && r.translationTarget, 'translation_target_changed');
        const segment=r.segments.find(segment=>segment.id===body.segmentId);
        requireThat(segment && segment.revision===body.revision, 'segment_revision_conflict');
        requireThat(segment.translationError, 'translation_not_failed');
        for(const key of ['translationLease','translationFence','translationAttempts','translationRetryAt','translationError'])delete segment[key];
        emit(r,'translation.requeued',{segmentId:segment.id});return publicRecord(r);
      });
      else if (action === '' && req.method === 'PATCH') result = await changeOwned(id, user, r => {
        if (body.language !== undefined) {
          requireThat(typeof body.language === 'string' && /^(?:auto|[a-z]{2,3}(?:-[A-Za-z]{2,8})?)$/u.test(body.language), 'invalid_recognition_language', 400);
          requireThat(!['recording','sealed'].includes(r.capture) && r.chunks.every(c => c.state === 'done'), 'recognition_language_busy', 409);
          r.language = body.language;
        }
        if (body.title !== undefined) { requireThat(typeof body.title === 'string' && body.title.trim(), 'invalid_title', 400); const title = truncateText(body.title.trim(), 160); requireThat(title, 'invalid_title', 400); r.title = title; r.titleEdited = true; }
        if (body.notes !== undefined) { requireThat(body.notesRevision === r.notesRevision, 'notes_revision_conflict'); requireThat(typeof body.notes === 'string' && body.notes.length < 20000, 'invalid_notes', 400); r.notes = body.notes; r.notesRevision++; }
        if (body.translationTarget !== undefined) setTranslationTarget(r, body.translationTarget, requireThat);
        emit(r, 'record.updated'); return publicRecord(r);
      });
      else if (action === '' && req.method === 'DELETE') result = await changeOwned(id, user, r => {
        if (url.searchParams.has('emptyAt')) {
          requireThat(String(r.cursor) === url.searchParams.get('emptyAt') && r.capture === 'idle' && !r.sources.length
            && !r.segments.length && !r.notes?.trim() && !r.usage.samples && !r.visualRevision && !r.minutes, 'record_changed', 409);
        }
        r.deleted = true; delete r.waveforms; delete r.audioBackup; r.generation++; r.title = '已删除'; r.segments = []; r.notes = ''; r.minutes = null; r.liveMinutes = null; r.minutesHistory = []; r.insights = null; r.jobs = []; r.shares = []; r.cleanup = 'pending';
        emit(r, 'record.deleted'); return { deleted: true, cleanup: r.cleanup };
      });
      else if (action === 'encrypted-shares' && req.method === 'POST') result = await encryptedSharing.create(user.id, record, body);
      else if (action.startsWith('encrypted-shares/') && req.method === 'DELETE') result = await encryptedSharing.revoke(user.id, id, decodeURIComponent(action.slice(17)));
      else if (action === 'shares' && req.method === 'POST') {
        const token = randomBytes(32).toString('base64url');
        const scope = body.scope || 'minutes'; requireThat(scope === 'minutes', 'invalid_share_scope', 400);
        const share = { id: randomUUID(), hash: digest(token), scope, expires: Date.now() + 86400000, revoked: false };
        await changeOwned(id, user, r => { requireThat(r.minutes || r.liveMinutes || (scope === 'full' && r.segments.length), 'minutes_required'); r.shares = r.shares.filter(s => !s.revoked && s.expires > Date.now()); requireThat(r.shares.length < 20, 'share_limit', 429); r.shares.push(share); emit(r, 'share.created'); }); result = { token, id: share.id, scope, expires: share.expires };
      }
      else if (action.startsWith('shares/') && req.method === 'DELETE') result = await changeOwned(id, user, r => {
        const share = r.shares.find(s => s.id === action.slice(7)); requireThat(share, 'not_found', 404); share.revoked = true; emit(r, 'share.revoked'); return { revoked: true };
      });
      else throw new DomainError('not_found', 404);
      send(res, 200, result);
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      if (!(error instanceof DomainError)) { console.error('[record-api]', error.code || error.name); try { options.onError?.(error); } catch { /* Observability must not alter the response. */ } }
      send(res, error.status || 500, { error: error.code || 'internal_error' });
    }
  });
  server.requestTimeout = 30000; server.headersTimeout = 15000;
  return { repo, server, nativeAudio, localSession: () => auth.localSession?.(), start: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port ?? Number(process.env.RECORD_API_PORT || 3030), options.host || '127.0.0.1', () => {
        server.off('error', reject);
        resolve(server.address());
      });
    }),
    stop: async () => { for (const stream of streams.keys()) stream.end(); await new Promise(resolve => server.close(resolve)); stopTaskEvents(); taskProducers.close(); await nativeAudio?.close(); await feishu.close(); await gitSync?.close(); await agent?.close(); await meetingTasks(repo).close(); await repo.close(); } };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const network = installNetworkProxy();
  let repo, app, stopping;
  async function close() {
    try { if (app) await app.stop(); else await repo?.close(); }
    finally { await network.close(); }
  }
  try {
    repo = await createRepository();
    app = await createRecordServer({repo,seedDevelopment:true});
    console.log('[record-api]', await app.start());
  } catch (error) { await close(); throw error; }
  const stop = () => { stopping ??= close().then(() => process.exit(0)); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
