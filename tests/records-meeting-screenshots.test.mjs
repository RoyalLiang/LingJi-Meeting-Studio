import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {digest} from '../packages/records/src/record.mjs';
import {createRecordServer} from '../services/records/src/server.mjs';
import {runCycle} from '../services/records/src/worker.mjs';

const jpeg = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABNAAEBAAAAAAAAAAAAAAAAAAAABwEBAQEAAAAAAAAAAAAAAAAAAAUHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAGAAgAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AjgDf0oAAAAAB/9k=';
const visualText = '试运行看板显示容量为 275 台';

for (const [protocol,interrupt] of [['chat-completions'],['responses'],['chat-completions','edit'],['chat-completions','cancel']]) {
  test(interrupt?'visual model aborts on '+interrupt:`selected-window screenshots reach minutes over ${protocol} and follow meeting deletion`, async t => {
    const root = await mkdtemp(join(tmpdir(),'meeting-screenshots-'));
    let imageRequests = 0, summaryRequests = 0;
    const closed=Promise.withResolvers();
    const unsupported = protocol === 'responses';
    const model = createServer(async (req,res) => {
      try {
        let input = '';
        for await (const segment of req) input += segment;
        const messages = JSON.parse(input).messages || JSON.parse(input).input;
        const image = messages.flatMap(message=>Array.isArray(message.content)?message.content:[]).find(part=>['image_url','input_image'].includes(part.type));
        let output;
        if (image) {
          imageRequests++;
          assert.equal(image.type, unsupported ? 'input_image' : 'image_url');
          assert.equal(typeof image.image_url === 'string' ? image.image_url : image.image_url.url, 'data:image/jpeg;base64,'+jpeg);
          if(interrupt){
            const deadline=setTimeout(()=>{closed.resolve(false);res.end('{}');},2500);
            res.once('close',()=>{clearTimeout(deadline);closed.resolve(true);});
            await app.repo.change(meeting.id,current=>{
              if(interrupt==='edit')current.notesRevision=(current.notesRevision||0)+1;
              else current.jobs.find(job=>job.status==='running').status='cancelled';
            });
            return;
          }
          if (unsupported) {
            res.writeHead(400,{'Content-Type':'application/json'});
            res.end(JSON.stringify({error:{message:'Image input unsupported'}}));
            return;
          }
          output = {observations:[{frame:1,text:visualText}]};
        } else {
          summaryRequests++;
          const usesVisuals = input.includes(visualText);
          assert.equal(usesVisuals,!unsupported);
          const text = usesVisuals ? '试运行需核对看板显示的 275 台容量。' : '试运行需要核对看板容量。';
          output = {title:'试运行',sections:[{heading:'容量',items:[{text,evidence:[0]}]}],actions:[]};
        }
        res.writeHead(200,{'Content-Type':'application/json'});
        const content = JSON.stringify(output);
        res.end(JSON.stringify(unsupported ? {output_text:content} : {choices:[{message:{content}}]}));
      } catch (error) {
        res.writeHead(500,{'Content-Type':'text/plain'});
        res.end(error.message);
      }
    });
    let app;
    t.after(async ()=>{
      await app?.stop();
      model.closeAllConnections();
      await new Promise(resolve=>model.close(resolve));
      await rm(root,{recursive:true,force:true});
    });
    await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve));
    await writeFile(join(root,'providers.json'),JSON.stringify({
      LLM_API_URL:`http://127.0.0.1:${model.address().port}/v1`,LLM_API_KEY:'synthetic-vision-key',
      LLM_MODEL:'synthetic-vision',LLM_PROTOCOL:protocol,MINUTES_MODE:'asr-llm',ASR_PROVIDER:'openai-compatible',
    }));
    app = await createRecordServer({root,databaseUrl:'',port:0});
    const base = `http://127.0.0.1:${(await app.start()).port}/api`;
    const json = {'Content-Type':'application/json'};
    const registration = await fetch(base+'/auth/register',{method:'POST',headers:json,
      body:JSON.stringify({email:'screenshots@example.test',password:'screenshots-test-password'})});
    assert.ok(registration.ok);
    const headers = {...json, Cookie:registration.headers.get('set-cookie').split(';')[0],
      'X-CSRF-Token':(await registration.json()).csrf};
    async function request(path,method,body,expected=200) {
      const response = await fetch(base+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
      const value = await response.json();
      assert.equal(response.status,expected,JSON.stringify(value));
      return value;
    }
    const meeting = await request('/records','POST',{autoMinutes:true},201);
    const path = '/records/'+meeting.id;
    const source = await request(path+'/sources','POST',{kind:'microphone'});
    const frame = {sessionId:source.sessionId,consent:true,surface:'window',jpeg};
    assert.equal((await fetch(base+path+'/screenshots',{method:'POST',headers:json,body:JSON.stringify(frame)})).status,401);
    await request(path+'/screenshots','POST',{...frame,consent:false},400);
    await request(path+'/screenshots','POST',{...frame,surface:'monitor'},400);
    await request(path+'/screenshots','POST',{...frame,sessionId:randomUUID()},409);
    await request(path+'/screenshots','POST',{...frame,jpeg:'invalid'},400);
    const raw = Buffer.from(jpeg, 'base64');
    const withoutScan = Buffer.concat([raw.subarray(0, raw.indexOf(Buffer.from([0xff,0xda]))), Buffer.from([0xff,0xd9])]);
    await request(path+'/screenshots','POST',{...frame,jpeg:withoutScan.toString('base64')},400);
    const saves = await Promise.all([request(path+'/screenshots','POST',frame),request(path+'/screenshots','POST',frame)]);
    assert.deepEqual(saves,[{count:1,full:false,accepted:true},{count:1,full:false,accepted:true}]);
    const changed = Buffer.from(raw);
    changed[changed.length - 5] ^= 1;
    assert.deepEqual(await request(path+'/screenshots','POST',{...frame,jpeg:changed.toString('base64')}),
      {count:1,full:false,accepted:false});
    const pcm = Buffer.alloc(32000,4);
    await request(path+'/audio','POST',{sessionId:source.sessionId,sourceId:source.id,epoch:source.epoch,
      sequence:0,sampleOffset:0,sampleCount:16000,sampleRate:16000,digest:digest(pcm),pcm:pcm.toString('base64')});
    await request(path+'/seal','POST',{sources:[{sessionId:source.sessionId,sourceId:source.id,epoch:source.epoch,lastSequence:0}]});
    await request(path+'/screenshots','POST',frame,409);
    for (let cycle=0;cycle<3;cycle++) {
      await runCycle(app.repo,{transcribe:async()=> '讨论试运行容量，请核对看板。'});
      if(interrupt&&imageRequests){
        assert.equal(await closed.promise,true,'the worker should abort the request before its response');
        const current=await app.repo.get(meeting.id);
        assert.equal(current.jobs.at(-1).status,interrupt==='cancel'?'cancelled':'stale');
        assert.equal(summaryRequests,0);
        return;
      }
      if ((await app.repo.get(meeting.id)).minutes) break;
    }
    assert.equal(interrupt,undefined);
    const detail = await request(path,'GET');
    assert.equal(imageRequests,1);
    assert.ok(summaryRequests >= 1);
    assert.equal(detail.visualRevision,1);
    assert.ok(!JSON.stringify(detail).includes(jpeg));
    assert.equal(detail.minutes?.screenshotInput?.used,unsupported ? 0 : 1, JSON.stringify(detail.jobs));
    assert.equal(detail.minutes?.visualRevision,1);
    assert.equal((await fetch(base+path+'/screenshots?through=1')).status,401);
    await request(path+'/screenshots?through=2','GET',undefined,400);
    const images = await request(path+'/screenshots?through=1','GET');
    assert.deepEqual(images.frames.map(({revision,jpeg})=>({revision,jpeg})),[{revision:1,jpeg}]);
    const item = detail.minutes.sections[0].items[0];
    assert.equal(item.text.includes('275'),!unsupported);
    assert.ok(item.evidence.some(ref=>ref.segmentId===detail.segments[0].id && ref.revision===detail.segments[0].revision));
    const index = await app.repo.get('meeting-screenshots:'+meeting.id);
    assert.equal(index.frames[0].jpeg,undefined);
    const imageId = index.frames[0].imageId;
    assert.equal((await app.repo.get(imageId)).jpeg,jpeg);
    await request(path,'DELETE');
    await runCycle(app.repo);
    assert.equal(await app.repo.get('meeting-screenshots:'+meeting.id),null);
    assert.equal(await app.repo.get(imageId),null);
  });
}

test('incremental reads fetch only missing image rows, retain inline history, and reject corrupted or reordered frames', async () => {
  const {meetingScreenshotFrames} = await import('../services/records/src/meeting-screenshots.mjs');
  const record = {id:randomUUID(),owner:'fixture'}, key='meeting-screenshots:'+record.id;
  const base = {owner:record.owner,recordId:record.id};
  const frames = Array.from({length:24},(_,i)=>({
    revision:i+1, atMs:i*10000, sha256:digest(Buffer.from(jpeg,'base64')),
    ...(i ? {imageId:key+':'+(i+1)} : {jpeg})
  }));
  const reads = [];
  let content = jpeg;
  const repo={async get(id){
    if (id===key) return {...base,frames};
    reads.push(id);return {...base,jpeg:content};
  }};
  for(let i=1;i<=24;i++){
    const result=await meetingScreenshotFrames(repo,record,i,i-1);
    assert.equal(result.length,1);
    assert.equal(result[0].revision,i);
    assert.equal(result[0].jpeg,jpeg);
  }
  assert.equal(reads.length,23);
  assert.equal(new Set(reads).size,23);
  assert.deepEqual(await meetingScreenshotFrames(repo,record,24,24),[]);
  assert.equal(reads.length,23);
  content='aaaa';
  await assert.rejects(meetingScreenshotFrames(repo,record,24,23),{code:'screenshot_unavailable'});
  content=jpeg;
  frames.at(-1).imageId=frames[3].imageId;
  await assert.rejects(meetingScreenshotFrames(repo,record,24,23),{code:'screenshot_unavailable'});
  frames.at(-1).revision=23;
  await assert.rejects(meetingScreenshotFrames(repo,record,24,23),{code:'screenshot_unavailable'});
});

test('only explicit vision rejection is cached and a new model can try again',async t=>{
  const {readVisualMinutesContext}=await import('../services/records/src/meeting-screenshots.mjs');
  const job={mode:'model',visualRevision:1,scope:'final',status:'running',fence:'f',id:'j'};
  const record={id:randomUUID(),generation:1,owner:'fixture',jobs:[job],deleteAt:new Date(Date.now()+60000).toISOString()};
  const images={owner:record.owner,recordId:record.id,frames:[{jpeg,revision:1,atMs:1}]};
  const repo={get:async id=>id===record.id?record:images,change:async()=>{}};
  const config={LLM_PROTOCOL:'chat-completions',LLM_API_KEY:'fixture-vision',LLM_MODEL:'first',LLM_API_URL:'https://fixture.invalid/v1'};
  const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  let calls=0;
  globalThis.fetch=async()=>{calls++;return Response.json({error:{message:calls===1?'invalid schema':'Image input unsupported'}},{status:400});};
  const run=()=>readVisualMinutesContext(repo,record,job,config);
  assert.equal((await run()).used,0);assert.equal((await run()).used,0);assert.equal(calls,2);
  images.frames.push({jpeg,revision:2,atMs:100});job.visualRevision=2;
  assert.equal((await run()).used,0);assert.equal(calls,2);
  config.LLM_MODEL='second';assert.equal((await run()).used,0);assert.equal(calls,3);
});
