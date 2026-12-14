import { networkAgent } from './network-proxy.mjs';
import WebSocket from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync, gunzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { DomainError, requireThat } from '../../../packages/records/src/record.mjs';
import { doubaoRecognitionForLanguage, doubaoAudioConfig } from './asr-terms.mjs';

// OpenSpeech ASR v3 framing: header, optional sequence, length, gzip payload.
export function encodeAsrFrame(type, flags, payload, json = false) {
  const body = gzipSync(json ? Buffer.from(JSON.stringify(payload)) : payload);
  const size = Buffer.alloc(4); size.writeUInt32BE(body.length);
  return Buffer.concat([Buffer.from([0x11, type << 4 | flags, (json ? 0x10 : 0) | 1, 0]), size, body]);
}
export function decodeAsrFrame(frame) {
  requireThat(Buffer.isBuffer(frame) && frame.length >= 8 && frame[0] >> 4 === 1, 'doubao_invalid_frame', 502);
  const type = frame[1] >> 4, flags = frame[1] & 15;
  let offset = (frame[0] & 15) * 4, sequence;
  requireThat(offset >= 4 && offset + (flags & 1 ? 8 : 4) <= frame.length, 'doubao_invalid_frame', 502);
  if (flags & 1) { sequence = frame.readInt32BE(offset); offset += 4; }
  if (type === 15) {
    requireThat(offset + 8 <= frame.length && frame.readUInt32BE(offset + 4) === frame.length - offset - 8, 'doubao_invalid_frame', 502);
    throw new DomainError(`doubao_asr_${frame.readUInt32BE(offset)}`, 502);
  }
  requireThat(type === 9 && offset + 4 <= frame.length, 'doubao_invalid_frame', 502);
  const size = frame.readUInt32BE(offset); offset += 4;
  requireThat(size <= 2000000 && offset + size === frame.length, 'doubao_invalid_frame', 502);
  requireThat([0x10, 0x11].includes(frame[2]) && flags <= 3, 'doubao_invalid_frame', 502);
  let result;
  try {
    const payload = frame[2] === 0x11 ? gunzipSync(frame.subarray(offset), {maxOutputLength:2000000}) : frame.subarray(offset);
    result = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(payload));
  } catch { throw new DomainError('doubao_invalid_frame', 502); }
  requireThat(result && typeof result === 'object' && !Array.isArray(result), 'doubao_invalid_frame', 502);
  return { final: Boolean(flags & 2) || sequence < 0, result };
}
export async function transcribeDoubaoAsr(bytes, language, config, options = {}) {
  const recognition = doubaoRecognitionForLanguage(config, language);
  const socket = new WebSocket(config.DOUBAO_ASR_URL, { agent: networkAgent(), headers: { 'X-Api-Key': config.DOUBAO_API_KEY, 'X-Api-Resource-Id': config.DOUBAO_ASR_RESOURCE_ID, 'X-Api-Connect-Id': randomUUID() }, handshakeTimeout: 10000, maxPayload: 2000000 });
  return new Promise((resolve, reject) => {
    let settled = false, sendTimer;
    const done = (error, text) => {
      if (settled) return; settled = true; clearTimeout(timer); clearInterval(sendTimer);
      socket.removeAllListeners(); socket.on('error', () => {});
      if (socket.readyState === WebSocket.OPEN) socket.close(); else socket.terminate();
      if (error) reject(error); else resolve(text);
    };
    const timer = setTimeout(() => done(new DomainError('doubao_completion_timeout', 502)), options.timeout || 45000);
    socket.once('error', () => done(new DomainError('doubao_connection_failed', 502)));
    socket.once('unexpected-response', (_req, response) => { response.resume(); done(new DomainError(`doubao_http_${response.statusCode}`, 502)); });
    socket.once('close', () => done(new DomainError('doubao_incomplete_session', 502)));
    socket.once('open', () => {
      socket.send(encodeAsrFrame(1, 0, { user: { uid: 'meeting-studio' }, audio: doubaoAudioConfig(config,language), request: recognition }, true));
      let offset = 0;
      const send = () => {
        if (settled || socket.readyState !== WebSocket.OPEN) return;
        const last = offset + 6400 >= bytes.length;
        socket.send(encodeAsrFrame(2, last ? 2 : 0, bytes.subarray(offset, offset + 6400)));
        offset += 6400;
        if (last) clearInterval(sendTimer);
      };
      sendTimer = setInterval(send, options.interval ?? 100); send();
    });
    socket.on('message', frame => {
      try {
        const {final, result} = decodeAsrFrame(frame);
        if (result.code && result.code !== 1000 && result.code !== 20000000) { done(new DomainError(`doubao_asr_${Number(result.code) || 'failed'}`, 502)); return; }
        if (final) { requireThat(result.result?.text === undefined || typeof result.result.text === 'string', 'doubao_missing_transcript', 502); done(null, result.result?.text || ''); }
      } catch (error) { done(error instanceof DomainError ? error : new DomainError('doubao_invalid_response', 502)); }
    });
  });
}

// One source owns one connection; definite utterances can arrive before the negative tail packet.
export function createDoubaoSpeakerStream(language, config, options={}) {
  const recognition = doubaoRecognitionForLanguage(config,language);
  const socket=new WebSocket(config.DOUBAO_ASR_URL,{agent:networkAgent(),headers:{'X-Api-Key':config.DOUBAO_API_KEY,'X-Api-Resource-Id':config.DOUBAO_ASR_RESOURCE_ID,'X-Api-Request-Id':randomUUID(),'X-Api-Connect-Id':randomUUID()},handshakeTimeout:10000,maxPayload:2000000});
  const state={latest:null,preview:null,error:null,complete:false,runtime:{}};
  let previousTurns = [];
  const turnKey = turn => `${turn.startMs}:${turn.endMs}:${turn.speakerId ?? ''}`;
  const createdAt=Date.now();let audioStartedAt;
  const elapsed=()=>audioStartedAt==null ? undefined : Date.now()-audioStartedAt;
  let drainTimer,rejectReady,closed=false,receivedText=false,receivedTurns=false;
  const lifetime=new AbortController();
  const fail=error=>{
    if(closed || state.complete || state.error)return;
    state.error=error instanceof DomainError ? error : new DomainError('doubao_connection_failed',502);
    if(!(error instanceof DomainError) && /^[A-Z0-9_]{1,60}$/.test(error?.code||''))state.error.transportCode=error.code;
  };
  const ready=new Promise((resolve,reject)=>{rejectReady=reject;
    socket.once('open',()=>{
      state.runtime.connectionMs=Date.now()-createdAt;
      socket.send(encodeAsrFrame(1,0,{user:{uid:'meeting-studio'},audio:doubaoAudioConfig(config,language),request:{...recognition,enable_speaker_info:true,ssd_version:'200'}},true)); resolve();
    });
    socket.on('error',error=>{fail(error);reject(state.error || error);});
    socket.once('unexpected-response',(_request,response)=>{response.resume();fail(new DomainError(`doubao_http_${response.statusCode}`,502));reject(state.error);socket.terminate();});
  });
  ready.catch(()=>{});
  // A close before 'open' must settle ready, too.
  socket.on('close',()=>{clearTimeout(drainTimer);fail(new DomainError('doubao_incomplete_session',502));if(state.error)rejectReady(state.error);});
  socket.on('message',frame=>{
    if (closed || state.error || state.complete) return;
    try {
      const {final,result}=decodeAsrFrame(frame);
      if(result.code && ![1000,20000000].includes(result.code))throw new DomainError(`doubao_asr_${Number(result.code)||'failed'}`,502);
      const data=result.result || {}; receivedText ||= Boolean(data.text?.trim());
      if(data.text?.trim() && state.runtime.firstTextMs==null)state.runtime.firstTextMs=elapsed();
      const drafts=(data.utterances||[]).filter(u=>u.definite!==true && u.text?.trim());
      state.preview=final ? null : drafts.length ? {text:drafts.map(u=>u.text).join(''),startMs:Number(drafts[0].start_time??0)} : !data.utterances?.length && data.text?.trim() ? {text:data.text,startMs:0} : null;
      const turns=(data.utterances||[]).filter(u=>final || u.definite===true).map(u=>({text:u.text,startMs:Number(u.start_time ?? 0),endMs:Number(u.end_time),speakerId:u.additions?.speaker_id ?? u.speaker_id ?? u.additions?.speaker ?? u.speaker ?? null}));
      receivedTurns ||= turns.some(t=>t.text?.trim());
      if(turns.some(t=>t.text?.trim()) && state.runtime.firstConfirmedMs==null)state.runtime.firstConfirmedMs=elapsed();
      // Cumulative snapshots often repeat hours of persisted turns. Retain one
      // bounded snapshot for comparison and forward only changed intervals.
      if (turns.length) {
        const intervals = new Map();
        for (const turn of turns) {
          if (turn.speakerId == null) continue;
          const key = `${turn.startMs}:${turn.endMs}`, prior = intervals.get(key);
          if (prior && String(prior.speakerId) !== String(turn.speakerId)) prior.overlap = turn.overlap = true;
          else if (!prior) intervals.set(key, turn);
          else if (prior.overlap) turn.overlap = true;
        }
        const changes = turns.filter((turn, i) => {
          const previous = previousTurns[i];
          return !previous || previous.startMs !== turn.startMs || previous.endMs !== turn.endMs ||
            previous.speakerId !== turn.speakerId || previous.text !== turn.text || previous.overlap !== turn.overlap;
        });
        if (changes.length) {
          const pending = new Map();
          for (const turn of state.latest || []) pending.set(turnKey(turn), turn);
          for (const turn of changes) pending.set(turnKey(turn), turn);
          let budget = 4 * 1024 * 1024;
          for (const turn of pending.values()) {
            budget -= 128 + 2 * ((turn.text?.length || 0) + String(turn.speakerId ?? '').length);
            requireThat(budget >= 0, 'doubao_pending_turn_limit', 502);
          }
          state.latest = [...pending.values()];
        }
        previousTurns = turns;
      }
      if(final){if(receivedText && !receivedTurns)throw new DomainError('doubao_utterances_missing',502);state.complete=true;state.runtime.totalMs=elapsed();clearTimeout(drainTimer);socket.close();}
      options.onUpdate?.(state);
    }catch(error){fail(error);socket.close();}
  });
  function sendFrame(frame,signal){
    return new Promise((resolve,reject)=>{
      const finish=error=>{signal.removeEventListener('abort',abort);if(error)reject(error);else resolve();};
      const abort=()=>finish(signal.reason);
      signal.addEventListener('abort',abort,{once:true});
      if(signal.aborted){abort();return;}
      try{socket.send(frame,finish);}catch(error){finish(error);}
    });
  }
  return {
    state,ready,
    async write(bytes){
      await ready;
      const deadline=new AbortController();
      const timer=setTimeout(()=>deadline.abort(new DomainError('doubao_completion_timeout',502)),options.timeout??45000);
      const signal=AbortSignal.any([lifetime.signal,deadline.signal]);
      audioStartedAt??=Date.now();
      try{
        signal.throwIfAborted();
        for(let i=0;i<bytes.length;i+=6400){
          if(state.error)throw state.error;
          await sendFrame(encodeAsrFrame(2,0,bytes.subarray(i,i+6400)),signal);
          if(i+6400<bytes.length)await delay(options.interval??100,undefined,{signal});
        }
      }catch(error){
        const reason=signal.aborted?signal.reason:error;
        fail(reason);socket.terminate();throw state.error||reason;
      }finally{clearTimeout(timer);}
    },
    end(){
      if(closed || drainTimer || state.error || state.complete)return;
      if(socket.readyState!==WebSocket.OPEN){fail(new DomainError('doubao_incomplete_session',502));return;}
      try {socket.send(encodeAsrFrame(2,2,Buffer.alloc(0)),error=>{if(error)fail(error);});}
      catch(error){fail(error);return;}
      drainTimer=setTimeout(()=>{fail(new DomainError('doubao_completion_timeout',502));socket.terminate();},options.timeout??45000);drainTimer.unref?.();},
    close(){closed=true;clearTimeout(drainTimer);const error=new DomainError('doubao_stream_cancelled',502);lifetime.abort(error);rejectReady(error);socket.on('error',()=>{});socket.terminate();},
  };
}
