import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [nativeReport, packageReport] = process.argv.slice(2);
const {CANDIDATE_RUN_ID:id, CANDIDATE_SHA, SOURCE_SHA, GITHUB_REPOSITORY, GITHUB_TOKEN} = process.env;
const repo = 'https://api.github.com/repos/' + GITHUB_REPOSITORY;
async function api(path) {
  const response = await fetch(repo + path, {
    headers: {Authorization:'Bearer ' + GITHUB_TOKEN, Accept:'application/vnd.github+json'},
    signal: AbortSignal.timeout(25000),
  });
  assert.equal(response.status, 200);
  return response.json();
}
const run = await api('/actions/runs/' + id);
assert.equal(String(run.id), id);
assert.equal(run.head_sha, CANDIDATE_SHA);
assert.equal(run.head_branch, 'codex/studio-macos-candidate-20261217');
assert.equal(run.event, 'push');
assert.equal(run.path,'.github/workflows/preview-release.yml');
assert.equal((await api('/commits/'+CANDIDATE_SHA)).parents[0].sha,SOURCE_SHA);
assert.equal(run.status, 'completed');
assert.equal(run.conclusion, 'success');
assert.equal(run.display_title, 'Candidate macOS Studio TestFlight 2026-12-17 · ' + CANDIDATE_SHA);
const jobs = await api('/actions/runs/' + id + '/attempts/' + run.run_attempt + '/jobs');
const nativeJob = jobs.jobs.find(job => job.name === 'macOS build and native verification');
assert.equal(nativeJob?.conclusion, 'success');
assert.equal(nativeJob.steps.find(step => step.name === 'Native background recording and renderer recovery smoke')?.conclusion, 'success');
assert.equal(nativeJob.steps.find(step => step.name.startsWith('Exercise glass, scroll and responsive columns'))?.conclusion, 'success');
assert.equal(nativeJob.steps.find(step => step.name === 'Build and verify App Store sandbox package')?.conclusion, 'success');
const native = JSON.parse(await readFile(nativeReport,'utf8'));
assert.equal(native.sourceSha, SOURCE_SHA);
assert.equal(native.status, 'passed');
assert.equal(native.nativeShell, 'Tauri / WKWebView');
assert.equal(native.light.standalone, false);
assert.equal(native.light.glass.filter, 'none');
assert.ok(native.light.glass.gradient.includes('linear-gradient'));
assert.equal(native.wide.viewport.width, 1440);
assert.equal(native.wide.sidebar.y, 32);
assert.equal(native.boundaryWide.viewport.width, 1240);
assert.equal(native.boundaryDrawer.viewport.width, 1239);
assert.equal(native.boundaryDrawer.inert, true);
assert.equal(native.drawer.viewport.width, 1024);
assert.deepEqual([native.overview.samples,native.meeting.samples,native.settings.samples],[60,60,60]);
assert.equal(native.opaque.filter,'none');
assert.equal(native.noNativeSelect,true);
const receipt = JSON.parse(await readFile(packageReport,'utf8'));
assert.equal(receipt.sourceSha,SOURCE_SHA);
assert.equal(receipt.controllerSha,CANDIDATE_SHA);
assert.equal(receipt.buildVersion,`${run.run_number}.${run.run_attempt}`);
assert.equal(receipt.sandbox,true);
assert.equal(receipt.nestedSignatures,true);
assert.match(receipt.file.sha256,/^[a-f0-9]{64}$/);
console.log(JSON.stringify({sourceSha:SOURCE_SHA,candidateRunId:id, candidateSha:CANDIDATE_SHA, job:nativeJob.id, version:receipt.marketingVersion,build:receipt.buildVersion,file:receipt.file}));
