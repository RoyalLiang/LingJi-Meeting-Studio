import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, symlink, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

for (const [useKeychain,native] of [[false,false],[true,false],[false,true],[true,true]]) test(`desktop backend starts through a directory alias and stops on parent EOF (system key ${useKeychain}, private pipe ${native})`, { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'lingji-entry-'));
  const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const alias = join(root, 'installed app');
  let child;
  try {
    await symlink(source, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const data = join(root, 'data');
    const key = useKeychain ? randomBytes(32) : undefined;
    const identity = randomBytes(16);
    child = spawn(process.execPath, [join(alias, 'services/records/src/desktop-backend.mjs'), data], {
      env: { ...process.env, RECORD_LEARNING_ENABLED: 'false', RECORD_INTEGRATIONS_KEY_FILE: '', LINGJI_NATIVE_INPUT: native ? '1' : '', LINGJI_DESKTOP_KEY_INPUT: key ? '1' : '' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (native) {
      child.stdin.write(identity.subarray(0,6));
      child.stdin.write(identity.subarray(6));
    }
    if (key) {
      child.stdin.write(key.subarray(0, 10));
      child.stdin.write(key.subarray(10));
    }
    let stderr = '';
    child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-2000); });
    const stopped = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code)); });
    const handshake = await new Promise((resolve, reject) => {
      let output = '';
      // Match the native client's 15-second backend-ready deadline.
      const timer = setTimeout(() => reject(new Error('backend handshake timeout: ' + stderr)), 15000);
      child.stdout.on('data', bytes => {
        output += bytes;
        if (!output.includes('\n')) return;
        clearTimeout(timer);
        try { resolve(JSON.parse(output.split('\n')[0])); } catch (error) { reject(error); }
      });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`backend exited before handshake (${code}): ${stderr}`)); });
    });
    assert.equal(handshake.protocol, 1);
    const bootstrap=await (await fetch(handshake.url+'/api/bootstrap',{headers:{Cookie:handshake.cookie.split(';')[0]}})).json();
    assert.equal(bootstrap.nativeAudioTransport,native?'native-file-v1':null);
    assert.ok(!JSON.stringify([bootstrap,handshake]).includes(identity.toString('hex')));
    assert.equal(new URL(handshake.url).hostname, '127.0.0.1');
    assert.equal((await fetch(handshake.url + '/api/health')).status, 200);
    assert.equal(JSON.parse(await readFile(join(data, 'runtime-state.json'), 'utf8')).url, handshake.url);
    if (key) {
      const headers = { Cookie: handshake.cookie.split(';')[0], Origin: handshake.url };
      const { csrf } = await (await fetch(handshake.url + '/api/bootstrap', { headers })).json();
      const secret = 'test-' + randomBytes(16).toString('hex');
      const saved = await fetch(handshake.url + '/api/settings/providers', {
        method: 'PUT', headers: { ...headers, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' },
        body: JSON.stringify({ LLM_API_KEY: secret }),
      });
      assert.equal(saved.status, 200);
      assert.equal(await readFile(join(data, 'integrations.key-id'), 'utf8'), createHash('sha256').update(key).digest('hex'));
      await assert.rejects(readFile(join(data, 'integrations.key')), {code:'ENOENT'});
      assert.ok(!(await readFile(join(data, 'providers.json'), 'utf8')).includes(secret));
    }
    child.stdin.end();
    assert.equal(await stopped, 0);
    await assert.rejects(fetch(handshake.url + '/api/health'));
  } finally {
    if (child && child.exitCode == null) { child.kill(); await new Promise(resolve => child.once('exit', resolve)); }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('installer resource hashes follow packaged bytes with safe deterministic destinations', async () => {
  const {mkdtemp,mkdir,writeFile,readFile,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');const {join}=await import('node:path');
  const {writeResourceHashes}=await import('../scripts/prepare-installer-theme.mjs');
  const root=await mkdtemp(join(tmpdir(),'lingji-resource-hashes-'));
  try {
    await mkdir(join(root,'resources/client-backend/local-asr'),{recursive:true});
    await writeFile(join(root,'resources/client-backend/local-asr/model.bin'),'abc');
    const output=join(root,'generated/hashes.nsh');
    assert.equal(await writeResourceHashes(join(root,'resources'),output),1);
    const original=await readFile(output,'utf8');
    assert.ok(original.includes('client-backend\\local-asr\\model.bin'));
    assert.ok(original.includes('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'));
    await writeResourceHashes(join(root,'resources'),output);assert.equal(await readFile(output,'utf8'),original);
    await writeFile(join(root,'resources/client-backend/local-asr/model.bin'),'changed');
    await writeResourceHashes(join(root,'resources'),output);assert.notEqual(await readFile(output,'utf8'),original);
    await writeFile(join(root,'resources/client-backend/$unsafe'),'bad');
    await assert.rejects(writeResourceHashes(join(root,'resources'),output),/Unsafe installer resource path/);
  } finally {await rm(root,{recursive:true,force:true});}
});


test('startup diagnostics locate SQLite failures without logging query text or secrets',async()=>{
  const {startupDiagnostic}=await import('../services/records/src/desktop-backend.mjs');
  const error=Object.assign(new Error('no such column: synthetic-private-token'),{code:'ERR_SQLITE_ERROR',errcode:1,errstr:'SQL logic error',startupStage:'repository',stack:'Error: synthetic-private-token\n    at createRepository (file:///Users/private-person/app/repository.mjs:75:8)'});
  const report=startupDiagnostic(error);assert.equal(report.stage,'repository');assert.equal(report.sqlite.category,'no such column');assert.deepEqual(report.frames,['repository.mjs:75:8']);assert.doesNotMatch(JSON.stringify(report),/synthetic-private-token|private-person/);
});
