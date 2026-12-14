import {createSettingsCache} from '../apps/web/src/settings-cache.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {transpileTypeScript} from './helpers/typescript.mjs';
const source=await Promise.all(['api.ts','downloads.ts','provider-settings.ts'].map(async file=>transpileTypeScript(await readFile(new URL(`../apps/web/src/${file}`,import.meta.url),'utf8')).replace(/^import .*$/gm,'').replace(/export /g,'')));
function harness(fetch){const sandbox={createSettingsCache,exports:{},fetch,URL,AbortSignal,location:{origin:'https://studio.example'},performance:{now:()=>0},trace:()=>{}};vm.runInNewContext(source.join('\n')+'\nObject.assign(exports,{fetchDownload,protocolForAddress,api});',sandbox);return sandbox.exports;}
test('backup reads authenticated response before returning a named download and preserves HTTP errors',async()=>{
  const blob={size:200};let request;
  const h=harness(async(href,options)=>{request={href,options};return{ok:true,blob:async()=>blob,headers:new Map([['content-disposition','attachment; filename="meeting.json"']])};});
  const file=await h.fetchDownload('/api/records/example/export?format=json');
  assert.equal(request.options.credentials,'same-origin');assert.equal(request.options.cache,'no-store');assert.equal(file.filename,'meeting.json');assert.equal(file.blob,blob);
  const failed=harness(async()=>({ok:false,status:401,json:async()=>({error:'session_expired'})}));
  await assert.rejects(failed.fetchDownload('/api/records/example/export?format=json'),error=>error.code==='session_expired'&&error.message.includes('登录已过期'));
  const proxy=harness(async()=>({ok:false,status:502,json:async()=>{throw Error('html');}}));
  await assert.rejects(proxy.fetchDownload('/api/records/example/export?format=json'),error=>error.code==='download_failed');
});
test('address editing prefers Responses while recognizing explicit legacy Chat paths',()=>{
  const {protocolForAddress}=harness(()=>{});
  assert.equal(protocolForAddress('https://models.example/v1'),'responses');
  assert.equal(protocolForAddress('https://models.example/v1/responses'),'responses');
  assert.equal(protocolForAddress('https://models.example/v1/chat/completions?region=cn'),'chat-completions');
});
test('downloads preserve Unicode meeting filenames and fall back for malformed encoding',async()=>{
  const h=header=>harness(async()=>({ok:true,blob:async()=>({size:10}),headers:new Map([['content-disposition',header]])}));
  assert.equal((await h("attachment; filename=\"meeting.wav\"; filename*=UTF-8''%E4%BC%9A%E8%AE%AE.wav").fetchDownload('/api/records/r/audio/s?download=1')).filename,'会议.wav');
  assert.equal((await h("attachment; filename=\"meeting.wav\"; filename*=UTF-8''%XX.wav").fetchDownload('/api/records/r/audio/s?download=1')).filename,'meeting.wav');
});

const followSource=transpileTypeScript(await readFile(new URL('../apps/web/src/components/useContentFollow.ts',import.meta.url),'utf8')).replace(/^import .*$/gm,'').replace(/export /g,'');
function followHarness(){
  const slots=[],pending=[],frames=new Map(),listeners=new Map(),windowListeners=new Map();
  let cursor=0,nextFrame=0,resize,api,props={update:'initial',paused:false,enabled:true};
  const container={scrollTop:1000,scrollHeight:1500,clientHeight:500,getBoundingClientRect:()=>({top:0,bottom:500}),
    scrollTo({top}){this.scrollTop=top;},addEventListener:(name,fn)=>listeners.set(name,fn),removeEventListener:name=>listeners.delete(name)};
  const root={closest:()=>container},end={getBoundingClientRect:()=>({bottom:container.scrollHeight-container.scrollTop})};
  const memo=(callback,deps)=>{const index=cursor++,old=slots[index];if(!old||deps.some((value,i)=>!Object.is(value,old.deps[i])))slots[index]={deps,callback};return slots[index].callback;};
  const effect=(callback,deps)=>{const index=cursor++,old=slots[index];if(!old||deps.some((value,i)=>!Object.is(value,old.deps[i])))pending.push(()=>{old?.cleanup?.();slots[index]={deps,cleanup:callback()};});};
  const sandbox={createSettingsCache,exports:{},useRef:value=>slots[cursor++]||=( {current:value} ),useCallback:memo,useEffect:effect,useLayoutEffect:effect,
    useState:value=>{const index=cursor++;slots[index]||={value};return[slots[index].value,value=>{slots[index].value=value;}];},
    requestAnimationFrame:fn=>{const id=++nextFrame;frames.set(id,fn);return id;},cancelAnimationFrame:id=>frames.delete(id),
    ResizeObserver:class{constructor(fn){resize=fn;}observe(){}disconnect(){resize=undefined;}},
    window:{addEventListener:(name,fn)=>windowListeners.set(name,fn),removeEventListener:name=>windowListeners.delete(name)}};
  vm.runInNewContext(followSource+'\nexports.useContentFollow=useContentFollow;',sandbox);
  function render(next={}){props={...props,...next};cursor=0;api=sandbox.exports.useContentFollow(props.update,props.paused,undefined,props.enabled);api.root.current=root;api.end.current=end;pending.splice(0).forEach(fn=>fn());return api;}
  function settle(){for(let pass=0;frames.size&&pass<10;pass++){const batch=[...frames.values()];frames.clear();batch.forEach(fn=>fn());}}
  render();settle();
  return{container,render,settle,dispatch:(name,event={})=>listeners.get(name)?.(event),pauseReading:()=>windowListeners.get('meeting:pause-follow')?.(),resize:()=>resize?.(),get api(){return api;},
    close(){slots.forEach(slot=>slot?.cleanup?.());assert.equal(listeners.size+windowListeners.size+frames.size,0);}};
}

test('upward wheel and near-tail scroll in the same batch keep following paused through streamed growth',()=>{
  const h=followHarness();
  try{
    h.container.scrollTop-=24;
    h.dispatch('wheel',{deltaY:-24});h.dispatch('scroll');
    assert.equal(h.render().following,false);
    for(let update=1;update<=8;update++){h.container.scrollHeight+=60;h.render({update:String(update)});h.resize();h.settle();assert.equal(h.container.scrollTop,976);assert.equal(h.api.following,false);}
    h.api.resume();h.render();h.settle();assert.equal(h.api.following,true);assert.equal(h.container.scrollTop,h.container.scrollHeight-h.container.clientHeight);
  }finally{h.close();}
});

test('touch, keyboard and source navigation preserve reading intent until explicit resume',()=>{
  for(const action of ['touchmove','keydown','meeting:pause-follow']){
    const h=followHarness();
    try{
      if(action==='meeting:pause-follow')h.pauseReading();else h.dispatch(action,{key:'PageUp'});
      h.dispatch('scroll');assert.equal(h.render().following,false);
      h.render({enabled:false});h.container.scrollHeight+=120;h.render({update:'next-job',enabled:true});h.resize();h.settle();assert.equal(h.api.following,false);assert.equal(h.container.scrollTop,1000);
      h.api.enable();h.render();h.settle();assert.equal(h.api.following,true);assert.equal(h.container.scrollTop,1120);
    }finally{h.close();}
  }
});

test('common requests normalize WebKit pattern and malformed JSON failures while preserving abort and HTTP domain errors', async () => {
  const network = harness(async () => { throw new SyntaxError('The string did not match the expected pattern'); });
  await assert.rejects(network.api('/records'), error => error.code === 'service_unavailable' && !error.message.includes('pattern'));
  await assert.rejects(network.fetchDownload('/api/records/example/export?format=json'), error => error.code === 'service_unavailable');
  const malformed = harness(async () => ({ok:true,status:200,json:async()=>{throw new SyntaxError('The string did not match the expected pattern');}}));
  await assert.rejects(malformed.api('/records/example','PATCH',{notes:'saved?'}), error => error.code === 'invalid_response' && error.message.includes('尚未确认'));
  await assert.rejects(harness(async()=>({ok:true,status:200,json:async()=>null})).api('/records'),error=>error.code==='invalid_response');
  const aborted = Object.assign(new Error('aborted'), {name:'AbortError'});
  await assert.rejects(harness(async()=>{throw aborted;}).api('/records'), error => error === aborted);
  const rejected = harness(async()=>({ok:false,status:409,json:async()=>({error:'segment_revision_conflict'})}));
  await assert.rejects(rejected.api('/records/example','PATCH',{}), error => error.status === 409 && error.code === 'segment_revision_conflict');
});

test('background minutes requests never disable or release unrelated blocking actions',async()=>{
 const app=await readFile(new URL('../apps/web/src/App.tsx',import.meta.url),'utf8');
 const mutation=app.slice(app.indexOf('  const mutate = useCallback('),app.indexOf('  const saveTranscript ='));
 const busy=[];let resolve;
 const sandbox={useCallback:fn=>fn,exports:{},setBusy:value=>busy.push(value),setError(){},api:async()=>new Promise(r=>{resolve=r;}),refresh:async()=>{},loadList:async()=>{},showToast(){},activeId:{current:'record'},messageOf:e=>e.message,Promise};
 vm.runInNewContext(transpileTypeScript(mutation)+'\nexports.mutate=mutate;',sandbox);
 const background=sandbox.exports.mutate('/records/record/minutes','POST',{},false);assert.deepEqual(busy,[]);resolve();await background;assert.deepEqual(busy,[]);
 const blocking=sandbox.exports.mutate('/records/record','PATCH',{});assert.deepEqual(busy,[true]);resolve();await blocking;assert.deepEqual(busy,[true,false]);
 const generation=app.slice(app.indexOf('const generateMinutes=useCallback('),app.indexOf('const editMinutes=useCallback('));
 assert.match(app,/generate=\{generateMinutes\}/);
 assert.match(generation,/mutate\([\s\S]*?},\s*false\)/,'the actual regenerate caller must use nonblocking mutation');
});

test('regeneration guards double clicks locally and always releases its own loading state',async()=>{
 const source=await readFile(new URL('../apps/web/src/components/Minutes.tsx',import.meta.url),'utf8');
 const start=source.indexOf('  async function regenerate()'),end=source.indexOf('\n  }',start)+4;
 assert.equal((source.match(/generate\(template,mode\)/g)||[]).length,1,'all retry entry points must share the guarded regenerate action');
 assert.match(source,/label:'重新整理',run:\(\)=>void regenerate\(\),disabled:busy \|\| generating/);
 const states=[];let calls=0,resolve;
 const sandbox={createSettingsCache,exports:{},submitting:{current:false},setGenerating:value=>states.push(value),template:'meeting',mode:'model',generate:async()=>{calls++;await new Promise(r=>{resolve=r;});}};
 vm.runInNewContext(source.slice(start,end)+'\nexports.regenerate=regenerate;',sandbox);
 const request=sandbox.exports.regenerate();await sandbox.exports.regenerate();assert.equal(calls,1);assert.deepEqual(states,[true]);resolve();await request;assert.deepEqual(states,[true,false]);
 sandbox.generate=async()=>{throw Error('fixture failure');};await assert.rejects(sandbox.exports.regenerate(),/fixture failure/);assert.equal(sandbox.submitting.current,false);assert.deepEqual(states,[true,false,true,false]);
});

test('meeting context uses the displayed formal or live minutes and the same citation snapshot',async()=>{
 const {transform}=await import('esbuild');
 const source=await readFile(new URL('../apps/web/src/components/WorkbenchContext.tsx',import.meta.url),'utf8');
 const code=(await transform(source.replace(/^import .*$/gm,'').replace('export function','function')+'\nexports.render=WorkbenchContext;',{loader:'tsx'})).code;
 const box={exports:{},React:{createElement:(type,props,...children)=>({type,props,children})},useState:value=>[value,()=>{}],useEffect(){},useMemo:build=>build(),useRef:value=>({current:value}),Button(){},CitationSources(){},GlassNavigation(){},ArrowUpRight(){},LinkSimple(){},ShieldCheck(){},X(){}};
 vm.runInNewContext(code,box);
 const nodes=node=>node&&typeof node==='object'?[node,...(node.children||[]).flat(Infinity).flatMap(nodes)]:[];
 const formal={title:'正式',edited:false,sections:[],highlights:[{text:'正式共识',evidence:[{segmentId:'formal',revision:2}]}],actions:[],evidenceSnapshot:[{id:'formal',revision:2,text:'正式原文'}],transcriptRevision:2};
 const live={...formal,title:'草稿',highlights:[{text:'会中草稿',evidence:[{segmentId:'live',revision:1}]}],evidenceSnapshot:[{id:'live',revision:1,text:'会中原文'}],transcriptRevision:1};
 for(const [capture,edited,expected] of [['completed',false,formal],['recording',false,live],['recording',true,formal]]){
  let selected;const record={id:'fixture',title:'会议',capture,minutes:{...formal,edited},liveMinutes:live,transcriptRevision:2,minutesRevision:2};
  const tree=box.exports.render({record,records:[],overview:null,name:'项目',mode:'meeting',open:false,close(){},cite:(...args)=>{selected=args;},selectRecord(){}});
  const citation=nodes(tree).find(node=>node.props?.evidence&&node.props?.cite);assert.ok(citation);
  citation.props.cite(citation.props.evidence[0]);
  assert.deepEqual(selected,[expected.highlights[0].evidence[0],expected.evidenceSnapshot,expected.transcriptRevision]);
 }
});

test('closing a modal cancels its delayed callback when the modal is replaced',async()=>{
 const {transform}=await import('esbuild');const source=await readFile(new URL('../apps/web/src/components/ui.tsx',import.meta.url),'utf8');
 const code=(await transform(source.replace(/^import .*$/gm,''),{loader:'tsx',format:'cjs'})).code;
 const effects=[],timers=new Map();let next=0,closed=0;
 const box={module:{exports:{}},React:{createElement:(type,props,...children)=>({type,props,children})},useRef:initial=>({current:initial}),useId:()=> 'modal',useLayoutEffect:effect=>effects.push(effect),useState:value=>[value,()=>{}],useCallback:value=>value,HTMLElement:class{},document:{activeElement:null,querySelector:()=>null},matchMedia:()=>({matches:false}),setTimeout:run=>{timers.set(++next,run);return next;},clearTimeout:id=>timers.delete(id)};
 vm.runInNewContext(code,box);const tree=box.module.exports.Modal({title:'会议',onClose:()=>{closed++;}});tree.props.ref.current={classList:{add(){}},showModal(){},close(){}};const cleanup=effects[0]();
 tree.children[0].children.find(child=>child?.props?.className==='modal-close').props.onClick();assert.equal(timers.size,1);cleanup();assert.equal(timers.size,0);assert.equal(closed,0);
});

test('mobile meeting can retry failed or missing copies and ignores an obsolete read', async () => {
  const { transform } = await import('esbuild');
  const source = await readFile(new URL('../apps/web/src/components/MobileWorkspace.tsx', import.meta.url), 'utf8');
  const component = source.slice(source.indexOf('function MobileMeeting('), source.indexOf('\nfunction MobileSwitch('));
  const hooks = [], effects = [];
  let cursor = 0;
  const slot = initial => (hooks[cursor++] ||= { value: initial });
  const box = {
    exports: {}, React: { createElement: (type, props, ...children) => ({ type, props, children }) },
    Button: 'button', ArrowLeft: 'svg', date: new Intl.DateTimeFormat('zh-CN'),
    detailTabs: [['minutes', '纪要'], ['notes', '手记']], recordedAt: entry => entry.at, recordTitle: entry => entry.title,
    useRef: value => slot({ current: value }).value,
    useState(initial) {
      const state = slot(initial);
      return [state.value, value => { state.value = typeof value === 'function' ? value(state.value) : value; }];
    },
    useMemo: run => run(), useCallback: callback => callback,
    useEffect(run, dependencies) {
      const effect = slot();
      if (effect.value?.every((value, index) => value === dependencies[index])) return;
      effect.value = dependencies;
      effects.push(() => { effect.cleanup?.(); effect.cleanup = run(); });
    },
  };
  vm.runInNewContext((await transform(`${component}\nexports.render=MobileMeeting;`, { loader: 'tsx' })).code, box);
  const calls = [];
  const oldRead = Promise.withResolvers();
  const responses = [() => Promise.reject(new Error('read failed')), () => oldRead.promise, () => Promise.resolve(null), () => Promise.resolve({ notes: '最新手记' })];
  const read = id => { calls.push(id); return responses.shift()(); };
  const nodes = node => node && typeof node === 'object' ? [node, ...node.children.flat(Infinity).flatMap(nodes)] : [];
  function render(id) {
    cursor = 0;
    const entry = { title: '跨端交接会议', at: 0, cloud: { id } };
    const elements = nodes(box.exports.render({ entry, back() {}, read }));
    effects.splice(0).forEach(effect => effect());
    return elements;
  }
  const isLoading = node => node.props?.role === 'status' && node.children.includes('正在打开会议…');
  const isFailure = node => node.props?.role === 'alert' && node.children.includes('无法读取此会议');
  const button = (elements, label) => elements.find(node => node.type === 'button' && node.children.includes(label));

  assert.ok(render('old').some(isLoading));
  await Promise.resolve();
  const rejected = render('old');
  assert.ok(rejected.some(isFailure));
  assert.ok(!rejected.some(isLoading));
  button(rejected, '重试').props.onClick();
  assert.ok(render('old').some(isLoading));

  render('new');
  await Promise.resolve();
  const missing = render('new');
  assert.ok(missing.some(isFailure));
  assert.ok(!missing.some(isLoading));
  button(missing, '重试').props.onClick();
  render('new');
  await Promise.resolve();
  oldRead.resolve({ notes: '已切换会议的旧手记' });
  await oldRead.promise;
  const succeeded = render('new');
  assert.ok(!succeeded.some(isFailure));
  assert.ok(!succeeded.some(isLoading));
  button(succeeded, '手记').props.onClick();
  assert.equal(render('new').find(node => node.type === 'textarea').props.value, '最新手记');
  assert.deepEqual(calls, ['old', 'old', 'new', 'new']);
});

test('mobile direct transfer preference reports storage failure and clears it after a successful retry', async () => {
  const source = await readFile(new URL('../apps/web/src/components/MobileSyncWorkspace.tsx', import.meta.url), 'utf8');
  const start = source.indexOf('change: enabled => {') + 'change: '.length;
  const end = source.indexOf('\n        send:', start);
  let canStore = false, enabled = false, error = '';
  const writes = new Map();
  const change = vm.runInNewContext(`(${source.slice(start, end).trimEnd().slice(0, -1)})`, {
    vault: { id: 'fixture' },
    localStorage: { setItem(key, value) { if (!canStore) throw new DOMException('storage full', 'QuotaExceededError'); writes.set(key, value); } },
    setPreferDirect: value => { enabled = value; },
    setError: value => { error = typeof value === 'function' ? value(error) : value; },
  });
  change(true);
  assert.equal(enabled, false);
  assert.equal(writes.size, 0);
  assert.equal(error, '无法在本机保存直传设置');
  canStore = true;
  change(true);
  assert.equal(enabled, true);
  assert.equal(writes.get('lingji:phone-direct:fixture'), '1');
  assert.equal(error, '');
});

test('mobile direct transfer queues encrypted fallback only when the peer cannot be reached', async () => {
  const source = await readFile(new URL('../apps/web/src/components/MobileDirectAudio.tsx', import.meta.url), 'utf8');
  const send = source.slice(source.indexOf('  async function send('), source.indexOf('  function close()'));
  const direct = await readFile(new URL('../apps/web/src/sync/mobile-direct.ts', import.meta.url), 'utf8');
  const classifier = direct.slice(direct.indexOf('export function isDirectUnavailable'), direct.indexOf('function pending<')).replace('export ', '');
  class ApiError extends Error { constructor(code, status) { super(code); this.code = code; this.status = status; } }
  class DirectUnavailableError extends Error {}
  for (const [failure, expected, allowed = true] of [
    [new ApiError('sync_pair_unavailable'), true],
    [new DirectUnavailableError('unsupported cloud'), false, false],
    [new ApiError('network_unavailable', 0), true],
    [new ApiError('sync_pair_replay', 409), false],
    [new DirectUnavailableError('no ICE candidate'), true],
    [new DOMException('peer unreachable', 'TimeoutError'), true],
    [new Error('invalid receipt'), false],
    [new DOMException('cancelled', 'AbortError'), false],
  ]) {
    const notices = [], released = [], events = [];
    const box = {
      exports: {}, ApiError, DirectUnavailableError, DOMException, AbortController, Event,
      job: { current: null }, secret: { current: new Uint8Array(32) }, vault: {}, entry: { id: 'fixture' }, code: '12345678',
      setBusy() {}, setAvailable() {}, setNotice: value => notices.push(value), messageOf: error => error.message,
      async sendDirectAudio(_vault, _root, _id, _code, signal) {
        if (failure.name === 'AbortError') box.job.current.abort(failure);
        signal.throwIfAborted();
        throw failure;
      },
      supported: { current: allowed }, v2: true,
      async releaseHeldAudio(_vault, id, action) { released.push([id, action.fallback, action.v2]); },
      dispatchEvent: event => events.push(event.type),
    };
    vm.runInNewContext(transpileTypeScript(classifier + send) + '\nexports.send = send;', box);
    await box.exports.send(true);
    assert.deepEqual(released, expected ? [['fixture', true, true]] : []);
    assert.deepEqual(events, expected ? ['lingji:live-audio-ready'] : []);
    assert.equal(notices.at(-1).includes('已排入加密同步队列'), expected);
  }
});
