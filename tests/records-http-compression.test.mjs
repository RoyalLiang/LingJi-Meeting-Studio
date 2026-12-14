import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';import{gunzipSync}from'node:zlib';import{mkdtemp,writeFile,rm}from'node:fs/promises';import{tmpdir}from'node:os';import{join}from'node:path';
import{sendHttpPayload}from'../services/records/src/http-response.mjs';import{createProductionServer}from'../apps/web/src/production-server.mjs';
const raw=(server,encoding='gzip',method='GET',path='/')=>new Promise((resolve,reject)=>{http.get({host:'127.0.0.1',port:server.address().port,path,method,headers:{'Accept-Encoding':encoding}},res=>{const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));}).on('error',reject);});
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
test('JSON transport compresses losslessly, respects opt-out and coalesces concurrent reads',async t=>{
 const payload=Buffer.from(JSON.stringify({segments:Array.from({length:3000},(_,i)=>({id:i,text:'会议纪要保留人工修订和原文引用。',revision:1}))}));
 const server=http.createServer((req,res)=>void sendHttpPayload(res,200,payload,{'Content-Type':'application/json','Cache-Control':'no-store'}));await listen(server);t.after(()=>server.close());
 const replies=await Promise.all(Array.from({length:8},()=>raw(server)));for(const value of replies){assert.equal(value.headers['content-encoding'],'gzip');assert.equal(value.headers['content-length'],String(value.body.length));assert.deepEqual(gunzipSync(value.body),payload);assert.ok(value.body.length<payload.length*.2);}
 for(const encoding of ['gzip;q=0','br, *;q=0','*;q=1, gzip;q=0','identity']){const value=await raw(server,encoding);assert.equal(value.headers['content-encoding'],undefined);assert.deepEqual(value.body,payload);}
 assert.equal((await raw(server,'*;q=.5')).headers['content-encoding'],'gzip');const head=await raw(server,'gzip','HEAD');assert.equal(head.body.length,0);assert.equal(head.headers['content-length'],replies[0].headers['content-length']);
 console.log(JSON.stringify({httpCompression:{identityBytes:payload.length,gzipBytes:replies[0].body.length}}));
});
test('sequential cache hits reuse a compressed buffer and a new buffer gets fresh bytes',async()=>{
 const send=async payload=>{
  let body;
  await sendHttpPayload({req:{headers:{'accept-encoding':'gzip'}},writeHead(){},end(data){body=data;}},200,payload,{'Content-Type':'application/json'});
  return body;
 };
 const payload=Buffer.from('abc'.repeat(3000));
 const first=await send(payload);
 assert.equal(first,await send(payload));
 const newer=Buffer.from('XYZ'.repeat(3000));
 assert.deepEqual(gunzipSync(await send(newer)),newer);
});

test('production static cache serves compressed HTML and notices edited files',async t=>{
 const root=await mkdtemp(join(tmpdir(),'lingji-http-'));t.after(()=>rm(root,{recursive:true,force:true}));await writeFile(join(root,'index.html'),'<main>原始页面</main>'.repeat(1000));
 const server=createProductionServer({root});await listen(server);t.after(()=>server.close());const first=await raw(server);assert.equal(first.headers['content-encoding'],'gzip');assert.match(gunzipSync(first.body).toString(),/原始页面/);assert.match(first.headers.vary,/Accept-Encoding/);
 await writeFile(join(root,'index.html'),'<main>更新后的配置页面</main>'.repeat(1000));const changed=await raw(server);assert.match(gunzipSync(changed.body).toString(),/更新后的配置页面/);assert.notDeepEqual(changed.body,first.body);
});

test('legacy APK sees an upgrade page without restoring the web recorder or its cache', async t => {
 const root = await mkdtemp(join(tmpdir(),'lingji-phone-html-'));
 t.after(() => rm(root,{recursive:true,force:true}));
 await writeFile(join(root,'index.html'),'<main>Desktop workbench</main>');
 const server = createProductionServer({root});
 await listen(server);
 t.after(() => server.close());
 for (const path of ['/quick-record?install=1', '/quick-record/', '/mobile-app']) {
  const page = await raw(server,'identity','GET',path);
  assert.equal(page.status,200);
  assert.equal(page.headers['cache-control'],'no-store');
  assert.match(page.body.toString(),/<main id="root">\s*<h1>请更新聆记 App<\/h1>/);
  assert.doesNotMatch(page.body.toString(),/Desktop workbench|<script/);
 }
 const worker = await raw(server,'identity','GET','/quick-record-sw.js');
 assert.equal(worker.status,200);
 assert.equal(worker.headers['cache-control'],'no-store');
 assert.match(worker.body.toString(),/registration\.unregister/);
 assert.match(worker.body.toString(),/lingji-quick-record-/);
 assert.match((await raw(server,'identity')).body.toString(),/Desktop workbench/);
 assert.match((await raw(server,'identity','GET','/shared/meeting')).body.toString(),/Desktop workbench/);
});

test('production proxy trusts ingress on the sync host and aborts a broken event stream',async t=>{
  const api=http.createServer((req,res)=>{
    if(req.url==='/api/hop'){
      res.writeHead(200,{Connection:'X-Upstream-Only','X-Upstream-Only':'private','X-End-To-End':'ok'});
      res.end(req.headers['x-client-only'] || 'absent'); return;
    }
    if(req.url==='/api/address'){assert.equal(req.headers['x-lingji-ingress-key'],undefined);res.end(req.headers['x-record-client-ip']);return;}
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.write('data: first\n\n');
    setTimeout(()=>res.destroy(),50);
  });
  await listen(api);
  t.after(()=>api.close());
  const web=createProductionServer({apiUrl:'http://127.0.0.1:'+api.address().port,syncOrigin:'https://meet.example.test',proxySecret:'fixture-edge-secret-'.repeat(2)});
  await listen(web);
  t.after(()=>web.close());
  const origin='http://127.0.0.1:'+web.address().port;
  const edge=await new Promise((resolve,reject)=>{
    http.get(origin+'/api/address',{headers:{host:'meet.example.test','x-lingji-ingress-key':'fixture-edge-secret-'.repeat(2),'x-lingji-ingress-ip':'192.0.2.11'}},async response=>{
      const chunks=[];
      for await(const chunk of response)chunks.push(chunk);
      resolve(Buffer.concat(chunks).toString());
    }).on('error',reject);
  });
  assert.equal(edge,'192.0.2.11');
  await new Promise((resolve,reject)=>{
    http.get(origin+'/api/hop',{headers:{Connection:'X-Client-Only','X-Client-Only':'private'}},async response=>{
      try {
        const chunks=[];
        for await(const chunk of response) chunks.push(chunk);
        assert.equal(Buffer.concat(chunks).toString(),'absent');
        assert.equal(response.headers['x-upstream-only'],undefined);
        assert.equal(response.headers['x-end-to-end'],'ok');
        resolve();
      } catch(error) { reject(error); }
    }).on('error',reject);
  });
  const direct=await fetch(origin+'/api/address',{headers:{'x-lingji-ingress-ip':'192.0.2.11'}});
  assert.equal(await direct.text(),'127.0.0.1');
  const stream=await fetch(origin+'/api/events');
  assert.equal(stream.headers.get('content-type'),'text/event-stream');
  const reader=stream.body.getReader();
  const first=await reader.read();
  assert.equal(new TextDecoder().decode(first.value),'data: first\n\n');
  await assert.rejects(reader.read());
});
