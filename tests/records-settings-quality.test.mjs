import {modelRoleValues,modelRoleLabels,updateModelRole} from '../apps/web/src/provider-settings.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { transform } from 'esbuild';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { gunzipSync, gzipSync } from 'node:zlib';
import { normalizeConfig, readConfig, saveConfig } from '../services/records/src/config.mjs';
import { completeJson } from '../services/records/src/providers.mjs';
import { createDoubaoSpeakerStream, transcribeDoubaoAsr } from '../services/records/src/doubao.mjs';

test('model addresses remain exactly configured across save, read and protocol changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'settings-quality-'));
  try {
    for (const url of ['https://models.example/v1', 'https://models.example/', 'https://models.example/custom/?region=cn', 'https://models.example/v1/chat/completions']) {
      for (const protocol of ['responses', 'chat-completions']) {
        const values = await saveConfig(root, { LLM_API_URL: url, LLM_PROTOCOL: protocol }, {});
        assert.equal(values.LLM_API_URL, url);
        assert.equal((await readConfig(root, {})).LLM_API_URL, url);
        assert.equal(normalizeConfig({ LLM_API_URL: url, LLM_PROTOCOL: protocol }).LLM_API_URL, url);
      }
    }
    assert.equal(normalizeConfig({ LLM_API_URL: '' }).LLM_API_URL, '');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('model requests use the configured URL without rewriting the path', async () => {
  const original = globalThis.fetch;
  let requested;
  globalThis.fetch = async url => {
    requested = url;
    return new Response(JSON.stringify({ output_text: '{"ok":true}' }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    const url = 'https://models.example/v1?route=custom';
    await completeJson([], { LLM_API_URL: url, LLM_PROTOCOL: 'responses', LLM_MODEL: 'fixture', LLM_API_KEY: 'fixture-key' });
    assert.equal(requested, url);
  } finally { globalThis.fetch = original; }
});

function finalFrame() {
  const body = gzipSync(Buffer.from(JSON.stringify({ result: { text: '聆记使用 Redis Sentinel。', utterances: [{ text: '聆记使用 Redis Sentinel。', start_time: 0, end_time: 200, definite: true }] } })));
  const size = Buffer.alloc(4); size.writeUInt32BE(body.length);
  return Buffer.concat([Buffer.from([0x11, 0x92, 0x11, 0]), size, body]);
}
test('batch and speaker recognition send the same bounded terminology with second-pass recognition', async () => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise(resolve => server.once('listening', resolve));
  const requests = [];
  server.on('connection', socket => socket.on('message', bytes => {
    if (bytes[1] >> 4 === 1) requests.push(JSON.parse(gunzipSync(bytes.subarray(8)).toString()));
    else if (bytes[1] & 2) socket.send(finalFrame());
  }));
  const config = { DOUBAO_ASR_URL: `ws://127.0.0.1:${server.address().port}/api/v3/sauc/bigmodel_async`, DOUBAO_ASR_RESOURCE_ID: 'fixture', DOUBAO_API_KEY: 'fixture', DOUBAO_ASR_HOTWORDS: '聆记, Redis Sentinel，聆记;FMS' };
  let client;
  try {
    await transcribeDoubaoAsr(Buffer.alloc(6400), 'zh', config, { interval: 0 });
    client = createDoubaoSpeakerStream('zh', config);
    await client.ready; await client.write(Buffer.alloc(6400)); client.end();
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('fixture timeout')), 2000);
      const timer = setInterval(() => { if (client.state.complete || client.state.error) { clearInterval(timer); clearTimeout(deadline); client.state.error ? reject(client.state.error) : resolve(); } }, 5);
    });
    assert.equal(requests.length, 2);
    for (const { request } of requests) {
      assert.equal(request.enable_nonstream, true);
      assert.equal(request.enable_itn, true);
      assert.equal(request.enable_ddc, false, 'verbatim recognition must preserve spoken repetitions');
      assert.deepEqual(JSON.parse(request.corpus.context).hotwords, [{ word: '聆记' }, { word: 'Redis Sentinel' }, { word: 'FMS' }]);
    }
    for(const init of requests)assert.equal(init.audio.language,undefined,'async second-pass recognition does not support audio.language');
    await transcribeDoubaoAsr(Buffer.alloc(6400), 'ja', config, { interval: 0 });
    await transcribeDoubaoAsr(Buffer.alloc(6400), 'zh', { ...config, DOUBAO_ASR_URL: config.DOUBAO_ASR_URL.replace('bigmodel_async', 'bigmodel') }, { interval: 0 });
    assert.equal(requests[2].request.enable_nonstream, undefined);
    assert.equal(requests[3].request.enable_nonstream, undefined);
  } finally { client?.close(); for (const socket of server.clients) socket.terminate(); await new Promise(resolve => server.close(resolve)); }
});

test('terminology settings validate limits and can be cleared', async () => {
  const root = await mkdtemp(join(tmpdir(), 'asr-terms-'));
  try {
    assert.equal((await saveConfig(root, { DOUBAO_ASR_HOTWORDS: '聆记, FMS' }, {})).DOUBAO_ASR_HOTWORDS, '聆记, FMS');
    assert.equal((await readConfig(root, {})).DOUBAO_ASR_HOTWORDS, '聆记, FMS');
    await assert.rejects(saveConfig(root, { DOUBAO_ASR_HOTWORDS: Array.from({ length: 101 }, (_, i) => `term${i}`).join(',') }, {}), { code: 'invalid_asr_hotwords' });
    await assert.rejects(saveConfig(root, { DOUBAO_ASR_HOTWORDS: ['甲'.repeat(40), '乙'.repeat(40), '丙'.repeat(40)].join(',') }, {}), { code: 'invalid_asr_hotwords' });
    await assert.rejects(transcribeDoubaoAsr(Buffer.alloc(0), 'zh', { DOUBAO_ASR_URL: 'ws://localhost/api/v3/sauc/bigmodel_async', DOUBAO_ASR_HOTWORDS: '甲'.repeat(51) }), { code: 'invalid_asr_hotwords' });
    await saveConfig(root, { DOUBAO_ASR_HOTWORDS: '' }, {});
    assert.equal((await readConfig(root, {})).DOUBAO_ASR_HOTWORDS, '');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('audio-only settings render the shared model fields and omit independent ASR credentials',async()=>{
 const source=await readFile(new URL('../apps/web/src/components/ProviderSettings.tsx',import.meta.url),'utf8');
 const code=(await transform(source.replace(/^import .*$/gm,'').replace('export function','function')+'\nexports.render=ProviderSettings;',{loader:'tsx'})).code;
 const config={MINUTES_MODE:'doubao-audio-only',LLM_PROTOCOL:'responses',ASR_PROVIDER:'doubao'};
 const states=[config,'doubao','','',false,config];let cursor=0;
 const sandbox={exports:{},React:{Fragment:'fragment',createElement:(tag,attributes,...children)=>({tag:typeof tag==='string'?tag:'component',attributes,children})},useState:()=>[states[cursor++],()=>{}],useRef:value=>({current:value}),useEffect(){},useCallback:fn=>fn,modelRoleValues,modelRoleLabels,updateModelRole,CaretDown(){},ModelCapabilities(){},CapabilitySwitch(){},ModuleConnectionCheck(){},Button(){},Status(){},Select(){},Toast(){},CloudCheck(){},GearSix(){},Plug(){}};
 vm.runInNewContext(code,sandbox);const result=JSON.stringify(sandbox.exports.render({saved:async()=>{}}));
 assert.match(result,/doubao-audio-only/);assert.match(result,/LLM_API_KEY/);assert.doesNotMatch(result,/DOUBAO_API_KEY/);assert.match(result,/name":"ASR_PROVIDER/);
 assert.doesNotMatch(result,/fine-print|15 秒短批次|当前输入方式由 AI 纪要模型同时提供转录/);
 const nodes=value=>value && typeof value==='object'?[value,...Object.values(value).flatMap(nodes)]:[];
 const effort=nodes(JSON.parse(result)).find(node=>node.attributes?.name==='LLM_REASONING_EFFORT');
 assert.deepEqual(effort.attributes.options.map(option=>option.label),['自动','低','中','高','更高']);
 assert.doesNotMatch(source,/DOUBAO_AST_|旧版双密钥/);
});


test('provider settings stay visible while loading and keep the transcription selector in audio-only mode', async () => {
  const source = await readFile(new URL('../apps/web/src/components/ProviderSettings.tsx', import.meta.url), 'utf8');
  const code = (await transform(source.replace(/^import .*$/gm, '').replace('export function', 'function') + '\nexports.render=ProviderSettings;', { loader: 'tsx' })).code;
  for (const config of [null, { MINUTES_MODE: 'doubao-audio-only', ASR_PROVIDER: 'doubao', LLM_PROTOCOL: 'responses' }]) {
    const states = [config, 'doubao', '', '', false, config || {}]; let cursor = 0;
    const sandbox = { exports: {}, React: { Fragment: 'fragment', createElement: (tag, attributes, ...children) => ({tag: typeof tag === 'string' ? tag : 'component', attributes, children}) }, useState: () => [states[cursor++], () => {}], useRef: value => ({current: value}), useEffect() {}, useCallback: fn => fn, createPortal: children => children, modelRoleValues,modelRoleLabels,updateModelRole,CaretDown(){}, ModelCapabilities() {}, CapabilitySwitch() {}, ModuleConnectionCheck() {}, Button() {}, Status() {}, Select() {}, Toast() {}, CloudCheck() {}, GearSix() {}, Plug() {} };
    vm.runInNewContext(code, sandbox);
    const result = JSON.stringify(sandbox.exports.render({saved: async () => {}, actionsTarget: {}}));
    assert.match(result, /语音转录/);
    assert.match(result, /"label":"转录方式","name":"ASR_PROVIDER"/);
    assert.match(result, /ASR_PROVIDER/);
    assert.match(result, /MINUTES_MODE/);
    assert.match(result, /provider-settings/);
    if (!config) assert.match(result, /"aria-busy":true/);
  }
});

test('module connection checks isolate results and discard responses after a config change',async()=>{
  const source=await readFile(new URL('../apps/web/src/components/ModuleConnectionCheck.tsx',import.meta.url),'utf8');
  const code=(await transform(source.replace(/^import .*$/gm,'').replace('export function','function')+'\nexports.render=ModuleConnectionCheck;',{loader:'tsx'})).code;
  function harness(){
    const slots=[],effects=[];let cursor=0;
    const box={exports:{},AbortController,messageOf:error=>error.message,React:{createElement:(type,props,...children)=>({type,props,children})},Button(){},ArrowsClockwise(){},Check(){},Clock(){},WarningCircle(){},
      useState:initial=>{const i=cursor++;if(!(i in slots))slots[i]=initial;return[slots[i],value=>{slots[i]=typeof value==='function'?value(slots[i]):value;}];},
      useRef:initial=>{const i=cursor++;return slots[i]||={current:initial};},
      useEffect:(run,deps)=>{const i=cursor++;if(!slots[i]||deps.some((value,index)=>value!==slots[i][index]))effects.push(run);slots[i]=deps;}};
    vm.runInNewContext(code,box);
    return props=>{cursor=0;const tree=box.exports.render(props);effects.splice(0).forEach(effect=>effect());return tree;};
  }
  const nodes=value=>value&&typeof value==='object'?[value,...(value.children||[]).flat(Infinity).flatMap(nodes)]:[];
  const state=tree=>nodes(tree).find(node=>node.props?.['data-state'])?.props['data-state'];
  const click=tree=>nodes(tree).find(node=>node.props?.onClick).props.onClick();
  const render=harness(),other=harness();let resolve,calls=0,signal;
  let props={label:'纪要模型',revision:'saved-1',check:async input=>{calls++;signal=input;return await new Promise(yes=>{resolve=yes;});}};
  render(props);click(render(props));assert.equal(state(render(props)),'pending');
  assert.equal(state(other({...props,label:'语音转录'})),'idle');
  props={...props,revision:'edited-2',blockedReason:'请先保存'};render(props);assert.equal(signal.aborted,true);assert.equal(state(render(props)),'stale');
  resolve('old success');await new Promise(yes=>setImmediate(yes));assert.equal(state(render(props)),'stale');
  click(render(props));assert.equal(calls,1,'unsaved draft cannot probe the saved config');
  props={...props,revision:'saved-2',blockedReason:undefined,check:async()=>{throw Error('module offline');}};
  render(props);click(render(props));await new Promise(yes=>setImmediate(yes));assert.equal(state(render(props)),'error');
  assert.equal(state(other({...props,label:'语音转录'})),'idle');
});
