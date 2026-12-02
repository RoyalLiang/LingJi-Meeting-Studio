import {createServer,request} from 'node:http';import {fileURLToPath} from 'node:url';import {readFile,writeFile,mkdir} from 'node:fs/promises';import path from 'node:path';import {createRecordServer} from '/System/Volumes/Data/mnt/data/workspace/TTS/services/records/src/server.mjs';import {createRecord,digest} from '/System/Volumes/Data/mnt/data/workspace/TTS/packages/records/src/record.mjs';import {createWorkspace} from '/System/Volumes/Data/mnt/data/workspace/TTS/packages/records/src/workspaces.mjs';
const dir=process.argv[2], host='127.0.0.1';const parent=process.ppid;
const db=await createRecordServer({root:path.join(dir,'sample'),host,port:0,localAccount:true,databaseUrl:''});const {port}=await db.start(),cookie=(await db.localSession()).split(';')[0];const owner=(await db.repo.list('user')).find(x=>x.email==='local@device.invalid').id;
const base='http://'+host+':'+port+'/api';
const auth=await fetch(base+'/bootstrap',{headers:{cookie}}).then(response=>response.json());
const headers={cookie,'X-CSRF-Token':auth.csrf,'Content-Type':'application/json'};
async function post(endpoint,body) {
  const response=await fetch(base+endpoint,{method:'POST',headers,body:JSON.stringify(body)});
  if(!response.ok)throw Error(endpoint+': '+response.status+' '+await response.text());
  return response.json();
}
async function retainedAudio(title) {
  const created=await post('/records',{title,retainAudio:true,autoMinutes:false});
  const endpoint='/records/'+created.id;
  const source=await post(endpoint+'/sources',{kind:'microphone'});
  const samples=16000;
  const duration=51;
  const pcm=Buffer.alloc(samples*2);
  for(let index=0;index<samples;index++)pcm.writeInt16LE(Math.round(2400*Math.sin(2*Math.PI*247*index/samples)),index*2);
  const identity={sessionId:source.sessionId,sourceId:source.id,epoch:source.epoch};
  for(let sequence=0;sequence<duration;sequence++) {
    await post(endpoint+'/audio',{...identity,sequence,sampleOffset:sequence*samples,sampleCount:samples,sampleRate:samples,digest:digest(pcm),pcm:pcm.toString('base64')});
  }
  await post(endpoint+'/seal',{sources:[{...identity,lastSequence:duration-1}]});
  return {id:created.id,sourceId:source.id};
}
const projects=[];for(const name of ['移动端体验','产品设计','平台工程']){const p=createWorkspace(owner,{name,description:''});await db.repo.insert(p);projects.push(p);}
const samples=[['锁屏后的录音恢复','锁屏前后保留同一场会议。','返回前台时，直接显示录音状态和本机已保存的时长。','用同一场录音复核锁屏前后的时间线。'],['跨设备交接','电脑写入完成后再确认同步。','中途中断时手机保留原音，从电脑确认的位置接着传。','核对手机端与桌面端的同步状态。'],['中断与续录','来电结束后由用户确认续录。','中断前后的片段仍归在同一场会议中。','补测来电、续录与回放时的音频衔接。']];
for(const [i,title] of ['移动端录音体验评审','十一月产品复盘','同步与恢复验收','会议纪要模板讨论'].entries()){
 const audio=i===0?await retainedAudio(title):null;const r=audio?await db.repo.get(audio.id):createRecord(owner,{title,autoMinutes:false});const segments=samples.map(([heading,text,follow],n)=>({id:'voice-'+n,revision:1,sourceId:audio?.sourceId||'sample',text:text+follow,speaker:['林遥','陈知','许宁'][n],startMs:n*18000,endMs:n*18000+13000}));
 const topics=samples.map(([title,summary],n)=>({id:'t'+n,title,summary,evidence:[{segmentId:segments[n].id,revision:1}]}));const items=samples.map(([h,s,text],n)=>({text,topicId:topics[n].id,kind:'decision',evidence:topics[n].evidence}));const actions=samples.map(([h,s,t,text],n)=>({text,topicId:topics[n].id,kind:'action',evidence:topics[n].evidence}));
 Object.assign(r,{notes:'## 现场手记\n\n锁屏与返回前台使用同一段录音复核。\n\n- 记录恢复前后显示的时长。\n- 将手机端的位置与桌面端的同步记录对齐。',notesRevision:1,workspaceId:projects[i%3].id,createdAt:new Date(Date.now()-3600000-i*86400000).toISOString(),capture:'completed',transcription:'ready',transcriptRevision:1,minutesRevision:1,segments,minutes:{title,revision:1,transcriptRevision:1,edited:true,sections:topics.map((t,n)=>({heading:t.title,items:[items[n],actions[n]]})),topics,highlights:items,decisions:items,actions,evidenceSnapshot:segments}});if(audio){for(const chunk of r.chunks)chunk.state='done';await db.repo.change(r.id,value=>Object.assign(value,r));}else await db.repo.insert(r);}
const proxy=createServer(async(req,res)=>{try{
 const uri=new URL(req.url,'http://127.0.0.1');const peer=req.headers.origin;if(req.headers.host!=='127.0.0.1:'+proxy.address().port || (peer&&!/^http:\/\/127\.0\.0\.1:\d+$/.test(peer))){res.writeHead(403);res.end();return;}
 if(!uri.pathname.startsWith('/api/')){const rel=decodeURIComponent(uri.pathname);if(req.method!=='GET'||!(rel==='/'||/^\/(?:index\.html|controls\.(?:js|css)|verify\.js|mobile-theme\.js|audio-worklet\.js|(?:assets|brand)\/[a-zA-Z0-9_.-]+)$/.test(rel))){res.writeHead(404);res.end();return;}
 const file=path.join('/System/Volumes/Data/mnt/data/workspace/TTS/apps/web/dist',rel==='/'?'index.html':rel.slice(1));const ext=path.extname(file);try{const data=await readFile(file);res.writeHead(200,{'content-type':({'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2'})[ext]||'application/octet-stream','cache-control':'no-store'});res.end(data);}catch{res.writeHead(404);res.end();}return;}
 const headers={...req.headers,host:host+':'+port,cookie};if(headers.origin)headers.origin='http://'+host+':'+port;const u=request({hostname:host,port,path:req.url,method:req.method,headers},rr=>{res.writeHead(rr.statusCode,rr.headers);rr.pipe(res);});u.on('error',()=>{res.writeHead(502);res.end();});req.pipe(u);
 }catch{res.writeHead(500);res.end();}});await new Promise(r=>proxy.listen(0,host,r));await writeFile(path.join(dir,'api-url'),'http://'+host+':'+proxy.address().port);
setInterval(()=>{if(process.ppid!==parent)process.exit(0)},700).unref();
process.on('SIGTERM',()=>process.exit(0));
