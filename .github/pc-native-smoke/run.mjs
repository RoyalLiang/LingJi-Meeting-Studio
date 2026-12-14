import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

const [fixtureFile, filename, commit] = process.argv.slice(2);
const dest = resolve(filename);
const root = await mkdtemp(join(tmpdir(), 'lingji-studio-native-'));
const fixture = join(root, 'fixture'), output = join(root, 'native.json');
await mkdir(fixture);
const children = [];
const logs = new Map();
function start(label, program, args, env = process.env) {
  const child = spawn(program, args, {env, stdio: ['ignore','pipe','pipe']});
  logs.set(label, '');
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', data => logs.set(label, (logs.get(label) + data).slice(-14000)));
  child.on('error', error => logs.set(label, logs.get(label) + error.message));
  children.push(child);
  return child;
}
async function waitFor(filename, child, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { return (await readFile(filename, 'utf8')).trim(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Native process quit before writing ' + filename);
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + filename);
}
try {
  const backend = start('fixture', process.execPath, [resolve(fixtureFile), fixture]);
  const api = await waitFor(join(fixture, 'api-url'), backend, 60000);
  const client = start('app', resolve('apps/desktop/src-tauri/target/debug/tts-client'), [], {
    ...process.env, TTS_CLIENT_DATA_DIR:join(root, 'client'), TTS_RECORD_API_URL:api, TTS_CLIENT_PROBE_OUTPUT:output, TTS_CLIENT_PROBE_AUTO_EXIT:'1',
  });
  const receipt = JSON.parse(await waitFor(output, client, 150000));
  receipt.sourceSha = commit;
  receipt.runnerOS = process.env.ImageOS;
  await writeFile(dest, JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify(receipt));
  assert.equal(receipt.status, 'passed');
} catch (error) {
  console.error(error);
  for (const [label, log] of logs) console.error(label + '\n' + log);
  process.exitCode = 1;
} finally {
  for (const child of children.reverse()) if (child.exitCode === null) child.kill('SIGTERM');
}
