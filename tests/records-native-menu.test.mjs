import {nativeThemeSync} from '../apps/web/src/native-theme.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';

async function harness(pending=async()=>7) {
  const code = stripTypeScriptTypes(await readFile(new URL('../apps/web/src/useNativeMenuBar.ts', import.meta.url), 'utf8')).replace(/^import .*$/gm, '').replace(/export /g, '');
  const refs = [], calls = [], actions = [], timers = [],delays=[];
  let handler, removed=false, refCursor=0, effectCursor=0;const effects=[];
  const document=new EventTarget();document.documentElement={dataset:{theme:undefined}};
  const sandbox = {
    document, exports: {},
    useRef: current => { const index=refCursor++;return refs[index] ||= {current}; },
    useEffect:(effect,deps)=>{const index=effectCursor++,prior=effects[index];if(prior&&deps&&deps.length===prior.deps?.length&&deps.every((v,i)=>Object.is(v,prior.deps[i])))return;prior?.cleanup?.();effects[index]={deps,cleanup:effect()};},
    nativeThemeSync,
    isTauri: () => true,
    pendingCount: pending,
    invoke: async (command, input) => calls.push({ command, input: structuredClone(input) }),
    listen: async (_name, listener) => { handler = listener; return () => { removed = true; }; },
    window: { setInterval: (callback,delay) => { timers.push(callback);delays.push(delay); return 1; } }, clearInterval() {}
  };
  vm.runInNewContext(code + '\nexports.useNativeMenuBar=useNativeMenuBar;', sandbox);
  const state = { authenticated: true, recordTitle: '会议', capture: 'recording', recording: true, busy: false, connection: 'connected' };
  const callbacks = Object.fromEntries(['pause', 'resume', 'finish', 'settings', 'microphone'].map(name => [name, () => actions.push(name)]));
  const render=next=>{document.documentElement.dataset.theme=next.theme;refCursor=effectCursor=0;sandbox.exports.useNativeMenuBar(next,callbacks);document.dispatchEvent(new Event('meeting:theme'));};render(state);
  await new Promise(resolve => setImmediate(resolve));
  return { calls, actions, refs, state, callbacks, timers,delays, render, document, event: payload => handler({ payload }), cleanup: () => effects.forEach(e=>e.cleanup?.()), removed: () => removed };
}

test('native menu reports account-wide queue count and uses current callbacks', async () => {
  const h = await harness();
  assert.equal(h.calls[0].command, 'client_status');
  assert.equal(h.calls[0].input.report.pendingCount, null);
  assert.equal(h.calls.at(-1).input.report.pendingCount, 7);
  h.event('status-pause'); assert.deepEqual(h.actions, ['pause']);
  h.refs[0].current = { state: { ...h.state, capture: 'paused', recording: false }, actions: h.callbacks };
  h.event('status-pause'); h.event('status-resume'); h.event('status-finish');
  assert.deepEqual(h.actions, ['pause', 'resume', 'finish']);
  h.cleanup(); assert.equal(h.removed(), true);
});

test('busy, signed-out and completed meetings cannot trigger recording controls', async () => {
  const h = await harness();
  for (const state of [{ ...h.state, busy: true }, { ...h.state, authenticated: false }, { ...h.state, capture: 'completed', recording: false }]) {
    h.refs[0].current = { state, actions: h.callbacks };
    h.event('status-pause'); h.event('status-resume'); h.event('status-finish'); h.event('unknown'); if (!state.authenticated || state.busy) h.event('status-settings');
  }
  assert.deepEqual(h.actions, []); h.cleanup();
});

test('unmount stops reports from an old renderer lifecycle', async () => {
  const h = await harness(); h.cleanup();
  const count = h.calls.length;
  h.timers[0](); await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.length, count); assert.deepEqual(h.actions, []);
});

test('native updater menu listener shares dropdown preferences and rechecks the recording gate', async () => {
  const engineSource = stripTypeScriptTypes(await readFile(new URL('../apps/web/src/client-updates.ts', import.meta.url), 'utf8'));
  const engineModule = await import(`data:text/javascript;base64,${Buffer.from(engineSource).toString('base64')}`);
  const hook = stripTypeScriptTypes(await readFile(new URL('../apps/web/src/useClientUpdates.ts', import.meta.url), 'utf8')).replace(/^import .*$/gm, '').replace(/export /g, '');
  const refs = [], cleanups = [], calls = [], listeners = new Map(), removed = [], saved = [], timers = [];
  const activity = { authenticated: true, recording: false, paused: false, busy: false };
  let status = { phase: 'idle', currentVersion: '1.0.0', downloaded: 0 };
  const document=new EventTarget();document.documentElement={dataset:{theme:undefined}};
  const delays = [], cancelled = [];
  document.getElementById = () => ({ toggleAttribute() {}, removeAttribute() {} });
  const sandbox = {
    document, ...engineModule, exports: {}, isTauri: () => true,
    useRef: current => { const ref={current};refs.push(ref);return ref; },
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useEffect: effect => { cleanups.push(effect()); },
    invoke: async (command, input) => { calls.push({ command, input: structuredClone(input) }); if (command === 'update_check' && status.phase !== 'ready') status = { ...status, phase: 'available' }; if (command === 'update_download') status = { ...status, phase: 'ready' }; return status; },
    listen: async (name, listener) => { listeners.set(name, listener); return () => removed.push(name); },
    updateQueueState: async () => ({ pendingBytes: 0, pendingCount: 0, queueBusy: false }),
    localStorage: { getItem: () => JSON.stringify({ autoCheck: false, autoDownload: true, autoInstall: true }), setItem: (_key, value) => saved.push(JSON.parse(value)) },
    window: { setInterval: (callback,delay) => { timers.push(callback); delays.push(delay); return timers.length; }, setTimeout: () => 1 }, clearInterval(id) {cancelled.push(id);}, clearTimeout() {},
    addEventListener() {}, removeEventListener() {}
  };
  vm.runInNewContext(hook + '\nexports.useClientUpdates=useClientUpdates;', sandbox);
  const updates = sandbox.exports.useClientUpdates(activity);
  await new Promise(resolve => setImmediate(resolve));
  const reports = () => calls.filter(call => call.command === 'update_activity').length;
  assert.equal(reports(), 1, 'startup must not double-read the queue');
  assert.deepEqual(delays, [], 'manual updates and an idle renderer require no periodic timer');
  document.dispatchEvent(new Event('meeting:queue-changed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reports(), 2);
  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(cancelled, []);
  document.dispatchEvent(new Event('meeting:queue-changed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reports(), 2);
  document.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reports(), 3, 'foreground must request a fresh safety reading');
  assert.equal(updates.settings.autoInstall, false);
  assert.equal(updates.settings.autoDownload, false);
  const event = listeners.get('client-menu-action');
  event({ payload: 'status-update-background' }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(saved.at(-1).autoDownload, true); assert.equal(saved.at(-1).autoCheck, true); assert.equal(saved.at(-1).autoInstall, false);
  event({ payload: 'status-update-check' }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(call => call.command === 'update_check').length, 2);
  assert.equal(calls.filter(call => call.command === 'update_download').length, 1);
  refs[0].current = { ...activity, paused: true };
  event({ payload: 'status-update-install' }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.some(call => call.command === 'update_install'), false);
  refs[0].current = activity;
  event({ payload: 'status-update-install' }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(call => call.command === 'update_install').length, 1);
  cleanups.forEach(cleanup => cleanup?.()); const count = calls.length;
  document.dispatchEvent(new Event('meeting:queue-changed')); event({ payload: 'status-update-check' }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, count); assert.deepEqual(removed.sort(), ['client-menu-action', 'client-update-state']);
});

test('widget microphone action uses the current recording guard and shared microphone callback', async () => {
 const h=await harness();h.event('status-microphone');assert.deepEqual(h.actions,['microphone']);
 for(const state of [{...h.state,busy:true},{...h.state,authenticated:false},{...h.state,recording:false,capture:'completed'}]){
  h.refs[0].current={state,actions:h.callbacks};h.event('status-microphone');
 }
 assert.deepEqual(h.actions,['microphone']);h.cleanup();
});

test('native appearance updates immediately and heartbeats do not reset it', async () => {
  const h=await harness();h.render({...h.state,theme:'light'});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.calls.at(-1).command,'client_theme');assert.equal(h.calls.at(-1).input.theme,'light');
  h.timers[0]();await new Promise(resolve=>setImmediate(resolve));assert.equal(h.calls.at(-1).command,'client_status');assert.equal('theme' in h.calls.at(-1).input,false);
  h.render({...h.state,theme:'dark'});await new Promise(resolve=>setImmediate(resolve));assert.equal(h.calls.at(-1).input.theme,'dark');h.cleanup();
});
test('pending audio storage cannot delay a theme change',async()=>{
 const h=await harness(()=>new Promise(()=>{}));h.render({...h.state,theme:'dark'});await new Promise(resolve=>setImmediate(resolve));
 assert.ok(h.calls.some(c=>c.command==='client_theme'&&c.input.theme==='dark'));h.cleanup();
});

test('a stalled queue read cannot block a resumed renderer from publishing paused recording controls', async () => {
  let reads = 0;
  const h = await harness(async () => { reads++; return new Promise(() => {}); });
  h.render({...h.state, capture:'paused', recording:false});
  await new Promise(resolve => setImmediate(resolve));
  h.timers.at(-1)();
  await new Promise(resolve => setImmediate(resolve));
  const report = h.calls.at(-1).input.report;
  assert.equal(report.capture, 'paused');
  assert.equal(report.authenticated, true);
  assert.equal(report.pendingCount, null);
  assert.equal(reads, 1);
  h.event('status-resume');
  assert.deepEqual(h.actions, ['resume']);
  h.cleanup();
});

test('idle menu reports slow down within the native freshness window and publish immediately on state changes',async()=>{
 const h=await harness();
 assert.equal(h.delays.at(-1),1000);
 h.render({...h.state,capture:'idle',recording:false});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(h.delays.at(-1),3000);
 assert.equal(h.calls.at(-1).input.report.capture,'idle');
 h.render({...h.state,capture:'paused',recording:false});
 assert.equal(h.delays.at(-1),1000);
 h.cleanup();
});


test('only an empty idle menu slows down and a queue write interrupts that schedule', async () => {
  let count=0;
  const h=await harness(async () => count);
  h.render({...h.state,capture:'idle',recording:false});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.delays.at(-1),8000);
  count=2;
  h.document.dispatchEvent(new Event('meeting:queue-changed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.at(-1).input.report.pendingCount,2);
  assert.equal(h.delays.at(-1),3000);
  h.render({...h.state,capture:'recording',recording:false});
  assert.equal(h.delays.at(-1),1000);
  h.cleanup();
});

test('only an installable update needs periodic queue reads, and hidden windows suspend them', async () => {
  const engineSource = stripTypeScriptTypes(await readFile(new URL('../apps/web/src/client-updates.ts', import.meta.url), 'utf8'));
  const engine = await import(`data:text/javascript;base64,${Buffer.from(engineSource).toString('base64')}`);
  const hook = stripTypeScriptTypes(await readFile(new URL('../apps/web/src/useClientUpdates.ts', import.meta.url), 'utf8')).replace(/^import .*$/gm, '').replace(/export /g, '');
  for (const [phase, recording] of [['idle', false], ['idle', true], ['ready', false], ['disabled', false]]) {
    const cleanup = [], timers = new Map(), document = new EventTarget();
    let reads = 0;
    document.visibilityState = 'visible'; document.getElementById = () => null;
    const sandbox = {
      ...engine, document, isTauri: () => true,
      useState: value => [value?.phase ? { ...value, phase } : typeof value === 'function' ? value() : value, () => {}],
      useEffect: effect => cleanup.push(effect()), useRef: current => ({ current }), useMemo: fn => fn(), useCallback: fn => fn,
      listen: async () => () => {}, invoke: async () => ({ phase }),
      updateQueueState: async () => { reads++; return { pendingCount: 0, pendingBytes: 0, queueBusy: false }; },
      localStorage: { getItem: () => JSON.stringify({ autoCheck: false }) },
      window: { setInterval: (fn, ms) => { timers.set(ms, fn); return ms; } }, clearInterval: id => timers.delete(id),
    };
    vm.runInNewContext(hook + `\nuseClientUpdates({authenticated:true, paused:false, busy:false, recording:${recording}})`, sandbox);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...timers.keys()], phase === 'ready' ? [1000] : []);
    assert.equal(reads, phase === 'disabled' ? 0 : 1);
    document.visibilityState = 'hidden'; document.dispatchEvent(new Event('visibilitychange'));
    assert.equal(timers.size, 0);
    document.visibilityState = 'visible'; document.dispatchEvent(new Event('visibilitychange'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, phase === 'disabled' ? 0 : 2);
    cleanup.forEach(stop => stop?.());
    assert.equal(timers.size, 0);
  }
});
