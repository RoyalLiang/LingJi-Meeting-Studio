import http from 'node:http';
import { createSecretStore } from './integrations/secret-store.mjs';
import https from 'node:https';
import dns from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { ProxyAgent } from 'proxy-agent';
import { Agent, Dispatcher, ProxyAgent as ForwardProxyAgent, buildConnector, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { DomainError, requireThat } from '../../../packages/records/src/record.mjs';

// pac-proxy-agent 9 starts QuickJS and the download together. A 304, stalled
// download or failure can strand the new VM. Only compile after a changed
// document arrives. A retiring resolver may still be running asynchronous DNS.
const managedPac = new WeakSet();
function managePac(agent) {
  if (managedPac.has(agent)) return;
  managedPac.add(agent);
  const destroy = agent.destroy.bind(agent);
  let current, pending, expires = 0, closed = false;
  function retire(entry) {
    if (!entry) return;
    entry.retired = true;
    if (!entry.readers) entry.vm.dispose();
  }
  async function refresh() {
    let source;
    try { source = await agent.loadPacFile(); }
    catch (error) {
      if (current && error.code === 'ENOTMODIFIED') return;
      throw error;
    }
    if (closed) throw new Error('proxy_closed');
    if (source === current?.source) return;
    // Use the dependency's own compiler and sandbox without re-fetching.
    const compiler = new agent.constructor(agent.uri, agent.opts);
    compiler.loadPacFile = async () => source;
    try {
      const resolve = await compiler.getResolver();
      if (closed) throw new Error('proxy_closed');
      retire(current);
      current = {source, resolve, vm:compiler.qjs, readers:0};
    } catch (error) { compiler.qjs?.dispose(); throw error; }
  }
  agent.getResolver = async () => {
    if (closed) throw new Error('proxy_closed');
    if (!current || Date.now() >= expires) {
      pending ??= refresh().then(() => { expires = Date.now() + 15000; }).finally(() => { pending = undefined; });
      await pending;
    }
    return async (...args) => {
      if (closed) throw new Error('proxy_closed');
      const entry = current;
      entry.readers++;
      try { return await entry.resolve(...args); }
      finally { if (--entry.readers === 0 && entry.retired) entry.vm.dispose(); }
    };
  };
  agent.destroy = () => {
    if (closed) return;
    closed = true;
    retire(current);
    current = undefined;
    destroy();
  };
}

class ApplicationProxyAgent extends ProxyAgent {
  // Node clones globalAgent.constructor for agent:false; that clone must stay direct.
  constructor(options = {}) { super({ getProxyForUrl: () => '', ...options }); }
  async connect(request, options) {
    let route = await super.connect(request, options);
    if (this.retired) { this.cache.clear(); throw new Error('proxy_closed'); }
    if (typeof route.loadPacFile === 'function') {
      // Concurrent first connections can each construct an agent before
      // proxy-agent's lazy import resolves. Use only the surviving cache entry.
      route = [...this.cache.values()].find(item => item.uri?.href === route.uri.href);
      if (!route) throw new Error('proxy_closed');
      managePac(route);
    }
    // HTTP proxy agents rewrite queued origin-form headers only when opening
    // a socket. Reuse on this path can omit both the proxy URL and credentials.
    if (typeof route.setRequestProps === 'function') route.keepAlive = false;
    return route;
  }
  // ProxyAgent delegates direct sockets to separate pools that its destroy() leaves open.
  destroy() { this.retired = true; this.cache.clear(); super.destroy(); this.httpAgent.destroy(); this.httpsAgent.destroy(); }
}

const execute = promisify(execFile);
const defaults = { mode: 'system', url: '', username: '', password: '' };
const file = root => join(root, 'network-proxy.json');
const scope = value => JSON.stringify(['network-proxy',value.url,value.username]);
const resetPools = new Map();
const addressHost = host => isIP(host) === 6 ? '[' + host + ']' : host;
export function publicAddress(value) {
  if(isIP(value)===4){const [a,b,c]=value.split('.').map(Number);return a>0&&a<224&&a!==10&&a!==127&&!(a===100&&b>=64&&b<=127)&&!(a===169&&b===254)&&!(a===172&&b>=16&&b<=31)&&!(a===192&&(b===168||b===0||b===88&&c===99))&&!(a===198&&(b===18||b===19||b===51&&c===100))&&!(a===203&&b===0&&c===113);}
  if(isIP(value)===6){const [a,b]=value.toLowerCase().split(':');return /^[23][0-9a-f]{3}$/.test(a)&&a!=='2002'&&!(a==='2001'&&(parseInt(b||'0',16)<0x200||parseInt(b||'0',16)===0xdb8));}
  return false;
}
const localAddresses = new BlockList();
localAddresses.addSubnet('127.0.0.0', 8, 'ipv4');
localAddresses.addAddress('::1', 'ipv6');
const loopback = host => { const address = host.replace(/^\[|\]$/g, ''); const family = isIP(address); return address === 'localhost' || address.endsWith('.localhost') || Boolean(family && localAddresses.check(address, family === 4 ? 'ipv4' : 'ipv6')); };
const publicSettings = ({ password, ...value }) => ({ ...value, hasPassword: Boolean(password) });
const command = async (binary, args) => (await execute(binary, args, { timeout: 4000, maxBuffer: 128 * 1024, windowsHide: true })).stdout;

export async function readProxySettings(root) {
  let json;
  try { json = await readFile(file(root), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return { ...defaults }; throw error; }
  const value = { ...defaults, ...JSON.parse(json) };
  if (typeof value.password !== 'string') {
    requireThat(typeof value.password?.sealed === 'string','invalid_proxy_config',500);
    value.password = (await createSecretStore(root,{create:false})).open(scope(value), value.password.sealed);
    requireThat(typeof value.password === 'string','invalid_proxy_config',500);
  }
  return value;
}
export async function proxySettings(root) { return publicSettings(await readProxySettings(root)); }

let activeAgent;
export const networkAgent = () => activeAgent;
const saves = new Map();
const settingReads = new Map();
export async function saveProxySettings(root, input) {
  const previous = saves.get(root) || Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    requireThat(input && typeof input === 'object' && !Array.isArray(input), 'invalid_proxy_config', 400);
    requireThat(input.clearPassword === undefined || typeof input.clearPassword === 'boolean', 'invalid_proxy_config', 400);
    requireThat(['system', 'manual', 'direct'].includes(input.mode), 'invalid_proxy_config', 400);
    for (const key of ['url', 'username', 'password']) requireThat(typeof input[key] === 'string' && input[key].length <= 2048 && !/[\r\n\0]/.test(input[key]), 'invalid_proxy_config', 400);
    const current = await readProxySettings(root);
    const next = { mode: input.mode, url: input.url.trim(), username: input.username.trim(), password: input.clearPassword ? '' : input.password };
    if (next.url) {
      let address; try { address = new URL(next.url); } catch { throw new DomainError('invalid_proxy_url', 400); }
      requireThat(['http:', 'https:', 'socks5:', 'socks5h:'].includes(address.protocol) && address.hostname && !address.username && !address.password && !address.search && !address.hash && ['/', ''].includes(address.pathname), 'invalid_proxy_url', 400);
      requireThat(!address.protocol.startsWith('socks') || address.port, 'invalid_proxy_url', 400);
      next.url = address.href;
    }
    requireThat(next.mode !== 'manual' || next.url, 'invalid_proxy_url', 400);
    if (!next.password && !input.clearPassword && next.url && current.url && next.username === current.username) {
      // Legacy URLs need not include the default slash and may specify the default port.
      try { if (new URL(current.url).href === next.url) next.password = current.password; }
      catch { /* Never reuse credentials from an invalid legacy destination. */ }
    }
    const temporary = file(root) + '.' + randomUUID();
    const password = next.password ? {sealed:(await createSecretStore(root)).seal(scope(next),next.password)} : '';
    try {
      await writeFile(temporary, JSON.stringify({...next,password}) + '\n', { mode: 0o600, flag: 'wx' });
      await rename(temporary, file(root)); settingReads.delete(root);
      for (const invalidate of resetPools.get(root) || []) invalidate();
    }
    finally { await rm(temporary, { force: true }); }
    return publicSettings(next);
  });
  saves.set(root, operation);
  try { return await operation; } finally { if (saves.get(root) === operation) saves.delete(root); }
}

export function parseMacProxy(text) {
  const value = key => new RegExp(`^\\s*${key}\\s*:\\s*(.*?)\\s*$`, 'm').exec(text)?.[1];
  const address = (prefix, scheme) => value(prefix + 'Enable') === '1' && value(prefix + 'Proxy') && value(prefix + 'Port') ? `${scheme}://${addressHost(value(prefix + 'Proxy'))}:${value(prefix + 'Port')}` : '';
  return { http: address('HTTP', 'http'), https: address('HTTPS', 'http'), all: address('SOCKS', 'socks5h'), pac: value('ProxyAutoConfigEnable') === '1' ? value('ProxyAutoConfigURLString') : '', bypass: /ExceptionsList\s*:\s*<array>\s*{([^}]+)}/.exec(text)?.[1].split('\n').flatMap(line => /^\s*\d+\s*:\s*(.+?)\s*$/.exec(line)?.[1] || []) || [], local: value('ExcludeSimpleHostnames') === '1', autodiscovery: value('ProxyAutoDiscoveryEnable') === '1' };
}
export function parseWindowsProxy(value) {
  const result = { bypass: String(value.ProxyOverride || '').split(';'), local: String(value.ProxyOverride || '').includes('<local>'), pac: value.AutoConfigURL || '' };
  if (!value.ProxyEnable || !value.ProxyServer) return result;
  const address = (text, socks = false) => text.includes('://') ? text : `${socks ? 'socks5h' : 'http'}://${text}`;
  if (!value.ProxyServer.includes('=')) result.http = result.https = address(value.ProxyServer);
  else for (const item of value.ProxyServer.split(';')) { const [scheme, target] = item.trim().split('='); if (target && ['http', 'https', 'socks'].includes(scheme)) result[scheme === 'socks' ? 'all' : scheme] = address(target, scheme === 'socks'); }
  return result;
}
export function parseLinuxProxy(text) {
  const value = (schema, key) => new RegExp(`^${schema.replaceAll('.', '\\.')} ${key} (.+)$`, 'm').exec(text)?.[1];
  const unquote = text => text?.replace(/^'(.*)'$/, '$1') || '';
  const mode = unquote(value('org.gnome.system.proxy', 'mode'));
  if (mode === 'none') return {};
  if (mode === 'auto') return { pac: unquote(value('org.gnome.system.proxy', 'autoconfig-url')) };
  const result = { bypass: [...(value('org.gnome.system.proxy', 'ignore-hosts') || '').matchAll(/'([^']+)'/g)].map(match => match[1]) };
  for (const scheme of ['http', 'https', 'socks']) {
    const host = unquote(value(`org.gnome.system.proxy.${scheme}`, 'host')), port = value(`org.gnome.system.proxy.${scheme}`, 'port');
    if (host && /^\d+$/.test(port) && Number(port) > 0) result[scheme === 'socks' ? 'all' : scheme] = `${scheme === 'socks' ? 'socks5h' : 'http'}://${addressHost(host)}:${port}`;
  }
  if (value('org.gnome.system.proxy', 'use-same-proxy') === 'true') result.https = result.http;
  return result;
}
// shortcut: WPAD and non-GNOME desktop discovery require native resolvers; use a manual address there.
async function systemProxy(env) {
  const inherited = { http: env.http_proxy || env.HTTP_PROXY, https: env.https_proxy || env.HTTPS_PROXY, all: env.all_proxy || env.ALL_PROXY, bypass: (env.no_proxy || env.NO_PROXY || '').split(',') };
  if (inherited.http || inherited.https || inherited.all) return inherited;
  try {
    if (process.platform === 'darwin') return parseMacProxy(await command('/usr/sbin/scutil', ['--proxy']));
    if (process.platform === 'win32') return parseWindowsProxy(JSON.parse(await command(join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', "Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' | Select-Object ProxyEnable,ProxyServer,ProxyOverride,AutoConfigURL | ConvertTo-Json -Compress"])));
    if (process.platform === 'linux') return parseLinuxProxy(await command('gsettings', ['list-recursively', 'org.gnome.system.proxy']));
  } catch (error) { if (process.platform !== 'linux' || !['ENOENT', 1].includes(error.code)) throw new DomainError('system_proxy_unavailable', 503); }
  return {};
}
export function bypassProxy(url, settings) {
  if (loopback(url.hostname)) return true;
  const name=url.hostname.replace(/^\[|\]$/g,'').toLowerCase();
  if (settings.local && !isIP(name) && !url.hostname.includes('.')) return true;
  return (settings.bypass || []).some(value => {
    let host = value.trim().toLowerCase();
    if (!host || host === '<local>') return false;
    if (host === '*') return true;
    if (host === url.host.toLowerCase() || host === url.hostname.toLowerCase()) return true;
    if (host.includes('/')) {
      const [ip,prefix,extra]=host.split('/');
      if (extra!==undefined || !isIP(ip) || !isIP(name) || !/^\d+$/.test(prefix) || +prefix > (isIP(ip)===4 ? 32 : 128)) return false;
      const cidr=new BlockList();
      cidr.addSubnet(ip,+prefix,isIP(ip)===4?'ipv4':'ipv6');
      return cidr.check(name,isIP(name)===4?'ipv4':'ipv6');
    }
    if (isIP(name)) return name === host;
    host=host.replace(/^(?:\*)?\./,'');
    return name===host || name.endsWith('.'+host);
  });
}

export function createProxyResolver(root, { env = process.env, readSystem = () => systemProxy(env) } = {}) {
  let system, expires = 0, pendingSystem, systemError;
  return async value => {
    const url = new URL(value);
    if (loopback(url.hostname)) return '';
    let entry = settingReads.get(root);
    if (!entry || Date.now() >= entry.expires) {
      entry = { expires: Date.now() + 1000, value: readProxySettings(root) };
      if (settingReads.size >= 16) settingReads.delete(settingReads.keys().next().value);
      settingReads.set(root, entry);
    }
    const settings = await entry.value;
    if (settings.mode === 'direct') return '';
    if (settings.mode === 'manual') {
      const proxy = new URL(settings.url);
      if (proxy.protocol === 'socks5:') proxy.protocol = 'socks5h:';
      proxy.username = settings.username; proxy.password = settings.password;
      return proxy.href;
    }
    if (Date.now() >= expires) {
      pendingSystem ||= Promise.resolve().then(readSystem).then(result => {
        system=result; systemError=undefined; expires=Date.now()+15000;
      }, error => { systemError=error; expires=Date.now()+5000; }).finally(() => { pendingSystem=undefined; });
      await pendingSystem;
    }
    if (systemError) throw systemError;
    if (bypassProxy(url, system)) return '';
    if (system.pac) { const pac = new URL(system.pac); requireThat(['http:', 'https:', 'file:'].includes(pac.protocol), 'system_proxy_unavailable', 503); return 'pac+' + pac.href; }
    const proxy = system[url.protocol === 'https:' || url.protocol === 'wss:' ? 'https' : 'http'] || system.all || '';
    requireThat(proxy || !system.autodiscovery, 'system_proxy_autodiscovery_unsupported', 503);
    return proxy && !proxy.includes('://') ? 'http://' + proxy : proxy;
  };
}

function proxyFailure(error) {
  const code=error?.code;
  const reasons={
    ENOTFOUND:'proxy_dns_failed',EAI_AGAIN:'proxy_dns_failed',
    ETIMEDOUT:'proxy_timeout',UND_ERR_CONNECT_TIMEOUT:'proxy_timeout',ABORT_ERR:'proxy_timeout',
    CERT_HAS_EXPIRED:'proxy_tls_failed',DEPTH_ZERO_SELF_SIGNED_CERT:'proxy_tls_failed',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE:'proxy_tls_failed',ERR_TLS_CERT_ALTNAME_INVALID:'proxy_tls_failed',
    ECONNREFUSED:'proxy_connection_refused',ECONNRESET:'proxy_connection_reset',
    proxy_authentication_required:'proxy_authentication_required',system_proxy_unavailable:'system_proxy_unavailable',
    system_proxy_autodiscovery_unsupported:'system_proxy_autodiscovery_unsupported',
  };
  return new DomainError(Object.hasOwn(reasons,code)?reasons[code]:'proxy_connection_failed',502);
}
// Always select the CONNECT agent; native updater tunnels carry their own TLS.
async function tunnel(agent, target, secureEndpoint, routes, native = false) {
  const url = new URL(target), req = new EventEmitter();
  let raw;
  req.destroy = () => raw?.destroy();
  req.on('proxy', ({socket}) => { raw=socket; });
  req.path = url.pathname + url.search;
  req.getHeader = name => name === 'host' ? url.host : undefined;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const options = { host, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)), servername: isIP(host) ? undefined : host, secureEndpoint };
  const selected = routes===undefined ? await agent.connect(req, { ...options, secureEndpoint: true }) : null;
  if (routes!==undefined || selected.getResolver) {
    const result = routes ?? String(await (await selected.getResolver())(url.href));
    for (const entry of result.split(';')) {
      const [kind, address] = entry.trim().split(/\s+/);
      const route = kind === 'DIRECT' ? '' : ({ PROXY: 'http', HTTP: 'http', HTTPS: 'https', SOCKS: 'socks5h', SOCKS5: 'socks5h', SOCKS4: 'socks4a' })[kind];
      if (route === undefined) continue;
      const next = new ApplicationProxyAgent({ agent: false, getProxyForUrl: () => route ? `${route}://${address}` : '' });
      try { const socket = await tunnel(next, target, secureEndpoint, undefined, native); socket.once('close', () => next.destroy()); return socket; } catch { next.destroy(); /* PAC explicitly defines failover order. */ }
    }
    throw new Error('proxy_connection_failed');
  }
  if (selected.connect) {
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 15000);
    const connection = new selected.constructor(selected.proxyUrl || selected.proxy.href, { signal: controller.signal, timeout: 15000 });
    let rejected = 0;
    req.on('proxyConnect', response => { if (response.statusCode !== 200) rejected = response.statusCode; });
    try {
      const socket = await connection.connect(req, options);
      if (rejected) { socket.destroy(); throw new DomainError(rejected===407?'proxy_authentication_required':'proxy_connection_failed',502); }
      raw?.setTimeout(0); socket.setTimeout(0); socket.once('close', () => connection.destroy());
      return socket;
    } catch (error) { connection.destroy(); throw error; }
    finally { clearTimeout(timeout); }
  }
  // Proxy routes resolve the name at their configured gateway. On a direct
  // native connection pin a checked address instead of resolving twice.
  const hostname = options.host;
  let lookup;
  if (native) {
    const addresses = await dns.lookup(hostname, { all: true });
    requireThat(addresses.length && addresses.every(item => publicAddress(item.address)), 'invalid_proxy_target', 400);
    lookup = (_name, options, done) => {
      if (options.all) done(null, addresses);
      else done(null, addresses[0].address, addresses[0].family);
    };
  }
  return new Promise((resolve, reject) => buildConnector(lookup ? {lookup, autoSelectFamily:true} : {})({ hostname, port: String(options.port), protocol: secureEndpoint ? 'https:' : 'http:', servername: options.servername }, (error, socket) => error ? reject(error) : resolve(socket)));
}

export function createProxyDispatcher(resolveProxy) {
  // An owned DIRECT agent also closes unfinished PAC downloads during shutdown.
  const directAgent = new ApplicationProxyAgent({ getProxyForUrl: () => '' });
  const agents = new Map();
  let pacAgent, pacUrl, revision = 0;
  async function evaluatePac(proxy,target) {
    if (!pacAgent || pacUrl!==proxy) {
      pacAgent?.destroy();
      pacUrl=proxy;
      pacAgent=new ApplicationProxyAgent({agent:directAgent,getProxyForUrl:()=>proxy});
    }
    const url = new URL(target);
    const route = await pacAgent.connect({path:url.pathname+url.search, getHeader:name=>name==='host'?url.host:undefined},{secureEndpoint:true});
    return String(await (await route.getResolver())(target));
  }
  function detachRoutes() {
    revision++;
    const entries = [...agents.values()];
    agents.clear();
    // A closed dispatcher can remain referenced by its owner. Release the last
    // compiled PAC and route pools without touching a VM during evaluation.
    pacAgent?.destroy();
    pacAgent = pacUrl = undefined;
    return entries;
  }
  let closed = false;
  const sockets = new Set();
  let shutdown, aborted = false;
  function stop(abort, error) {
    if (abort) {
      // undici removes pools from its registry as soon as close() starts.
      // Keep an explicit way to interrupt a hung response during shutdown.
      aborted = true;
      for (const socket of sockets) socket.destroy();
    }
    if (shutdown) return shutdown;
    closed = true;
    const entries = detachRoutes();
    directAgent.destroy();
    shutdown = Promise.all(entries.map(async ({agent, routing}) => {
      try { await (abort ? agent.destroy(error) : agent.close()); }
      finally { routing.destroy(); }
    })).then(() => {});
    return shutdown;
  }
  return new class extends Dispatcher {
    dispatch(options, handler) {
      const target = new URL(options.path, options.origin).href;
      const version=revision;
      Promise.resolve(resolveProxy(target)).then(async proxy => {
        if (closed || version!==revision) throw new Error('proxy_closed');
        // PAC must see the full path, while sockets may be reused for equal routes.
        const routes=proxy.startsWith('pac+')?await evaluatePac(proxy,target):undefined;
        if (closed || version!==revision) throw new Error('proxy_closed');
        // Plain HTTP via an HTTP gateway uses absolute-form requests. TLS,
        // native tunnels, SOCKS and ordered PAC fallback retain their routing.
        const forward = target.startsWith('http:') && proxy.startsWith('http://');
        const key = JSON.stringify([proxy,routes,forward]);
        let entry = agents.get(key);
        if (!entry) {
          const routing = new ApplicationProxyAgent({ agent: directAgent, getProxyForUrl: () => proxy });
          const agent = forward ? new ForwardProxyAgent({uri:proxy, proxyTunnel:false}) : new Agent({ connect: (options, callback) => {
            const origin = `${options.protocol}//${options.hostname.includes(':') ? `[${options.hostname}]` : options.hostname}:${options.port}`;
            tunnel(routing, origin, options.protocol === 'https:', routes).then(socket => {
              if (aborted) {
                socket.destroy();
                callback(new Error('proxy_closed'), null);
                return;
              }
              sockets.add(socket);
              socket.once('close', () => sockets.delete(socket));
              callback(null, socket);
            }, error => callback(proxyFailure(error), null));
          } });
          if (agents.size >= 8) { const [oldKey, old] = agents.entries().next().value; agents.delete(oldKey); void old.agent.close().finally(() => old.routing.destroy()).catch(() => {}); }
          entry = { agent, routing };
          agents.set(key, entry);
        }
        entry.agent.dispatch(options, handler);
      }).catch(error => {
        const failure = proxyFailure(error);
        if (handler.onResponseError) handler.onResponseError(null, failure);
        else handler.onError(failure);
      });
      return true;
    }
    invalidate() {
      for (const {agent,routing} of detachRoutes()) void agent.close().finally(()=>routing.destroy()).catch(()=>{});
    }
    close() { return stop(false); }
    destroy(error) { return stop(true, error); }
  }();
}

const installations = [];
export function installNetworkProxy(root = resolve(process.env.RECORD_DATA_DIR || '.data/records')) {
  const directAgent = new ApplicationProxyAgent({ getProxyForUrl: () => '' });
  const resolveProxy = createProxyResolver(root), agent = new ApplicationProxyAgent({ agent: directAgent, getProxyForUrl: resolveProxy, keepAlive: true });
  const previous = { http: http.globalAgent, https: https.globalAgent, dispatcher: getGlobalDispatcher() };
  const dispatcher = createProxyDispatcher(resolveProxy);
  previous.agent = activeAgent;
  installations.push(previous);
  let closing;
  const invalidate=()=>{ agent.cache.clear(); dispatcher.invalidate(); };
  if(!resetPools.has(root))resetPools.set(root,new Set());
  resetPools.get(root).add(invalidate);
  activeAgent = agent;
  http.globalAgent = https.globalAgent = agent;
  setGlobalDispatcher(dispatcher);
  return {
    close() {
      if (closing) return closing;
      const listeners=resetPools.get(root);
      listeners?.delete(invalidate);
      if (!listeners?.size) resetPools.delete(root);
      const index = installations.indexOf(previous);
      const next = installations[index + 1];
      installations.splice(index, 1);
      // If an older owner closes first, its successor must restore the
      // original agents, never the retired pools.
      if (next) Object.assign(next, previous);
      else {
        activeAgent = previous.agent;
        http.globalAgent = previous.http;
        https.globalAgent = previous.https;
        setGlobalDispatcher(previous.dispatcher);
      }
      directAgent.destroy();
      agent.destroy();
      closing = dispatcher.destroy();
      return closing;
    },
    attachNativeTunnel(server, secret) {
      const expected = Buffer.from('Basic ' + Buffer.from('lingji:' + secret).toString('base64'));
      const sockets = new Set();
      const connect = async (request, socket, head) => {
        const authorization = Buffer.from(request.headers['proxy-authorization'] || '');
        if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) { socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n'); return; }
        sockets.add(socket); socket.once('close', () => sockets.delete(socket)); socket.on('error', () => {});
        socket.setTimeout(20000, () => socket.destroy());
        try {
          const target = new URL('https://' + request.url);
          requireThat(!loopback(target.hostname) && !isIP(target.hostname.replace(/^\[|\]$/g,'')) && target.hostname.includes('.') &&
            !target.hostname.endsWith('.local') && Number(target.port || 443) > 0 && !target.username && !target.password && request.url === target.host + (target.port ? '' : ':443'), 'invalid_proxy_target', 400);
          const upstream = await tunnel(agent, target.href, false, undefined, true);
          if (socket.destroyed) { upstream.destroy(); return; }
          sockets.add(upstream); upstream.once('close', () => sockets.delete(upstream)); upstream.on('error', () => socket.destroy());
          socket.once('close', () => upstream.destroy()); socket.setTimeout(0);
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) upstream.write(head);
          socket.pipe(upstream).pipe(socket);
        } catch { socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); }
      };
      server.on('connect', connect);
      return () => { server.off('connect', connect); for (const socket of sockets) socket.destroy(); };
    }
  };
}
