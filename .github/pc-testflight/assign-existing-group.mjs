import assert from 'node:assert/strict';
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const { storeJwt } = await import(process.env.PACKAGE_UPLOADER_URL);
const filename = process.argv[2];
const publication = JSON.parse(await readFile(filename, 'utf8'));
const appId = publication.appId;
const newId = publication.buildId;
const previousId = '61980cb6-5932-4fc3-ae0b-79462fd97d4e';
assert.match(appId, /^\d+$/);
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
    const codes = (reason.errors || []).map(error => error.code).filter(Boolean).join(', ');
    throw new Error(`Apple ${method} ${path.split('?')[0]} HTTP ${result.status} ${codes}`);
  }
  return result.status === 204 ? null : result.json();
}
async function internalGroups(buildId) {
  const query = new URLSearchParams({
    'filter[app]': appId, 'filter[builds]': buildId, 'filter[isInternalGroup]': 'true', limit: '200',
  });
  const response = await request('/v1/betaGroups?' + query);
  assert.ok(!response.links?.next, 'Cannot independently identify the previous internal group');
  return response.data.filter(group => group.attributes.isInternalGroup);
}
const groups = await internalGroups(previousId);
assert.equal(groups.length, 1, 'Expected one existing internal group from the previously verified macOS build');
const target = groups[0].id;
assert.match(target, /^[a-f0-9-]{36}$/);
const current = await request('/v1/builds/' + newId);
assert.equal(current.data.attributes.version, publication.buildVersion);
assert.equal(current.data.attributes.processingState, 'VALID');
assert.equal(current.data.attributes.usesNonExemptEncryption, false, 'Apple has not confirmed the unchanged encryption declaration');
if (!(await internalGroups(newId)).some(group => group.id === target)) {
  await request('/v1/betaGroups/' + target + '/relationships/builds', 'POST', {data:[{type:'builds',id:newId}]});
}
let state = '';
for (const attempt of Array.from({length: 36}, (_, i) => i)) {
  const assigned = (await internalGroups(newId)).some(group => group.id === target);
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
