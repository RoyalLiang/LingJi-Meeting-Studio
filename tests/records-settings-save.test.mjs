import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {transform} from 'esbuild';

async function component(file,name,request=async()=>({})) {
  const source=await readFile(new URL('../apps/web/src/components/'+file,import.meta.url),'utf8');
  const code=(await transform(source,{loader:'tsx',jsx:'automatic',format:'cjs'})).code;
  const slots=[],effects=[];let cursor=0;
  const changed=(a,b)=>!a||!b||a.length!==b.length||a.some((value,i)=>!Object.is(value,b[i]));
  const react={
    useId:()=>`field-${cursor++}`,
    useState:value=>{const i=cursor++;if(!(i in slots))slots[i]=typeof value==='function'?value():value;return [slots[i],value=>{slots[i]=typeof value==='function'?value(slots[i]):value;}];},
    useRef:value=>{const i=cursor++;return slots[i]??={current:value};},
    useCallback:(fn,deps)=>{const i=cursor++;if(!slots[i]||changed(slots[i].deps,deps))slots[i]={fn,deps};return slots[i].fn;},
    useEffect:(fn,deps)=>{const i=cursor++,previous=slots[i];if(!previous||changed(previous.deps,deps))effects.push(()=>{previous?.cleanup?.();slots[i]={deps,cleanup:fn()};});},
    lazy:()=> 'Lazy',Suspense:'Suspense'
  };
  const jsx=(type,props)=>({type,props}),exports={};
  const sandbox={exports,module:{exports},AbortController,window:{addEventListener(){},removeEventListener(){},confirm(){return false;}},document:{querySelector:()=>null},require:id=>id==='react'?react:id==='react/jsx-runtime'?{jsx,jsxs:jsx}:id==='../api'?{api:request,messageOf:error=>error.message}:new Proxy({},{get:(_target,key)=>String(key)})};
  vm.runInNewContext(code,sandbox);
  return props=>{cursor=0;const tree=sandbox.module.exports[name](props);effects.splice(0).forEach(fn=>fn());return tree;};
}
function nodes(tree){return !tree||typeof tree!=='object'?[]:[tree,...[tree.props?.children].flat(Infinity).flatMap(nodes)];}
function words(tree){return typeof tree==='string'?tree:!tree||typeof tree!=='object'?'':[tree.props?.children].flat(Infinity).map(words).join('');}
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
const settings={mode:'manual',url:'http://127.0.0.1:7890',username:'fixture-user',hasPassword:true};

async function network(request) {
  let save;const props={registerSave:value=>{save=value;}};
  const render=await component('NetworkSettings.tsx','NetworkSettings',request);
  render(props);await tick();
  return {render:()=>render(props),save:()=>save()};
}

test('first settings tab registers network in the shared save chain without a separate network tab',async()=>{
  const render=await component('SettingsPage.tsx','SettingsPage');
  const tree=render({boot:{canConfigure:true,providers:{asrProvider:'sensevoice-local',minutesMode:'asr-llm'}},updates:{},record:null});
  const all=nodes(tree),provider=all.find(n=>n.type==='ProviderSettings'),network=all.find(n=>n.type==='NetworkSettings');
  assert.ok(network?.props.registerSave);assert.equal(network.props.actionsTarget,undefined);
  assert.ok(!all.some(n=>n.type==='button'&&words(n)==='网络'));
  const order=[];network.props.registerSave(async()=>{order.push('network');});
  all.find(n=>n.type==='Lazy').props.registerSave(async()=>{order.push('backup');});
  all.find(n=>n.type==='VocabularySettings').props.registerSave(async()=>{order.push('vocabulary');});
  await provider.props.beforeSave();assert.deepEqual(order,['network','backup','vocabulary']);
});

test('failed network save stops the shared settings save chain',async()=>{
  const render=await component('SettingsPage.tsx','SettingsPage');
  const all=nodes(render({boot:{canConfigure:true,providers:{}},updates:{},record:null}));
  const order=[];all.find(n=>n.type==='NetworkSettings').props.registerSave(async()=>{order.push('network');throw new Error('proxy_save_failed');});
  all.find(n=>n.type==='Lazy').props.registerSave(async()=>{order.push('backup');});
  await assert.rejects(all.find(n=>n.type==='ProviderSettings').props.beforeSave(),/proxy_save_failed/);
  assert.deepEqual(order,['network']);
});

test('network mode saves preserve the password unless clear is explicitly selected',async()=>{
  const writes=[];const h=await network(async(_path,method='GET',body)=>{
    if(method==='GET')return {...settings};writes.push(JSON.parse(JSON.stringify(body)));return {...settings,mode:body.mode,hasPassword:!body.clearPassword};
  });
  let tree=h.render();assert.ok(!nodes(tree).some(n=>n.type==='form'));
  await h.save();assert.equal(writes.length,0);
  nodes(tree).find(n=>n.type==='Select').props.onChange('direct');h.render();await h.save();
  assert.equal(writes[0].password,'');assert.equal(writes[0].clearPassword,false);
  tree=h.render();nodes(tree).find(n=>n.type==='Select').props.onChange('manual');tree=h.render();
  nodes(tree).find(n=>n.type==='Button'&&words(n)==='清除密码').props.onClick();tree=h.render();
  assert.equal(nodes(tree).find(n=>n.type==='input'&&n.props.type==='password').props.disabled,true);
  await h.save();assert.equal(writes[1].clearPassword,true);
  assert.ok(!nodes(h.render()).some(n=>n.type==='Button'&&words(n)==='清除密码'));
});

test('concurrent shared saves reuse the request and failed proxy writes retain the draft for retry',async()=>{
  let reject,failed=true;const wait=new Promise((_resolve,fail)=>{reject=fail;}),writes=[];
  const h=await network(async(_path,method='GET',body)=>{if(method==='GET')return {...settings};writes.push(JSON.parse(JSON.stringify(body)));return failed?wait:{...settings};});
  let tree=h.render();nodes(tree).find(n=>n.type==='input'&&n.props.type==='password').props.onChange({target:{value:'fixture-draft-secret'}});h.render();
  const first=h.save(),second=h.save();assert.equal(first,second);assert.equal(writes.length,1);
  const errors=Promise.all([assert.rejects(first,/proxy_save_failed/),assert.rejects(second,/proxy_save_failed/)]);reject(new Error('proxy_save_failed'));await errors;
  tree=h.render();assert.equal(nodes(tree).find(n=>n.type==='input'&&n.props.type==='password').props.value,'fixture-draft-secret');
  assert.match(words(nodes(tree).find(n=>n.props?.role==='alert')),/proxy_save_failed/);
  failed=false;await h.save();tree=h.render();assert.equal(writes.length,2);assert.equal(nodes(tree).find(n=>n.type==='input'&&n.props.type==='password').props.value,'');
});

test('settings keep one save action across hidden tabs and guard unsaved changes',async()=>{
  const render=await component('SettingsPage.tsx','SettingsPage');
  let closed=0,tab='models';
  const props={boot:{canConfigure:true,providers:{}},updates:{},record:null,close(){closed++;},setTab(value){tab=value;}};
  const renderTab=()=>nodes(render({...props,tab}));
  let all=renderTab();
  all.find(n=>n.props?.className==='settings-action-slot').props.ref('header');
  all.find(n=>n.type==='NetworkSettings').props.onDirty('network',true);
  tab='audio'; all=renderTab();
  const provider=all.find(n=>n.type==='ProviderSettings');
  assert.equal(provider.props.actionsTarget,'header');assert.equal(provider.props.otherDirty,true);
  assert.equal(all.find(n=>n.type==='Lazy').props.actionsTarget,undefined);
  tab='updates';
  assert.equal(renderTab().find(n=>n.type==='ProviderSettings').props.actionsTarget,null);
  all.find(n=>n.props?.className==='settings-back').props.onClick();
  assert.equal(closed,0);
  all.find(n=>n.type==='NetworkSettings').props.registerSave(async()=>{throw new Error('save failed');});
  await assert.rejects(provider.props.beforeSave(),/save failed/);
  assert.equal(tab,'models');
  all.find(n=>n.type==='NetworkSettings').props.onDirty('network',false);
  all=renderTab();
  assert.equal(all.find(n=>n.type==='ProviderSettings').props.otherDirty,false);
  all.find(n=>n.props?.className==='settings-back').props.onClick();
  assert.equal(closed,1);
});

test('notes recover the unsaved draft on remount, block stale writes, and accept a newer external revision',async()=>{
  const drafts=new Map(),saves=[];
  const record={id:'meeting',notes:'initial',notesRevision:1};
  const props={record,drafts,save:async (text,r)=>{saves.push([text,r]);return true;}};
  const edit=await component('Notes.tsx','Notes');
  const editor=tree=>nodes(tree).find(n=>n.type==='Lazy');
  editor(edit(props)).props.onChange('my draft');
  assert.equal(drafts.get(record.id).value,'my draft');
  const reopen=await component('Notes.tsx','Notes');
  let tree=reopen(props);
  assert.equal(editor(tree).props.value,'my draft');
  props.record={...record,notesRevision:2,notes:'other window'};tree=reopen(props);
  const save=tree=>nodes(tree).find(n=>n.props?.className==='notes-save');
  assert.equal(save(tree).props.disabled,true);save(tree).props.onClick();await tick();assert.deepEqual(saves,[]);
  nodes(tree).find(n=>n.type==='Button'&&words(n).includes('保留草稿')).props.onClick();
  tree=reopen(props);save(tree).props.onClick();await tick();tree=reopen(props);
  assert.deepEqual(saves,[['my draft',2]]);assert.equal(drafts.size,0);assert.equal(save(tree).props.disabled,true);
  props.record={...record,notesRevision:4,notes:'latest'};reopen(props);tree=reopen(props);
  assert.equal(editor(tree).props.value,'latest');assert.equal(save(tree).props.disabled,true);
});

test('vocabulary conflicts preserve local edits until the user chooses a revision',async()=>{
  const server={terms:'first',names:'old',revision:1};
  const writes=[];
  const render=await component('VocabularySettings.tsx','VocabularySettings',async (path,method,body)=>{
    assert.equal(path,'/workspaces/all/vocabulary');
    if(method!=='PUT')return {...server};
    writes.push(body);
    if(body.revision!==server.revision)throw Object.assign(new Error('changed'),{code:'vocabulary_revision_conflict'});
    return {...body,revision:body.revision+1};
  });
  let save;
  const props={actionsTarget:null,registerSave:handler=>{save=handler;}};
  const field=()=>nodes(render(props)).find(node=>node.type==='textarea'&&node.props.name==='terms');
  render(props);await tick();
  field().props.onChange({target:{value:'local'}});
  server.terms='other';server.revision=2;
  assert.equal(field().props.value,'local');
  await assert.rejects(save(),{code:'vocabulary_revision_conflict'});
  assert.equal(field().props.value,'local');
  const tree=nodes(render(props));
  assert.ok(tree.some(node=>node.type==='pre'&&words(node)==='other'));
  tree.find(node=>node.type==='Button'&&words(node).startsWith('保留草稿')).props.onClick();
  assert.equal(field().props.value,'local');
  assert.equal(writes.length,1);
  await save();
  assert.deepEqual(writes.map(item=>[item.revision,item.terms]),[[1,'local'],[2,'local']]);
});
