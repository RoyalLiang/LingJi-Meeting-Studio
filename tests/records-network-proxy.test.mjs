import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import {createRequire} from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, stat, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { bypassProxy, createProxyDispatcher, createProxyResolver, installNetworkProxy, networkAgent, parseMacProxy, parseWindowsProxy, parseLinuxProxy, proxySettings, saveProxySettings } from '../services/records/src/network-proxy.mjs';

async function root(t) { const value = await mkdtemp(join(tmpdir(), 'lingji-proxy-')); t.after(() => rm(value, {recursive:true,force:true})); return value; }
async function listen(t, server) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections?.(); server.close(); }); return server.address().port; }
const manual = (url, extra = {}) => ({mode:'manual',url,username:'',password:'',...extra});

test('proxy settings default to system, mask secrets and preserve passwords only for the same destination', async t => {
  const directory = await root(t);
  assert.equal((await proxySettings(directory)).mode, 'system');
  const saved = await saveProxySettings(directory, manual('socks5://127.0.0.1:1080', {username:'user',password:'secret'}));
  assert.equal(saved.password, undefined); assert.equal(saved.hasPassword, true);
  if(process.platform!=='win32') assert.equal((await stat(join(directory,'network-proxy.json'))).mode & 0o777, 0o600);
  await saveProxySettings(directory, {...saved,password:''});
  const stored=await readFile(join(directory,'network-proxy.json'),'utf8');
  assert.equal(stored.includes('secret'),false);
  assert.equal(typeof JSON.parse(stored).password.sealed,'string');
  assert.equal(new URL(await createProxyResolver(directory)('https://provider.example')).password,'secret');
  await saveProxySettings(directory, {...saved,password:'new-draft',clearPassword:true});
  assert.equal((await proxySettings(directory)).hasPassword,false);
  await saveProxySettings(directory, {...saved,password:'',url:'socks5://127.0.0.1:1081'});
  assert.equal((await proxySettings(directory)).hasPassword,false);
  await assert.rejects(saveProxySettings(directory, manual('file:///etc/passwd')), /invalid_proxy_url/);
  await assert.rejects(saveProxySettings(directory, manual('http://user:secret@example.com:80')), /invalid_proxy_url/);
  await assert.rejects(saveProxySettings(directory, manual('http://example.com/path')), /invalid_proxy_url/);
  await assert.rejects(saveProxySettings(directory, manual('socks5://example.com')), /invalid_proxy_url/);
});

test('system proxy parsers retain per-protocol routes, PAC and exclusions', () => {
  const mac = parseMacProxy('HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 7890\nHTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7891\nSOCKSEnable : 1\nSOCKSProxy : localhost\nSOCKSPort : 1080\nExceptionsList : <array> {\n0 : *.internal.example\n}\nExcludeSimpleHostnames : 1');
  assert.equal(mac.http, 'http://127.0.0.1:7890'); assert.equal(mac.https, 'http://127.0.0.1:7891'); assert.equal(mac.all,'socks5h://localhost:1080'); assert.deepEqual(mac.bypass,['*.internal.example']);
  const windows=parseWindowsProxy({ProxyEnable:1,ProxyServer:'http=localhost:7890;https=localhost:7891;socks=localhost:1080',ProxyOverride:'<local>;*.internal.example'});
  assert.equal(windows.https,'http://localhost:7891'); assert.equal(windows.all,'socks5h://localhost:1080'); assert.equal(windows.local,true);
  assert.equal(parseWindowsProxy({ProxyEnable:0,AutoConfigURL:'https://proxy.example/proxy.pac'}).pac,'https://proxy.example/proxy.pac');
  const linux=parseLinuxProxy("org.gnome.system.proxy mode 'manual'\norg.gnome.system.proxy.http host 'localhost'\norg.gnome.system.proxy.http port 7890\norg.gnome.system.proxy.https host 'localhost'\norg.gnome.system.proxy.https port 7891\norg.gnome.system.proxy ignore-hosts ['localhost', '*.internal.example']");
  assert.equal(linux.https,'http://localhost:7891'); assert.deepEqual(linux.bypass,['localhost','*.internal.example']);
});

test('loopback stays direct and saved settings apply to new requests without restart', async t => {
  const directory=await root(t), resolve=createProxyResolver(directory,{readSystem:async()=>({https:'http://system.example:7890',bypass:['*.internal.example']})});
  assert.equal(await resolve('https://api.example/'),'http://system.example:7890');
  assert.equal(await resolve('https://service.internal.example/'),'');
  await saveProxySettings(directory,manual('socks5://127.0.0.1:1080'));
  assert.match(await resolve('https://api.example/'),/^socks5h:/);
  assert.match(await resolve('https://127.api.example.com/'),/^socks5h:/);
  for(const address of ['http://localhost:3000','http://127.10.0.2:3000','http://[::1]:3000','http://[::ffff:127.0.0.1]:3000']) assert.equal(await resolve(address),'');
  await saveProxySettings(directory,{...manual(''),mode:'direct'}); assert.equal(await resolve('https://api.example/'),'');
});

test('fetch forwards plain HTTP without a port 80 tunnel and keeps proxy credentials at the proxy', async t => {
  const destination=http.createServer((request,response)=>{assert.equal(request.url,'/transcript?q=1');assert.equal(request.headers.authorization,'Bearer model-key');assert.equal(request.headers['proxy-authorization'],undefined);response.write('first');response.end(' second');});
  const port=await listen(t,destination), forwarded=[];
  const proxy=http.createServer((request,response)=>{
    forwarded.push([request.url,request.headers['proxy-authorization']]);
    const url=new URL(request.url);
    http.get('http://127.0.0.1:'+port+url.pathname+url.search,{headers:{authorization:request.headers.authorization}},result=>result.pipe(response));
  });
  proxy.on('connect',(_,socket)=>socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  const proxyPort=await listen(t,proxy), dispatcher=createProxyDispatcher(async()=>`http://user:secret@127.0.0.1:${proxyPort}`);t.after(()=>dispatcher.destroy());
  const target='http://api.example/transcript?q=1';
  const response=await fetch(target,{dispatcher,headers:{Authorization:'Bearer model-key'}});
  assert.equal(await response.text(),'first second');assert.deepEqual(forwarded,[[target,'Basic '+Buffer.from('user:secret').toString('base64')]]);
});

test('SOCKS5 resolves the target at the proxy, rather than leaking local DNS', async t => {
  const destination=http.createServer((_request,response)=>response.end('socks-ok')),port=await listen(t,destination),hosts=[];
  const proxy=net.createServer(socket=>{let buffer=Buffer.alloc(0),stage=0;const data=chunk=>{buffer=Buffer.concat([buffer,chunk]);
    if(stage===0&&buffer.length>=2+buffer[1]){buffer=buffer.subarray(2+buffer[1]);socket.write(Buffer.from([5,0]));stage=1;}
    if(stage===1&&buffer.length>=5){const size=buffer[3]===3?7+buffer[4]:10;if(buffer.length<size)return;assert.equal(buffer[3],3);hosts.push(buffer.subarray(5,5+buffer[4]).toString());buffer=buffer.subarray(size);stage=2;socket.off('data',data);const upstream=net.connect(port,'127.0.0.1',()=>{socket.write(Buffer.from([5,0,0,1,127,0,0,1,0,0]));if(buffer.length)upstream.write(buffer);socket.pipe(upstream).pipe(socket);});socket.on('close',()=>upstream.destroy());socket.on('error',()=>upstream.destroy());upstream.on('error',()=>socket.destroy());}
  };socket.on('data',data);});
  const proxyPort=await listen(t,proxy),dispatcher=createProxyDispatcher(async()=>`socks5h://127.0.0.1:${proxyPort}`);t.after(()=>dispatcher.destroy());
  const response=await fetch('http://unresolvable.invalid/asr',{dispatcher});assert.equal(await response.text(),'socks-ok');assert.deepEqual(hosts,['unresolvable.invalid']);
});

test('rejected proxy credentials fail promptly and never send the origin request', async t => {
  const proxy=http.createServer();let connected=0;
  proxy.on('connect',(_request,socket)=>{connected++;socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');});
  const port=await listen(t,proxy),dispatcher=createProxyDispatcher(async()=>`http://user:wrong@127.0.0.1:${port}`);t.after(()=>dispatcher.destroy());
  await assert.rejects(fetch('https://provider.invalid/private',{dispatcher,signal:AbortSignal.timeout(2000)}),error=>error.name==='TypeError'&&error.cause?.code==='proxy_authentication_required'&&!String(error.cause).includes('wrong'));
  assert.equal(connected,1);
});

test('WebSocket follows the same manual proxy, while local HTTP bypasses it', async t => {
  const directory=await root(t),destination=http.createServer((_request,response)=>response.end('local-ok')),port=await listen(t,destination);
  const websocket=new WebSocketServer({server:destination});websocket.on('connection',socket=>socket.on('message',message=>socket.send(message)));
  const proxy=http.createServer();let connected=0;
  proxy.on('connect',(_request,socket,head)=>{connected++;const upstream=net.connect(port,'127.0.0.1',()=>{socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);socket.pipe(upstream).pipe(socket);});socket.on('close',()=>upstream.destroy());socket.on('error',()=>upstream.destroy());upstream.on('error',()=>socket.destroy());});
  const proxyPort=await listen(t,proxy);await saveProxySettings(directory,manual(`http://127.0.0.1:${proxyPort}`));const network=installNetworkProxy(directory);t.after(()=>network.close());
  const socket=new WebSocket('ws://cloud.example/asr',{agent:networkAgent()});t.after(()=>socket.terminate());await once(socket,'open');socket.send('audio');assert.equal((await once(socket,'message'))[0].toString(),'audio');
  assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(),'local-ok');assert.equal(connected,1);
});

test('native update tunnel rejects unauthenticated callers',async t=>{
  const directory=await root(t),network=installNetworkProxy(directory),server=http.createServer();
  const detach=network.attachNativeTunnel(server,'private-instance');t.after(async()=>{detach();await network.close();});const port=await listen(t,server);
  const socket=net.connect(port,'127.0.0.1');socket.write('CONNECT github.com:8443 HTTP/1.1\r\nHost: github.com:8443\r\n\r\n');assert.match((await once(socket,'data'))[0].toString(),/407/);socket.destroy();
});

test('PAC uses the complete request path and tries its configured fallback proxies', async t => {
  const directory=await root(t), destination=http.createServer((request,response)=>response.end(request.url)),port=await listen(t,destination);
  const proxy=http.createServer();let connected=0;
  proxy.on('connect',(_request,socket)=>{connected++;const upstream=net.connect(port,'127.0.0.1',()=>{socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');socket.pipe(upstream).pipe(socket);});socket.on('close',()=>upstream.destroy());socket.on('error',()=>upstream.destroy());upstream.on('error',()=>socket.destroy());});
  const proxyPort=await listen(t,proxy),pac=join(directory,'proxy.pac');
  await writeFile(pac,`function FindProxyForURL(url,host){return url.indexOf('/proxied')>=0?'PROXY 127.0.0.1:1; PROXY 127.0.0.1:${proxyPort}':'DIRECT';}`);
  const dispatcher=createProxyDispatcher(async()=>`pac+${pathToFileURL(pac).href}`);t.after(()=>dispatcher.destroy());
  for(const path of ['/direct','/proxied']) assert.equal(await (await fetch(`http://127.0.0.1:${port}${path}`,{dispatcher})).text(),path);
  assert.equal(connected,1);
});

test('a PAC session reuses connections across paths, reloads after invalidation and closes twice',async t=>{
  let opened=0,loads=0;
  const destination=http.createServer((req,res)=>res.end(req.url));
  destination.on('connection',()=>opened++);
  const port=await listen(t,destination);
  const config=http.createServer((_,res)=>{loads++; res.end('function FindProxyForURL(url){return "DIRECT";}');});
  const pacPort=await listen(t,config);
  const dispatcher=createProxyDispatcher(async()=>'pac+http://127.0.0.1:'+pacPort+'/proxy.pac');
  t.after(()=>dispatcher.destroy());
  const request=async i=>{const path='/audio/'+i+'?revision='+i;assert.equal(await(await fetch('http://127.0.0.1:'+port+path,{dispatcher})).text(),path);};
  for(let i=0;i<36;i++)await request(i);
  assert.equal(loads,1);
  assert.ok(opened<8,'paths sharing one route should reuse a connection pool');
  dispatcher.invalidate();
  await request(36);
  assert.equal(loads,2);
  await Promise.all([dispatcher.close(),dispatcher.close()]);
});

test('a dispatcher can abort an unfinished request during graceful shutdown',async t=>{
  const destination=http.createServer((_,res)=>res.write('pending'));
  const port=await listen(t,destination);
  const dispatcher=createProxyDispatcher(async()=>'');
  const response=await fetch('http://127.0.0.1:'+port+'/',{dispatcher});
  const body=assert.rejects(response.text());
  let timedOut=false;
  const safety=setTimeout(()=>{timedOut=true;destination.closeAllConnections();},2000);
  try{
    await Promise.all([dispatcher.close(),dispatcher.destroy(),body]);
    assert.equal(timedOut,false);
  }finally{clearTimeout(safety);}
});

test('native direct updates reject a mixed private/public resolution before opening a socket',async t=>{
  const directory=await root(t);
  await saveProxySettings(directory,{...manual(''),mode:'direct'});
  const network=installNetworkProxy(directory),server=http.createServer();
  const detach=network.attachNativeTunnel(server,'fixture');t.after(async()=>{detach();await network.close();});
  const port=await listen(t,server);
  let lookups=0;
  t.mock.method(dns,'lookup',async name=>{
    assert.equal(name,'updates.example.test');lookups++;
    return [{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}];
  });
  const socket=net.connect(port,'127.0.0.1');
  socket.write('CONNECT updates.example.test:443 HTTP/1.1\r\nHost: updates.example.test:443\r\nProxy-Authorization: Basic '+Buffer.from('lingji:fixture').toString('base64')+'\r\n\r\n');
  assert.match((await once(socket,'data'))[0].toString(),/502/);
  socket.destroy();
  assert.equal(lookups,1);
});

test('native update tunnel follows proxy settings and keeps its credential away from the upstream', async t => {
  const directory=await root(t),destination=net.createServer(socket=>socket.pipe(socket)),port=await listen(t,destination);
  const proxy=http.createServer();let target,credential;
  proxy.on('connect',(request,socket)=>{target=request.url;credential=request.headers['proxy-authorization'];const upstream=net.connect(port,'127.0.0.1',()=>{socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');socket.pipe(upstream).pipe(socket);});socket.on('close',()=>upstream.destroy());socket.on('error',()=>upstream.destroy());upstream.on('error',()=>socket.destroy());});
  const proxyPort=await listen(t,proxy);await saveProxySettings(directory,manual(`http://127.0.0.1:${proxyPort}`));
  const network=installNetworkProxy(directory),server=http.createServer(),detach=network.attachNativeTunnel(server,'native-only-secret');t.after(async()=>{detach();await network.close();});const relayPort=await listen(t,server);
  const socket=net.connect(relayPort,'127.0.0.1');socket.write('CONNECT github.com:8443 HTTP/1.1\r\nHost: github.com:8443\r\nProxy-Authorization: Basic '+Buffer.from('lingji:native-only-secret').toString('base64')+'\r\n\r\n');assert.match((await once(socket,'data'))[0].toString(),/200 Connection Established/);
  socket.write('encrypted-update');assert.equal((await once(socket,'data'))[0].toString(),'encrypted-update');assert.equal(target,'github.com:8443');assert.equal(credential,undefined);socket.destroy();
});


test('parallel requests share the same bounded system-proxy lookup', async t => {
  const directory=await root(t);let reads=0;
  const resolve=createProxyResolver(directory,{readSystem:async()=>{reads++;await new Promise(done=>setTimeout(done,20));return {https:'http://proxy.example:7890'};}});
  const results=await Promise.all(Array.from({length:30},()=>resolve('https://provider.example/')));
  assert.ok(results.every(value=>value==='http://proxy.example:7890'));assert.equal(reads,1);
});


test('environment PAC keeps explicit direct requests direct and closes pending downloads', async t => {
  const directory = await root(t);
  const output = execFileSync(process.execPath, [fileURLToPath(new URL('./fixtures/network-pac-env.mjs', import.meta.url)), directory], { encoding: 'utf8', timeout: 10000 });
  assert.deepEqual(JSON.parse(output), { core: true, fetch: true, pacHits: 2, explicitDirect: true, pendingPacClosed: true });
});


test('proxy resolution reports a safe DNS category without leaking addresses',async t=>{
  const dispatcher=createProxyDispatcher(async()=>{throw Object.assign(new Error('sensitive test address'),{code:'ENOTFOUND'});});
  t.after(()=>dispatcher.destroy());
  await assert.rejects(fetch('https://provider.invalid/',{dispatcher}),error=>
    error.cause?.code==='proxy_dns_failed' && !String(error.cause).includes('sensitive'));
});

test('NO_PROXY handles exact domains and IPv4/IPv6 subnets, with bounded system retries', async t => {
  const settings={bypass:['intranet.example','10.8.0.0/16','2001:db8::/32']};
  assert.equal(bypassProxy(new URL('https://doc.intranet.example/'),settings),true);
  assert.equal(bypassProxy(new URL('https://unrelatedintranet.example/'),settings),false);
  assert.equal(bypassProxy(new URL('http://10.8.0.10/'),settings),true);
  assert.equal(bypassProxy(new URL('http://10.9.0.10/'),settings),false);
  assert.equal(bypassProxy(new URL('http://[2001:db8::10]/'),settings),true);
  const directory=await root(t);
  let attempts=0;
  const resolve=createProxyResolver(directory,{env:{},readSystem:async()=>{ attempts++; throw Error('offline'); }});
  for(let i=0;i<3;i++) await assert.rejects(resolve('https://app.example/'), /offline/);
  assert.equal(attempts,1);
});

test('a legacy plaintext proxy is sealed on save and bound to its destination', async t => {
  const directory=await root(t), path=join(directory,'network-proxy.json');
  const config=manual('https://proxy.example:443',{username:'alice',password:'mock-pass'});
  await writeFile(path,JSON.stringify(config));
  assert.equal((await proxySettings(directory)).hasPassword,true);
  await saveProxySettings(directory,{...config,password:''});
  const text=await readFile(path,'utf8');
  assert.ok(!text.includes('mock-pass'));
  assert.equal((await proxySettings(directory)).hasPassword,true);
  await writeFile(path,JSON.stringify({...JSON.parse(text),url:'https://other.example'}));
  await assert.rejects(proxySettings(directory));
});

test('closing proxy owners twice or out of order never restores retired pools', async t => {
  const root1 = await root(t), root2 = await root(t);
  const original = http.globalAgent, previous = networkAgent();
  const first = installNetworkProxy(root1), second = installNetworkProxy(root2);
  try {
    const active = networkAgent();
    await Promise.all([first.close(), first.close()]);
    assert.equal(networkAgent(),active);
    assert.equal(http.globalAgent,active);
    await second.close();
    assert.equal(http.globalAgent,original);
    assert.equal(networkAgent(),previous);
    const restarted = installNetworkProxy(root1);
    await second.close();
    assert.equal(networkAgent(),http.globalAgent);
    await restarted.close();
    assert.equal(http.globalAgent,original);
  } finally { await second.close(); await first.close(); }
});

test('S3 validation and production bootstraps use the proxy without owning its pools', {timeout:30000}, async t => {
  const {createS3Objects} = await import('../services/records/src/s3.mjs');
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const directory = await root(t);
  const requests = [];
  let versioned = false;
  const proxy = http.createServer((req,res) => {
    requests.push(req.url);
    res.setHeader('Content-Type','application/xml');
    res.end('<VersioningConfiguration>' + (versioned ? '<Status>Enabled</Status>' : '') + '</VersioningConfiguration>');
  });
  const port = await listen(t,proxy);
  await saveProxySettings(directory,manual('http://127.0.0.1:' + port));
  const env = {RECORD_DATA_DIR:directory, RECORD_S3_BUCKET:'fixture', RECORD_S3_ENDPOINT:'http://storage.fixture.invalid',
    RECORD_S3_PATH_STYLE:'true', AWS_REGION:'us-east-1', AWS_ACCESS_KEY_ID:'fixture', AWS_SECRET_ACCESS_KEY:'fixture',
    AWS_EC2_METADATA_DISABLED:'true', HOME:directory};
  const restore = new Map(Object.keys(env).map(key=>[key,process.env[key]]));
  const network = installNetworkProxy(directory);
  try {
    Object.assign(process.env,env);
    const destroyed = t.mock.method(networkAgent(),'destroy');
    const adapter = await createS3Objects();
    adapter.close();
    assert.equal(destroyed.mock.callCount(),0);
    versioned = true;
    await assert.rejects(createS3Objects(),{code:'s3_bucket_must_have_versioning_disabled'});
    assert.equal(destroyed.mock.callCount(),0);
    assert.equal(requests.length,2);
  } finally {
    for (const [key,value] of restore) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await network.close();
  }
  for (const target of ['server','worker']) {
    const path = fileURLToPath(new URL('../services/records/src/'+target+'.mjs',import.meta.url));
    await assert.rejects(promisify(execFile)(process.execPath,[path],{env,timeout:10000}), /s3_bucket_must_have_versioning_disabled/);
  }
  assert.equal(requests.length,4);
  for (const url of requests) assert.match(url,/^http:\/\/storage\.fixture\.invalid\/fixture\/?.*versioning/);
});

test('PAC 304 and failed downloads never allocate VMs, changed files and invalidation release them', async t=>{
  const {QuickJS}=await import(pathToFileURL(createRequire(import.meta.resolve('pac-proxy-agent')).resolve('quickjs-wasi')).href);
  const create=t.mock.method(QuickJS,'create');
  const dispose=t.mock.method(QuickJS.prototype,'dispose');
  let now=Date.now(), status=200, hits=0;
  t.mock.method(Date,'now',()=>now);
  const port=await listen(t,http.createServer((req,res)=>res.end('ok')));
  const pacPort=await listen(t,http.createServer((_,res)=>{
    hits++;res.writeHead(status,{'Cache-Control':'no-cache','ETag':'"test"'});
    res.end('function FindProxyForURL(){return "DIRECT";} // '+hits);
  }));
  const dispatcher=createProxyDispatcher(async()=>'pac+http://127.0.0.1:'+pacPort+'/test.pac');
  t.after(()=>dispatcher.destroy());
  const request=async()=>assert.equal(await (await fetch('http://127.0.0.1:'+port+'/',{dispatcher})).text(),'ok');
  await Promise.all(Array.from({length:8},request));
  await request();
  assert.equal(hits,1);
  status=304; now+=16000; await request();
  assert.equal(hits,2);
  assert.equal(create.mock.callCount(),1);
  assert.equal(dispose.mock.callCount(),0);
  status=500; now+=16000; await assert.rejects(request());
  assert.equal(create.mock.callCount(),1);
  status=200;await request();
  assert.equal(create.mock.callCount(),2);
  assert.equal(dispose.mock.callCount(),1);
  dispatcher.invalidate();
  assert.equal(dispose.mock.callCount(),2);
  await request();
  await dispatcher.close();
  assert.equal(create.mock.callCount(),3);
  assert.equal(dispose.mock.callCount(),3);
});
