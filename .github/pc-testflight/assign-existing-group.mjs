import assert from 'node:assert/strict';
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const { storeJwt } = await import(process.env.PACKAGE_UPLOADER_URL);
const filename = process.argv[2];
const publication = JSON.parse(await readFile(filename, 'utf8'));
const appId = publication.appId;
const newId = publication.buildId;
const previousId = '05b42ad1-3b7c-499b-986b-c8f8dd6010e3';
assert.equal(appId, '6838323695');
assert.match(newId, /^[a-f0-9-]{36}$/);
assert.notEqual(newId, previousId);
assert.equal(publication.processingState, 'VALID');
assert.equal(publication.sourceSha, process.env.SOURCE_SHA);
const config = {
  privateKey: process.env.APPLE_API_PRIVATE_KEY,
  keyId: process.env.APPLE_API_KEY_ID,
  issuer: process.env.APPLE_API_ISSUER,
};
async function request(path, method = 'GET', body) {
  const result = await fetch('https://api.appstoreconnect.apple.com' + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(25000),
    headers: {
      Authorization: 'Bearer ' + storeJwt(config),
      ...(body ? {'Content-Type':'application/json'} : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!result.ok) {
    const reason = await result.json().catch(() => ({}));
    const codes = (reason.errors || []).map(error => [error.code, error.detail].filter(Boolean).join(': ')).filter(Boolean).join(', ');
    throw new Error(`Apple ${method} ${path.split('?')[0]} HTTP ${result.status} ${codes}`);
  }
  return result.status === 204 ? null : result.json();
}
async function* resources(path) {
  const expectedPath = path;
  for (let n = 0; path && n < 30; n++) {
    const page = await request(path);
    yield* page.data;
    if (!page.links?.next) return;
    const next = new URL(page.links.next);
    assert.equal(next.origin, 'https://api.appstoreconnect.apple.com');
    assert.equal(next.pathname, expectedPath);
    path = next.pathname + next.search;
  }
  throw new Error('Apple resource list exceeded 30 pages');
}
async function containsBuild(groupId, buildId) {
  for await (const build of resources('/v1/betaGroups/' + groupId + '/builds')) {
    if (build.id === buildId) return true;
  }
  return false;
}
const groups = [];
for await (const group of resources('/v1/apps/' + appId + '/betaGroups')) {
  if (!group.attributes.isInternalGroup) continue;
  assert.match(group.id, /^[a-f0-9-]{36}$/);
  if (await containsBuild(group.id, previousId)) groups.push(group.id);
}
assert.equal(groups.length, 1, 'Expected one existing internal group from the previously verified macOS build');
const [target] = groups;
const current = await request('/v1/builds/' + newId);
assert.equal(current.data.attributes.version, publication.buildVersion);
assert.equal(current.data.attributes.processingState, 'VALID');
assert.equal(current.data.attributes.usesNonExemptEncryption, false, 'Apple has not confirmed the unchanged encryption declaration');
if (!await containsBuild(target, newId)) {
  await request('/v1/betaGroups/' + target + '/relationships/builds', 'POST', {data:[{type:'builds',id:newId}]});
}
let state = '';
for (const attempt of Array.from({length: 36}, (_, i) => i)) {
  const assigned = await containsBuild(target, newId);
  const detail = await request('/v1/builds/' + newId + '/buildBetaDetail');
  state = detail.data.attributes.internalBuildState;
  if (assigned && state === 'IN_BETA_TESTING') {
    const result = {
      sourceSha: publication.sourceSha,
      controllerSha: publication.controllerSha,
      appId, buildId: newId, candidateRunId: process.env.CANDIDATE_RUN_ID,
      platform: 'MAC_OS', version: publication.marketingVersion, build: publication.buildVersion,
      processingState: 'VALID', internalState: state, minimumMacOS: current.data.attributes.minOsVersion,
      existingInternalGroupAssigned: assigned, package: publication.file,
    };
    await writeFile(join(dirname(filename), 'testflight-internal.json'), JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result));
    console.log(`::notice title=Apple TestFlight available::macOS ${result.version} (${result.build}) · ${state} · build ${result.buildId} · SHA-256 ${result.package.sha256}`);
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `macOS ${result.version} (${result.build}) · ${state}\n\nSource \`${result.sourceSha}\`\n\nApple build \`${result.buildId}\`\n\nPackage SHA-256 \`${result.package.sha256}\`\n`);
    process.exit(0);
  }
  if (attempt === 0 || attempt % 6 === 0) console.log(JSON.stringify({assigned, state}));
  await delay(10000);
}
throw new Error('Apple internal availability did not settle: ' + state);
