import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {transformSync} from 'esbuild';

async function component(path,modules,globals={}){
  const source=await readFile(new URL('../apps/web/src/'+path,import.meta.url),'utf8');
  const compiled=transformSync(source,{loader:'tsx',format:'cjs',jsx:'automatic'}).code;
  const exports={},sandbox={exports,module:{exports},require:name=>modules[name]||{},...globals};
  vm.runInNewContext(compiled,sandbox);return sandbox.module.exports;
}
const jsx={jsx:(type,props)=>({type,props}),jsxs:(type,props)=>({type,props})};

test('native recording reports stay independent from the visible clock and return idle after clearing a paused record',async()=>{
  const reports=[];
  const module=await component('components/RecordingProgress.tsx',{'react':{useSyncExternalStore:(_subscribe,read)=>read()},'react/jsx-runtime':jsx,'../audio/signal':{capturedDurationMs:saved=>saved},'../model':{timecode:ms=>String(ms)},'../useRecordingDuration':{useRecordingDuration:(_id,saved)=>saved},'../useRecordingWidget':{useRecordingWidget:report=>reports.push(report)}});
  const signals=module.createCaptureSignals(),record={id:'meeting',capture:'paused',durationMs:2000,sources:[]},props={record,recording:false,busy:false,signals,manifests:[],onError(){}};
  module.RecordingRuntime(props);assert.equal(reports.at(-1).paused,true);
  module.RecordingProgress(props);assert.equal(reports.length,1,'reading clock must not own native reports');
  module.RecordingRuntime({...props,record:null});assert.equal(reports.at(-1).paused,false);assert.equal(reports.at(-1).canResume,false);assert.equal(reports.at(-1).recording,false);
});

test('virtual segments track preceding layout while visible and disconnect when hidden', async () => {
  const effects = [], effectDeps = [], values = [], observers = [], options = [], jumps = [];
  let refs = 0, top = 100;
  const previous = {};
  const container = { scrollTop: 0, clientTop: 0, getBoundingClientRect: () => ({ top: 0 }), parentElement: null };
  const root = { closest: () => container, getBoundingClientRect: () => ({ top }), parentElement: container, previousElementSibling: previous };
  const module = await component('components/VirtualSegments.tsx', {
    react: {
      useRef: initial => ({ current: refs++ === 0 ? root : initial }),
      useState: initial => [initial, update => values.push(update(values.at(-1) ?? initial))],
      useLayoutEffect: (effect, deps) => { effects.push(effect); effectDeps.push(deps); },
      useCallback: callback => callback
    },
    'react/jsx-runtime': jsx,
    '@tanstack/react-virtual': { useVirtualizer: settings => {
      options.push(settings);
      return { scrollToIndex: index => jumps.push(index), getTotalSize: () => 160, getVirtualItems: () => [] };
    } },
    '../virtual-segments': { segmentRange: () => [] }
  }, {
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.targets = []; observers.push(this); }
      observe(target) { this.targets.push(target); }
      disconnect() { this.disconnected = true; }
    },
    requestAnimationFrame: callback => { callback(); return 1; },
    cancelAnimationFrame() {}
  });
  const props = { segments: [{ id: 'segment' }], children: () => null };
  module.VirtualSegments(props);
  assert.equal(effectDeps[0][0], true, 'margin ResizeObserver effect must depend on active');
  const cleanup = effects[0]();
  assert.equal(values.at(-1), 100);
  assert.ok(observers[0].targets.includes(previous));
  top = 200;
  observers[0].callback();
  assert.equal(values.at(-1), 200);
  cleanup();
  assert.equal(observers[0].disconnected, true);

  refs = 0;
  effects.length = 0;
  effectDeps.length = 0;
  module.VirtualSegments({ ...props, active: false, highlighted: 'segment' });
  assert.equal(effectDeps[0][0], false, 'margin ResizeObserver effect must re-run when active toggles');
  effects[0]();
  assert.equal(options.at(-1).enabled, false);
  assert.equal(observers.length, 1);
  effects[1]();
  assert.deepEqual(jumps, []);
  assert.ok(effectDeps[1].includes(false));
  refs = 0;
  effects.length = 0;
  module.VirtualSegments({ ...props, active: true, highlighted: 'segment' });
  effects[1]();
  assert.deepEqual(jumps, [0]);
});

test('finish requires an explicit choice and Enter in the title never seals the meeting',async()=>{
  let sealed=0;
  const {MeetingFinish}=await component('components/MeetingFinish.tsx',{
    react:{useState:initial=>[initial,()=>{}]},'react/jsx-runtime':jsx,'./ui':{Button:'button',Modal:'modal'}
  });
  const form=MeetingFinish({title:'title',busy:false,finish(){sealed++;}}).props.children;
  form.props.onSubmit({preventDefault(){}});
  assert.equal(sealed,0);
  const end=form.props.children.at(-1).props.children.at(-1);
  assert.equal(end.props.type,'button');end.props.onClick();assert.equal(sealed,1);
});

test('widget publishes idle state once without retaining a periodic timer',async()=>{
  const reports=[],timers=[];
  const {useRecordingWidget}=await component('useRecordingWidget.ts',{
    react:{useRef:current=>({current}),useEffect:effect=>effect()},
    '@tauri-apps/api/core':{isTauri:()=>true,invoke:async(_,args)=>reports.push(args.report)}
  },{setInterval:(f,delay)=>timers.push(delay)});
  const report={recording:false,paused:false,durationMs:0};
  useRecordingWidget(report,assert.fail,'idle');
  useRecordingWidget({...report,paused:true},assert.fail,'paused');
  assert.equal(reports.length,2);assert.deepEqual(timers,[]);
  useRecordingWidget({...report,recording:true},assert.fail,'live');
  assert.equal(reports.length,3);assert.deepEqual(timers,[1000]);
});

test('incremental screenshot loads support new and legacy servers without replaying the prefix',async()=>{
  const source=await readFile(new URL('../apps/web/src/meeting-screenshot-client.ts',import.meta.url),'utf8');
  const compiled=transformSync(source.replace("await import('./api')","{api:fetchFrames}"),{loader:'ts',format:'cjs'}).code;
  const module={exports:{}},requests=[];let frames=[{revision:2}];
  vm.runInNewContext(compiled,{module,exports:module.exports,fetchFrames:async path=>{requests.push(path);return {frames};}});
  const previous=[{revision:1}];
  const load=()=>module.exports.loadMinutesScreenshots('a',2,undefined,previous);
  assert.deepEqual(Array.from(await load(),row=>row.revision),[1,2]);
  assert.match(requests[0],/through=2&after=1/);
  frames=[{revision:1},{revision:2}];
  assert.deepEqual(Array.from(await load(),row=>row.revision),[1,2]);
});

test('browser screenshots compare only thumbnails, retry throttled frames and release the player on stop',async()=>{
  let capture,now=0,issue='',drawCount=0,uploads=0,signal,stopped=false;
  const track={readyState:'live',muted:false,getSettings:()=>({displaySurface:'window'}),addEventListener(){},stop(){stopped=true;}};
  const stream={getVideoTracks:()=>[track],getTracks:()=>[track]};
  const video={videoWidth:1920,videoHeight:1080,readyState:4,play:async()=>{},pause(){this.paused=true;}};
  let pixels=3,bytes=10,encodes=0;
  const document={createElement:name=>name==='video'?video:{
    getContext:(_kind,opts)=>({getImageData:()=>({data:Uint8ClampedArray.of(pixels,pixels,pixels,255)}),drawImage(){if(!opts)drawCount++;}}),
    toBlob:done=>{encodes++;done({size:bytes});}
  }};
  const {useMeetingScreenshots}=await component('audio/meeting-screenshots.ts',{
    react:{useEffect:f=>f(),useState:value=>[value,next=>{if(typeof next==='string')issue=next;}],useCallback:f=>f,useRef:current=>({current})},
    '../api':{messageOf:String,api:async(_path,_method,_body,next)=>{
      uploads++;signal=next;
      if(uploads<3)return {accepted:uploads===2,full:false};
      return new Promise((resolve,reject)=>next.addEventListener('abort',()=>reject(new Error('aborted'))));
    }}
  },{navigator:{mediaDevices:{getDisplayMedia:async()=>stream}},document,performance:{now:()=>now},FileReader:class{readAsDataURL(){this.result='data:image/jpeg;base64,Zm9v';this.onload();}},
    AbortController,DOMException,window:{setTimeout,clearTimeout,setInterval:f=>{capture=f;},clearInterval(){}}});
  const screen=useMeetingScreenshots('m','s',true);
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  bytes=300000;await screen.start();await tick();assert.equal(encodes,2);
  now+=4500;capture();await tick();assert.equal(encodes,2,'unchanged oversized thumbnail skips repeat encoding');
  assert.equal(uploads,0);assert.match(issue,/过大/);
  bytes=10;pixels=50;now+=4500;capture();await tick();assert.equal(uploads,1);
  now+=4500;capture();await tick();assert.equal(uploads,2,'throttled frame must retry');
  now+=16000;capture();await tick();assert.equal(drawCount,3,'unchanged thumbnail skips the full-resolution canvas');
  pixels=90;capture();await tick();assert.equal(uploads,3);
  await screen.stop();assert.ok(signal.aborted);assert.ok(video.paused);assert.equal(video.srcObject,null);assert.ok(stopped);assert.equal(issue,'');
});

test('screenshot hook retries a broken prefix once and never reuses another meeting or an aborted result', async () => {
  const last = {current:null}, calls = [], pending = [], results = [];
  let cleanup;
  const {useMinutesScreenshots} = await component('components/MinutesScreenshots.tsx', {
    react:{useRef:()=>last, useEffect:run=>{cleanup=run();}, useState:()=>[undefined, value=>results.push(value)]},
    '../meeting-screenshot-client':{loadMinutesScreenshots:(id, through, signal, previous=[])=>{
      calls.push([id,through,previous.length]);
      return new Promise(resolve=>pending.push(revisions=>resolve(revisions.map(revision=>({revision})))));
    }}
  }, {AbortController});
  const respond = async revisions => {pending.shift()(revisions);await new Promise(resolve=>setImmediate(resolve));};
  useMinutesScreenshots('one',1);
  await respond([1]);
  cleanup();
  useMinutesScreenshots('one',3);
  await respond([1,3,3]);
  await respond([1,2,3]);
  assert.deepEqual(calls,[['one',1,0],['one',3,1],['one',3,0]]);
  assert.equal(results.at(-1).unavailable,false);
  cleanup();
  useMinutesScreenshots('one',4);
  cleanup();
  useMinutesScreenshots('two',2);
  await respond([1,2,3,4]);
  assert.equal(results.length,2);
  await respond([1,1]);
  assert.deepEqual(calls.slice(-2),[['one',4,3],['two',2,0]]);
  assert.equal(results.at(-1).unavailable,true);
  assert.equal(results.at(-1).frames.length,0);
  assert.equal(last.current,null);
  cleanup();
});

test('meeting context reuses source indexes during unrelated record updates and stops at three preview items', async () => {
  const slots = [];
  let slot = 0, scans = 0;
  const react = {
    useState:value=>[value==='重点'?'来源':value,()=>{}],useEffect(){},useRef:current=>({current}),
    useMemo:(build,deps)=>{
      const i=slot++, prior=slots[i];
      if (!prior || deps.some((d,j)=>d!==prior.deps[j])) slots[i]={value:build(),deps};
      return slots[i].value;
    }
  };
  const {WorkbenchContext} = await component('components/WorkbenchContext.tsx',{
    react,'react/jsx-runtime':jsx,'../model':{timecode:()=>''}
  });
  const item={text:'示例',evidence:[{segmentId:'a',revision:1}]};
  const minutes={actions:[],sections:[{items:[item,item,item]},{get items(){throw Error('preview scanned extra sections');}}],
    evidenceSnapshot:[{get id(){scans++;return 'a';},revision:1,text:'原文'}]};
  function render(minutes, open=true) {
    slot=0;
    WorkbenchContext({record:{id:'one',minutes,capture:'completed'},mode:'meeting',open,records:[]});
  }
  render(minutes,false);
  assert.equal(scans,0);
  for (let i=0;i<100;i++) render(minutes);
  assert.equal(scans,1);
  render({...minutes});
  assert.equal(scans,2);
});

test('correction candidates skip repeated transcript scans and discard outdated revisions', async () => {
  const slots = [];
  let slot = 0, scanned = 0;
  const review = {candidates:[{segmentId:'0',revision:1,start:0,original:'词',replacement:'字'}],totalSegments:1,reviewedSegments:1};
  const react = {
    useState:value=>[value===null ? review : value,()=>{}],useEffect(){},useRef:current=>({current}),
    useMemo:(build,deps)=>{
      const i=slot++, prior=slots[i];
      if (!prior || deps.some((d,j)=>d!==prior.deps[j])) slots[i]={value:build(),deps};
      return slots[i].value;
    }
  };
  const {CorrectionSuggestions} = await component('components/CorrectionSuggestions.tsx',{
    react,'react/jsx-runtime':jsx,'../model':{timecode:()=>''}
  });
  const segments=Array.from({length:10000},(_,i)=>({get id(){scanned++;return String(i);},text:'词',revision:1}));
  function render(segments) {
    slot=0;
    const tree=CorrectionSuggestions({record:{id:'meeting',segments}});
    return tree.props.children.flat().filter(item=>item?.type==='article').length;
  }
  slot=0;
  assert.equal(CorrectionSuggestions({record:{id:'meeting',segments},active:false}),null);
  assert.equal(scanned,0);
  for (let i=0;i<50;i++) assert.equal(render(segments),1);
  assert.equal(scanned,10000);
  assert.equal(render([{id:'0',text:'字',revision:2}]),0);
});

test('hidden macOS recordings use native ticks and thumbnails, pin one window, and discard late reads',async()=>{
  const requests=[],uploads=[],frames=[];
  let issue='',time=0,wake,active=false,level=20,cleanup,closed;
  const bridge=await component('audio/meeting-window.ts',{'@tauri-apps/api/core':{invoke:async(command,args)=>{
    assert.equal(command,'meeting_window');
    if(args.action==='wait')return new Promise(resolve=>{assert.equal(wake,undefined);wake=()=>{wake=undefined;resolve(true);};});
    requests.push(args);
    const result=await frames.shift();
    return result?.jpeg ? {...result,thumbnail:Buffer.alloc(32*18*4,level).toString('base64')} : result;
  }}},{atob});
  const {useMeetingScreenshots}=await component('audio/meeting-screenshots.ts',{
    './meeting-window':bridge,
    react:{useEffect:f=>{cleanup=f();},useState:value=>[value,next=>{if(typeof next==='string')issue=next;else if(value===false&&next===true)active=true;else if(value===undefined)closed=next;}],useCallback:f=>f,useRef:current=>({current})},
    '../api':{messageOf:String,api:async(path,method,body)=>{uploads.push({path,method,body});return {accepted:true,full:uploads.length===3};}}
  },{performance:{now:()=>time},navigator:{},window:{setTimeout,clearTimeout,clearInterval(){}},AbortController});
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  const sample=async()=>{assert.ok(wake);wake();await tick();};
  const render=(enabled,scope)=>useMeetingScreenshots('record','session',enabled,true,scope);
  render(false,'chrome');cleanup();
  const manual=render(true,undefined);assert.equal(requests.length,0);assert.ok(manual.supported);cleanup();
  frames.push({issue:'ambiguous'});
  const current=render(true,'chrome');await tick();
  assert.equal(uploads.length,0);assert.match(issue,/多个/);assert.equal(requests[0].action,'auto');assert.ok(active);
  frames.push({key:'one',jpeg:'first'});await sample();
  assert.equal(requests.at(-1).scope,'chrome');
  assert.equal(uploads[0].path,'/records/record/screenshots');
  assert.deepEqual({...uploads[0].body},{sessionId:'session',surface:'window',jpeg:'first',consent:true});
  time+=4500;await sample();assert.equal(requests.length,2);
  time+=16000;frames.push({key:'one',jpeg:'unchanged'});await sample();assert.equal(uploads.length,1);
  frames.push({issue:'closed'});await sample();assert.equal(closed.session,'session');assert.ok(closed.at>0);
  frames.push({issue:'changed'});await sample();assert.equal(closed,undefined,'a tab change does not mean the window closed');
  level=80;frames.push({key:'other',jpeg:'other'});await sample();
  assert.equal(requests.at(-1).key,'one');assert.equal(uploads.length,1);assert.match(issue,/切换/);
  frames.push({key:'one',jpeg:'slide'});await sample();assert.equal(uploads.length,2);
  time+=16000;level=140;let release;frames.push(new Promise(done=>{release=done;}));
  await sample();await current.stop();assert.equal(wake,undefined);
  release({key:'one',jpeg:'late'});await tick();assert.equal(uploads.length,2);
  frames.push({key:'chosen',jpeg:'last'});current.selectWindow('chosen');await tick();
  assert.equal(requests.at(-1).action,'manual');assert.equal(requests.at(-1).key,'chosen');
  assert.equal(uploads.length,3);assert.match(issue,/24/);assert.equal(wake,undefined);cleanup();
  frames.push({issue:'permission'});render(true,'feishu');await tick();
  assert.match(issue,/隐私与安全性/);assert.equal(wake,undefined);assert.equal(uploads.length,3);
  assert.equal(requests.some(item=>item.action==='permission'),false,'never request OS permission automatically');
  cleanup();
  frames.push({issue:'missing'});render(true,'edge');await tick();cleanup();
  const total=requests.length;
  await sample();assert.equal(requests.length,total,'a late native wake must not start another capture');
});

test('a full linked recording watches only window existence and stops on permission loss',async()=>{
  const actions=[],signals=[];
  let wake,cleanup,uploads=0;
  const bridge=await component('audio/meeting-window.ts',{'@tauri-apps/api/core':{invoke:async(_command,args)=>{
    if(args.action==='wait')return new Promise(resolve=>{wake=()=>{wake=undefined;resolve(true);};});
    actions.push(args.action);
    assert.equal(args.recordId,'rec');assert.equal(args.sessionId,'sess');assert.equal(args.scope,'edge');
    if(args.action==='auto')return {key:'pinned',jpeg:'last',thumbnail:Buffer.alloc(2304,28).toString('base64')};
    assert.equal(args.key,'pinned');
    return {issue:actions.length===2?'closed':'permission'};
  }}},{atob});
  const screen=await component('audio/meeting-screenshots.ts',{
    './meeting-window':bridge,
    react:{useEffect:f=>{cleanup=f();},useState:value=>[value,next=>{if(value===undefined)signals.push(next);}],useCallback:f=>f,useRef:current=>({current})},
    '../api':{messageOf:String,api:async()=>{uploads++;return {accepted:true,full:true};}}
  },{performance,navigator:{},window:{setTimeout,clearTimeout,clearInterval(){}},AbortController});
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  screen.useMeetingScreenshots('rec','sess',true,true,'edge',true);
  await tick();wake();await tick();
  assert.equal(signals.at(-1).session,'sess');
  wake();await tick();
  assert.equal(signals.at(-1),undefined);assert.equal(wake,undefined);assert.equal(uploads,1);
  assert.deepEqual(actions,['auto','presence','presence']);
  cleanup();
});
