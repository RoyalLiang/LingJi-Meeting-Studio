import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

test('CoreAudio sampler propagates unknown metadata and releases owned strings', {skip:process.platform!=='darwin'},async()=>{
 const source=await readFile(new URL('../apps/desktop/src-tauri/src/meeting_watch.rs',import.meta.url),'utf8');
 const start=source.indexOf('fn selected('),end=source.indexOf('#[cfg(test)]');assert.ok(start>0 && end>start);
 const actual=source.slice(start,end).replace('Debug, Serialize, PartialEq','Debug, PartialEq'),abi=await readFile(new URL('./fixtures/meeting-watch-abi.rs',import.meta.url),'utf8');
 const root=await mkdtemp(join(tmpdir(),'meeting-watch-abi-'));
 try{
  const file=join(root,'probe.rs'),binary=join(root,'probe');await writeFile(file,actual+'\n'+abi);
  const compile=spawnSync('rustc',['--edition=2021',file,'-o',binary],{encoding:'utf8',timeout:60000});
  assert.equal(compile.status,0,compile.error?.message || compile.stderr);
  const run=spawnSync(binary,[],{encoding:'utf8',timeout:10000});assert.equal(run.status,0,run.error?.message || run.stderr);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('macOS window identity and synthetic JPEG are accepted by the real screenshot store', {skip:process.platform!=='darwin'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'meeting-window-abi-'));
  try{
    const binary=join(root,'probe');
    const compile=spawnSync('clang',['-fobjc-arc','-fblocks','-mmacosx-version-min=14.6','-Wall','-Werror','tests/fixtures/meeting-window-abi.m',
      '-framework','ScreenCaptureKit','-framework','Foundation','-framework','ImageIO','-framework','CoreGraphics','-o',binary],{encoding:'utf8',timeout:60000});
    assert.equal(compile.status,0,compile.stderr);
    const run=spawnSync(binary,[],{timeout:10000});assert.equal(run.status,0,run.stderr.toString());
    const {saveMeetingScreenshot}=await import('../services/records/src/meeting-screenshots.mjs');
    const record={id:'r',owner:'self',kind:'record',capture:'recording',deleteAt:new Date(Date.now()+60000).toISOString(),
      sessions:[{id:'s',status:'recording',startedAt:new Date().toISOString()}],cursor:0,events:[]};
    const images={id:'meeting-screenshots:r',frames:[]};
    const repo={get:async()=>images,changeMany:async(_ids,update)=>update([record,images])};
    const saved=await saveMeetingScreenshot(repo,record,'self',{surface:'window',consent:true,sessionId:'s',jpeg:run.stdout.toString('base64')});
    assert.equal(saved.accepted,true);assert.equal(record.visualRevision,1);
  }finally{await rm(root,{recursive:true,force:true});}
});
