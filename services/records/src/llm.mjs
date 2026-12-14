import {meterModelCall} from './model-usage.mjs';
import {modelResponseError} from './model-errors.mjs';
import { normalizeConfig, configured, reasoningEfforts } from './config.mjs';
import { DomainError, requireThat } from '../../../packages/records/src/record.mjs';
import { tokenUsage as readTokenUsage } from '../../../packages/records/src/usage.mjs';

const outputText = response => response.output_text || (response.output || []).flatMap(item => item.content || []).filter(part => part.type === 'output_text').map(part => part.text || '').join('');

// One interface hides Chat Completions / Responses and buffered / SSE transports.
// Deltas are provisional; only the returned JSON may enter domain validation.
export function modelEndpoint(address, protocol) {
 try {
  const url=new URL(address);
  if(url.search||!/^\/v\d+\/?$/.test(url.pathname))return address;
  url.pathname=url.pathname.replace(/\/$/,'')+(protocol==='responses'?'/responses':'/chat/completions');
  return url.href;
 } catch { return address; }
}

async function completeModelJsonRaw(messages, input = process.env, { onDelta, onUsage, onRequest, signal, jsonSchema, reasoningEffort, maxOutputTokens, timeoutMs = 120000 } = {}) {
  const env = normalizeConfig(input), responses = env.LLM_PROTOCOL === 'responses';
  requireThat(configured(env.LLM_API_KEY) && env.LLM_MODEL, 'minutes_not_configured', 503);
  const streaming = typeof onDelta === 'function', started = Date.now();
  const deadline = AbortSignal.timeout(timeoutMs), requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const body = responses
    ? { model: env.LLM_MODEL, input: messages, store: false, text: { format: { type: 'json_object' } }, stream: streaming }
    : { model: env.LLM_MODEL, messages, response_format: { type: 'json_object' }, stream: streaming, ...(streaming ? { stream_options: { include_usage: true } } : {}) };
  const effort=reasoningEffort ?? env.LLM_REASONING_EFFORT;
  requireThat(reasoningEfforts.includes(effort),'invalid_llm_reasoning_effort',400);
  if(!['auto','default'].includes(effort)){if(responses)body.reasoning={effort};else body.reasoning_effort=effort;}
  if(maxOutputTokens!==undefined){requireThat(Number.isSafeInteger(maxOutputTokens)&&maxOutputTokens>0&&maxOutputTokens<=131072,'invalid_llm_token_budget',500);body[responses?'max_output_tokens':'max_completion_tokens']=maxOutputTokens;}
  if(jsonSchema && env.LLM_STRUCTURED_OUTPUTS === 'true'){
    const format={type:'json_schema',name:'meeting_minutes',schema:jsonSchema,strict:true};
    if(responses)body.text.format=format;else body.response_format={type:'json_schema',json_schema:{name:format.name,schema:jsonSchema,strict:true}};
  }
  let usage = {};
  const reportUsage=async input=>{
    const incoming=readTokenUsage(input);let changed=false;
    for(const [field,value] of Object.entries(incoming))if(usage[field]===undefined || value>usage[field]){usage[field]=value;changed=true;}
    if(changed && onUsage)await onUsage({...usage});
  };
  let response;
  const checkAbort=()=>{
    if(requestSignal.reason?.name==='TimeoutError')throw new DomainError('llm_timeout',502);
    requestSignal.throwIfAborted();
  };
  checkAbort();
  if(onRequest)await onRequest();
  try { response = await fetch(modelEndpoint(env.LLM_API_URL,env.LLM_PROTOCOL), { method: 'POST', signal: requestSignal, headers: { Authorization: `Bearer ${env.LLM_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
  catch { checkAbort(); throw new DomainError('llm_connection_failed', 502); }
  if (!response.ok) {
    let result; try { result=await response.json(); } catch { /* Upstream bodies may contain sensitive details. */ }
    await reportUsage(result?.usage);
    throw modelResponseError(response.status,result);
  }
  let text = '', firstTokenMs = null, completed = false, finishReason;
  const streamed = (response.headers.get('content-type') || '').includes('text/event-stream');
  const append = async delta => {
    requireThat(typeof delta === 'string', 'invalid_llm_response', 502);
    if (!delta) return;
    text += delta; requireThat(text.length <= 1000000, 'llm_response_too_large', 502);
    firstTokenMs ??= Date.now() - started;
    if (onDelta) await onDelta(delta, { firstTokenMs, elapsedMs: Date.now() - started });
  };
  try {
    if (!streamed) {
      const source = await response.text(); requireThat(source.length <= 2000000, 'llm_response_too_large', 502);
      requireThat(!(response.headers.get('content-type') || '').toLowerCase().includes('text/html') && !/^\s*(?:<!doctype\s+html\b|<html\b)/i.test(source), 'llm_endpoint_not_api', 502);
      const result = JSON.parse(source);
      await reportUsage(result.usage);
      requireThat(!responses || !result.status || result.status === 'completed', 'llm_stream_incomplete', 502);
      requireThat(responses || !['length','content_filter'].includes(result.choices?.[0]?.finish_reason), 'llm_stream_incomplete', 502);
      await append(responses ? outputText(result) : result.choices?.[0]?.message?.content);
      completed = true;
    } else {
      const decoder = new TextDecoder(), reader = response.body.getReader();
      let buffer = '', bytesRead = 0;
      async function frame(value) {
        const data = value.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data) return;
        if (data === '[DONE]') { if (!responses) completed = true; return; }
        const event = JSON.parse(data);
        await reportUsage(event.usage || event.response?.usage);
        if (event.error || ['error', 'response.failed', 'response.incomplete'].includes(event.type)) throw modelResponseError(400,event.response||event,'llm_stream_failed');
        if (responses) {
          if (event.type === 'response.output_text.delta') await append(event.delta);
          if (event.type === 'response.completed') {
            requireThat(!event.response?.status || event.response.status === 'completed', 'llm_stream_incomplete', 502);
            if (!text) await append(outputText(event.response || {}));
            completed = true;
          }
        } else {
          const choice = event.choices?.[0];
          if (choice?.delta?.content) await append(choice.delta.content);
          if (choice?.finish_reason) finishReason = choice.finish_reason;
        }
      }
      try {
        while (!completed) {
          const next = await reader.read(); if (next.done) break;
          bytesRead += next.value.length; requireThat(bytesRead <= 4000000, 'llm_response_too_large', 502);
          buffer = (buffer + decoder.decode(next.value, { stream: true })).replace(/\r\n/g, '\n');
          let boundary; while ((boundary = buffer.indexOf('\n\n')) >= 0) { const value = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2); await frame(value); if(completed)break; }
        }
        if(!completed){buffer += decoder.decode(); if (buffer.trim()) await frame(buffer);}
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      requireThat((completed || (!responses && finishReason==='stop')) && finishReason !== 'length' && finishReason !== 'content_filter', 'llm_stream_incomplete', 502);
    }
    const result = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
    requireThat(result && typeof result === 'object' && !Array.isArray(result), 'invalid_llm_response', 502);
    return { ...result, usageTokens: usage.totalTokens ?? 0, tokenUsage:usage, usageReported:Object.keys(usage).length>0, runtime: { protocol: env.LLM_PROTOCOL, streamed, firstTokenMs, durationMs: Date.now() - started } };
  } catch (error) { checkAbort(); if (error instanceof DomainError) throw error; throw new DomainError('invalid_llm_response', 502); }
}

export function completeModelJson(messages, input = process.env, options = {}){return meterModelCall(input,options,callbacks=>completeModelJsonRaw(messages,input,callbacks));}
