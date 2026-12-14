import { spawn } from "node:child_process";
import { mkdir, writeFile, open, rm, readdir, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID, createHash } from "node:crypto";
import {
  queueLearningReview,
  learningFingerprint,
  learningServiceTarget,
  validLearningServiceTarget,
} from "../../../packages/records/src/learning.mjs";
import { emit, requireThat } from "../../../packages/records/src/record.mjs";
import {
  loadReviewRound,
  forgetReviewRecord,
  forgetLearningScratch,
  trainingPlan,
  readJson,
  readLines,
  roundDirectory,
} from "../../../scripts/alpha-learning/review-store.mjs";
import { retryLearningCleanup, learningSourceDigest } from "../../../scripts/alpha-learning/run.mjs";
import { learningServiceFor } from './learning-service.mjs';
import { readConfig } from './config.mjs';
const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
export const learningWorkspace = (repo, id) => {
  requireThat(/^[a-f0-9-]{36}$/.test(id), "invalid_record_id", 400);
  return join(repo.root, "learning", id);
};
const ownerKey = (owner) => createHash("sha256").update(owner).digest("hex");
export const trainingStateId = (owner) =>
  "learning-training:" + ownerKey(owner);
export const trainingWorkspace = (repo, owner) =>
  join(repo.root, "learning-training", ownerKey(owner));
const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const meetingFold = (id) => {
  const n = parseInt(hash(id).slice(0, 8), 16) % 10;
  return n < 8 ? "train" : n === 8 ? "dev" : "test";
};
const current = (record, fingerprint) =>
  record &&
  !record.deleted &&
  Date.parse(record.deleteAt) > Date.now() &&
  record.capture === "completed" &&
  record.chunks.every((chunk) => chunk.state === "done") &&
  record.sources.every((source) => source.watermark === source.lastSequence) &&
  learningFingerprint(record) === fingerprint;
async function writeJson(path, value) {
  await writeFile(path, JSON.stringify(value) + "\n", { mode: 0o600 });
}
async function writeLines(path, rows) {
  await writeFile(
    path,
    rows.map((row) => JSON.stringify(row) + "\n").join(""),
    { mode: 0o600 },
  );
}
export async function purgeLearningRecord(repo,record) {
  if(!repo.root||!record.owner)return;
  const latest=await repo.get(record.id);
  if(!latest || latest.kind!=='record' || latest.owner!==record.owner ||
    (!latest.deleted && !(Date.parse(latest.deleteAt)<=Date.now())))return;
  const id=trainingStateId(record.owner),state=await repo.get(id);
  const workspace=trainingWorkspace(repo,record.owner);
  const canPurgeTraining=state?.owner===record.owner&&state.kind==="learning-training";
  const affected=row=>row?.records?.some(source=>source.id===record.id);
  // Revoke an affected approval before any fallible filesystem work.
  if(canPurgeTraining&&(affected(state)||state.history?.some(affected)))
    await repo.change(id,current=>{
      if(affected(current)||current.history?.some(item=>affected(item)&&item.round===current.parent)){
        if(["running","queued"].includes(current.status)){
          current.status="stale";delete current.fence;delete current.lease;
        }
        current.records=(current.records||[]).filter(source=>source.id!==record.id);
      }
      for(const item of current.history||[])if(affected(item)){
        item.records=item.records.filter(source=>source.id!==record.id);
        delete current.lastTrainedRound;
      }
    });
  const safeDir=async path=>{
    try{
      const info=await lstat(path);
      requireThat(info.isDirectory()&&!info.isSymbolicLink(),'learning_unsafe_workspace',409);
      return true;
    }catch(error){if(error.code==='ENOENT')return false;throw error;}
  };
  const local=learningWorkspace(repo,record.id);
  if(await safeDir(join(repo.root,"learning"))&&await safeDir(local)){
    // Only the generated single-meeting preparation workspace may be discarded.
    // Retain weights and unknown files. Only recognized reports may be
    // removed from an ordinary checkpoint directory in this single meeting.
    const reports=/^(?:base|adapter)-(?:scores|predictions\.report)\.json$/;
    const removePrepared=async dir=>{
      for(const entry of await readdir(dir,{withFileTypes:true})){
        const path=join(dir,entry.name);
        if(entry.isDirectory()&&/^(?:rounds|r\d{3,6}|intake-r\d{3,6}|asr-r\d{3,6}|prelabel|dataset)$/.test(entry.name))await removePrepared(path);
        else if(entry.isDirectory()&&entry.name==="checkpoint"){
          for(const file of await readdir(path,{withFileTypes:true}))
            if(file.isFile()&&/^lora-(?:training|reload)-report\.json$/.test(file.name))await rm(join(path,file.name),{force:true});
        }
        else if(entry.isFile()&&(reports.test(entry.name)||/^(?:(?:manifest|records|registry|round-report|round|runtime-manifest|split-map|split-r\d{3,6})\.json|(?:adapter-predictions|annotation-results|asr-candidates|base-predictions|candidates|review-history|reviews-input|reviews|teacher|cases|train|dev|test|weak-test|review|label-audit|effective-reviews|asr-supervision)\.jsonl|(?:worker-)?bridge\.log)$/.test(entry.name)))await rm(path,{force:true});
      }
    };
    await removePrepared(local);
  }
  if(!canPurgeTraining||!await safeDir(join(repo.root,"learning-training"))||!await safeDir(workspace))return;
  if(await safeDir(join(workspace,"rounds"))){
    for(const entry of await readdir(join(workspace,"rounds"),{withFileTypes:true})){
      if(!entry.isDirectory()||!/^r\d{3,6}$/.test(entry.name))continue;
      await forgetReviewRecord(workspace,entry.name,record.id);
    }
  }
  await forgetLearningScratch(workspace,record.id);
}
export async function learningBridge(options) {
  const {
    workspace,
    round,
    parent,
    inputBundle,
    recordId,
    sourceRoot,
    splitsFile,
    prepareOnly,
    perRecord = 1000,
  } = options;
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  const args = [
    join(repoRoot, "scripts/alpha-learning/run.mjs"),
    "--workspace",
    workspace,
    "--round",
    round,
    "--per-record",
    String(perRecord),
  ];
  if(options.steps!==undefined)args.push("--steps",String(options.steps));
  args.push('--host',options.host || '', '--remote-base',options.remoteBase || '');
  if (parent) args.push("--parent", parent);
  if (inputBundle) args.push("--input-bundle", inputBundle);
  if (recordId) args.push("--record-id", recordId);
  if (sourceRoot) args.push("--source-root", sourceRoot);
  if (splitsFile) args.push("--splits-file", splitsFile);
  if (prepareOnly) args.push("--prepare-only");
  const log = await open(join(workspace, "worker-bridge.log"), "a", 0o600);
  const detached = process.platform !== "win32";
  let timer, force;
  try {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot, detached, stdio: ["ignore", log.fd, log.fd, "ipc"],
    });
    const stop = signal => {
      if(!child.pid)return;
      try { if(detached)process.kill(-child.pid,signal);else child.kill(signal); }
      catch(error){ if(error.code!=="ESRCH")child.kill(signal); }
    };
    await new Promise((resolve, reject) => {
      let timedOut = false;
      timer = setTimeout(() => {
        timedOut = true; stop("SIGTERM");
        force = setTimeout(() => stop("SIGKILL"), 5000);
      }, Math.min(options.timeoutMs || 5 * 3600000, 5 * 3600000));
      child.once("error", reject);
      child.once("exit", code => {
        if(timedOut && detached)stop("SIGKILL");
        if(code===0 && !timedOut)return resolve();
        const reason=timedOut?"learning_bridge_timeout":"learning_bridge_failed";
        reject(Object.assign(Error(reason), {code:reason}));
      });
    });
  } finally {
    clearTimeout(timer);clearTimeout(force);await log.close();
  }
  return loadReviewRound(workspace, round);
}
function expireFinalLease(value) {
  if(value?.status!=="running"||(value.lease||0)>Date.now()||(value.attempts||0)<3)return false;
  value.status="failed";
  value.error="learning_lease_expired";
  delete value.fence;
  delete value.lease;
  delete value.retryAt;
  return true;
}
export async function processLearningRecord(repo, id, providers = {}) {
  let claim;
  await repo.change(id, (record) => {
    if (record.learning?.enabled === false) return;
    if (queueLearningReview(record, true)) emit(record, "learning.queued");
    const value = record.learning;
    if (expireFinalLease(value)) { emit(record,"learning.failed"); return; }
    if (
      !current(record, value?.fingerprint) ||
      !["queued", "running", "failed"].includes(value.status) ||
      (value.attempts || 0) >= 3 ||
      (value.retryAt || 0) > Date.now() ||
      (value.status === "running" && (value.lease || 0) > Date.now())
    )
      return;
    value.status = "running";
    value.attempts = (value.attempts || 0) + 1;
    value.sequence = (value.sequence || 0) + 1;
    value.round = "r" + String(value.sequence).padStart(3, "0");
    value.fence = randomUUID();
    value.lease = Date.now() + 6 * 3600000;
    delete value.error;
    claim = {
      id,
      fingerprint: value.fingerprint,
      fence: value.fence,
      round: value.round,
      owner: record.owner,
    };
    emit(record, "learning.running");
  });
  if (!claim) return false;
  try {
    const workspace = learningWorkspace(repo, id);
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    const splitsFile = join(workspace, "split-" + claim.round + ".json");
    await writeJson(splitsFile, { [id]: meetingFold(id) });
    const result = await (providers.learningPreparation || learningBridge)({
      ...learningServiceTarget(await readConfig(repo.root)),
      workspace,
      round: claim.round,
      recordId: id,
      sourceRoot: repo.root,
      splitsFile,
      prepareOnly: true,
      perRecord: 1000,
    });
    requireThat(
      result.report?.trained !== true,
      "learning_preparation_must_not_train",
    );
    await repo.change(id, (record) => {
      if (
        !current(record, claim.fingerprint) ||
        record.learning?.fence !== claim.fence
      )
        return;
      const value = record.learning;
      value.status = "ready";
      value.groups = new Set(
        result.cases.map((row) => row.source.focus.segmentId),
      ).size;
      value.cases = result.cases.length;
      value.preparedAt = Date.now();
      value.history = [
        ...(value.history || []),
        { round: claim.round, fingerprint: claim.fingerprint },
      ].slice(-10);
      delete value.lease;
      delete value.fence;
      emit(record, "learning.ready");
    });
    return true;
  } catch (error) {
    if(!providers.learningPreparation)queueCleanup(repo);
    await repo.change(id, (record) => {
      if (
        !current(record, claim.fingerprint) ||
        record.learning?.fence !== claim.fence
      )
        return;
      const value = record.learning;
      value.status = "failed";
      value.error = error.code || "learning_preparation_failed";
      value.retryAt = Date.now() + Math.min(300000, 60000 * value.attempts);
      delete value.lease;
      delete value.fence;
      emit(record, "learning.failed");
    });
    return false;
  } finally {
    const latest=await repo.get(id);
    if(!latest||latest.deleted||Date.parse(latest.deleteAt)<=Date.now())
      await purgeLearningRecord(repo,{id,owner:claim.owner});
  }
}
export async function reviewLocation(repo, record, name) {
  requireThat(
    current(record, record.learning?.fingerprint),
    "learning_snapshot_changed",
  );
  if (/^t-r\d{3,6}$/.test(name || "")) {
    const round = name.slice(2),
      state = await repo.get(trainingStateId(record.owner));
    const entry = state?.history?.find(
      (item) =>
        item.round === round &&
        item.records.some(
          (source) =>
            source.id === record.id &&
            source.fingerprint === record.learning.fingerprint,
        ),
    );
    requireThat(entry, "learning_round_not_found", 404);
    return { workspace: trainingWorkspace(repo, record.owner), round };
  }
  requireThat(
    record.learning?.history?.some(
      (entry) =>
        entry.round === name &&
        entry.fingerprint === record.learning.fingerprint,
    ),
    "learning_round_not_found",
    404,
  );
  return { workspace: learningWorkspace(repo, record.id), round: name };
}
export async function learningRounds(repo, record) {
  const rounds = (record.learning?.history || [])
    .filter((entry) => entry.fingerprint === record.learning.fingerprint)
    .map((entry) => ({ name: entry.round, status: "已完成" }));
  const state = await repo.get(trainingStateId(record.owner));
  for (const entry of state?.history || [])
    if (
      entry.records.some(
        (source) =>
          source.id === record.id &&
          source.fingerprint === record.learning?.fingerprint,
      )
    )
      rounds.push({ name: "t-" + entry.round, status: "已完成" });
  return rounds;
}
export async function trainingCorpus(repo, owner) {
  const state = await repo.get(trainingStateId(owner)),
    sources = [],
    cases = [],
    records = [],
    asr = [],
    registry = {},
    reviews = [];
  let unavailableMeetings=0;
  const cache = new Map();
  const loaded = async (workspace, round) => {
    const key = workspace + "/" + round;
    if (!cache.has(key))
      cache.set(key, await loadReviewRound(workspace, round));
    return cache.get(key);
  };
  for (const record of await repo.list('record',owner)) {
    if (
      record.owner !== owner ||
      record.learning?.status !== "ready" ||
      !current(record, record.learning.fingerprint)
    )
      continue;
    const latest = [...(state?.history || [])]
      .reverse()
      .find((entry) =>
        entry.records.some(
          (source) =>
            source.id === record.id &&
            source.fingerprint === record.learning.fingerprint,
        ),
      );
    const location = latest
      ? { workspace: trainingWorkspace(repo, owner), round: latest.round }
      : {
          workspace: learningWorkspace(repo, record.id),
          round: record.learning.history.at(-1)?.round,
        };
    if (!location.round) continue;
    const locations = [
      ...(record.learning.history || [])
        .filter((entry) => entry.fingerprint === record.learning.fingerprint)
        .map((entry) => ({
          workspace: learningWorkspace(repo, record.id),
          round: entry.round,
        })),
      ...(state?.history || [])
        .filter((entry) =>
          entry.records.some(
            (source) =>
              source.id === record.id &&
              source.fingerprint === record.learning.fingerprint,
          ),
        )
        .map((entry) => ({
          workspace: trainingWorkspace(repo, owner),
          round: entry.round,
        })),
    ];
    // Treat a broken meeting as unavailable, never substitute an older
    // approval. The surviving source set is bound to the new plan hash.
    let data,original,candidates,history;
    try {
      data=await loaded(location.workspace,location.round);
      const dir=roundDirectory(location.workspace,location.round);
      const snapshot=await readJson(join(dir,"records.json"));
      original=snapshot.records.find(value=>value.id===record.id);
      candidates=await readLines(join(dir,"dataset/asr-candidates.jsonl"));
      history=[];
      for(const source of locations)history.push(await loaded(source.workspace,source.round));
    } catch (error) {
      if(error.code!=="ENOENT"&&!(error instanceof SyntaxError)&&!(error instanceof TypeError))throw error;
      unavailableMeetings++;
      continue;
    }
    if(!original||candidates.some(row=>typeof row?.recordId!=="string")||
      history.some(batch=>batch.cases.some(row=>!row?.source?.recordId||typeof row.sample_id!=="string"||
        typeof row.input_hash!=="string"||(row.reviewer!=null&&typeof row.reviewer!=="string")))){
      unavailableMeetings++;
      continue;
    }
    const feedback = new Map();
    for (const batch of history)
      for (const row of batch.cases) {
        if (row.source.recordId !== record.id || !row.reviewer || !row.target)
          continue;
        const key = row.sample_id + ":" + row.input_hash;
        const previous = feedback.get(key);
        if (
          !previous ||
          (Date.parse(row.reviewedAt) || 0) >=
            (Date.parse(previous.reviewedAt) || 0)
        )
          feedback.set(key, row);
      }
    const selected = data.cases
      .filter((row) => row.source.recordId === record.id)
      .map((row) => {
        const review = feedback.get(row.sample_id + ":" + row.input_hash);
        return review
          ? {
              ...row,
              ...Object.fromEntries(
                [
                  "target",
                  "reviewer",
                  "audioVerified",
                  "blindReview",
                  "correctedText",
                  "note",
                  "reviewedAt",
                ].map((key) => [key, review[key]]),
              ),
            }
          : row;
      });
    if (!selected.some(row=>row.reviewer && row.target && !["abstain","skip"].includes(row.target))) continue;
    cases.push(...selected);
    records.push(original);
    asr.push(...candidates.filter((row) => row.recordId === record.id));
    registry[record.id] = {
      root: repo.root,
      sourceId: original.learningSource,
    };
    for (const row of selected)
      if (row.reviewer && row.target)
        reviews.push({recordId:record.id,
          ...Object.fromEntries(
            [
              "sample_id",
              "input_hash",
              "target",
              "reviewer",
              "audioVerified",
              "blindReview",
              "correctedText",
              "note",
              "reviewedAt",
            ].map((key) => [
              key,
              row[key] ??
                (key === "correctedText" || key === "note" || key === "reviewedAt" ? "" : false),
            ]),
          ),
        });
    sources.push({
      id: record.id,
      fingerprint: record.learning.fingerprint,
      round: location.round,
    });
  }
  const plan = trainingPlan(cases);
  if(unavailableMeetings)plan.unavailableMeetings=unavailableMeetings;
  plan.planHash = hash({
    labels: plan.labels,
    sources,
    policy: "alpha-human-only-v1",
    parent:state?.lastTrainedRound || null,
  });
  return {
    plan,
    sources,
    records,
    asr,
    registry,
    reviews,
    parent: state?.lastTrainedRound || null,
  };
}
export async function queueHumanTraining(repo, owner, input) {
  const corpus = await trainingCorpus(repo, owner);
  requireThat(
    input.confirmed === true &&
      corpus.plan.ready &&
      input.planHash === corpus.plan.planHash,
    "human_review_required",
  );
  const id = trainingStateId(owner);
  if (!(await repo.get(id))) {
    try {
      await repo.insert({
        id,
        kind: "learning-training",
        owner,
        status: "idle",
        sequence: 0,
        history: [],
      });
    } catch (error) {
      if (error.code !== "already_exists") throw error;
    }
  }
  return repo.change(id, (state) => {
    requireThat(
      !["queued", "running"].includes(state.status),
      "learning_training_busy",
    );
    state.sequence++;
    state.round = "r" + String(state.sequence).padStart(3, "0");
    state.status = "queued";
    state.planHash = corpus.plan.planHash;
    state.records = corpus.sources;
    state.approvedAt = Date.now();
    state.attempts = 0;
    state.parent = corpus.parent;
    delete state.error;
    return { round: "t-" + state.round, queued: true };
  });
}
export async function processLearningTraining(repo, owner, providers = {}) {
  const id = trainingStateId(owner);
  let claim;
  await repo.change(id, (state) => {
    if (
      !["queued", "running"].includes(state.status) ||
      (state.status === "running" && (state.lease || 0) > Date.now())
    )
      return;
    if (expireFinalLease(state)) return;
    if ((state.attempts || 0) >= 3) {
      state.status="failed"; state.error="learning_attempts_exhausted"; return;
    }
    if (state.status === "running") {
      state.sequence++;
      state.round = "r" + String(state.sequence).padStart(3, "0");
    }
    state.attempts = (state.attempts || 0) + 1;
    state.status = "running";
    state.fence = randomUUID();
    state.lease = Date.now() + 6 * 3600000;
    claim = structuredClone(state);
  });
  if (!claim) return;
  let inputBundle;
  try {
    const corpus = await trainingCorpus(repo, owner);
    requireThat(
      corpus.plan.planHash === claim.planHash,
      "learning_approval_changed",
    );
    const workspace = trainingWorkspace(repo, owner);
    requireThat(/^r\d{3,6}$/.test(claim.round),"invalid_round",409);
    await mkdir(join(workspace,"inputs"),{recursive:true,mode:0o700});
    const fresh=join(workspace,"inputs",claim.round+"-"+claim.fence);
    await mkdir(fresh,{mode:0o700});
    inputBundle=fresh;
    await writeJson(join(inputBundle, "records.json"), {
      records: corpus.records,
    });
    await writeJson(join(inputBundle, "registry.json"), corpus.registry);
    await writeJson(join(inputBundle, "manifest.json"), {
      schema: "alpha-human-approved-v1",
      planHash: claim.planHash,
      approvedSourceCount: corpus.records.length,
      approvedSourceDigest: learningSourceDigest(corpus.records),
    });
    await writeJson(
      join(inputBundle, "split-map.json"),
      Object.fromEntries(
        corpus.records.map((record) => [record.id, meetingFold(record.id)]),
      ),
    );
    await writeLines(join(inputBundle, "asr-candidates.jsonl"), corpus.asr);
    await writeLines(join(inputBundle, "reviews.jsonl"), corpus.reviews);
    const active=await repo.get(id);
    requireThat(active?.fence===claim.fence&&active.status==="running"&&
      (active.lastTrainedRound||null)===(claim.parent||null),"learning_approval_changed",409);
    const result = await (providers.learningTraining || learningBridge)({
      ...learningServiceTarget(await readConfig(repo.root)),
      workspace,
      round: claim.round,
      parent: claim.parent,
      inputBundle,
      prepareOnly: false,
      perRecord: 1000,
    });
    const stillCurrent =
      (await trainingCorpus(repo, owner)).plan.planHash === claim.planHash;
    await repo.change(id, (state) => {
      if (state.fence !== claim.fence) return;
      state.status = stillCurrent ? "completed" : "stale";
      if (stillCurrent) {
        state.history = [
          ...(state.history || []),
          {
            round: claim.round,
            records: claim.records,
            planHash: claim.planHash,
            trained: result.report?.trained === true,
            completedAt: Date.now(),
          },
        ].slice(-20);
        if (result.report?.trained && result.report?.promotionAllowed === true) state.lastTrainedRound = claim.round;
      }
      delete state.fence;
      delete state.lease;
    });
  } catch (error) {
    if(!providers.learningTraining)queueCleanup(repo);
    await repo.change(id, (state) => {
      if (state.fence !== claim.fence) return;
      state.status = "failed";
      state.error = error.code || "learning_training_failed";
      delete state.fence;
      delete state.lease;
    });
  } finally {
    if(inputBundle)await rm(inputBundle,{recursive:true,force:true});
    for(const source of claim.records||[]){
      const latest=await repo.get(source.id);
      if(!latest||latest.deleted||Date.parse(latest.deleteAt)<=Date.now())
        await purgeLearningRecord(repo,{id:source.id,owner});
    }
  }
}
// Run once on startup, then only after a failed attempt. Do not hold the
// audio lane or depend on another training job arriving to retry cleanup.
const cleanupSchedules=new WeakMap();
const cleanupTargets=new WeakMap();
const changedTarget=(repo,target)=>{
  const previous=cleanupTargets.get(repo);
  return !previous||previous.host!==target.host||previous.remoteBase!==target.remoteBase;
};
// An idle lane can compare the settings it already read without touching
// the database, scanning workspaces or opening an SSH connection.
export function checkLearningCleanup(repo,config){
  return repo.backend==="sqlite"&&(
    changedTarget(repo,learningServiceTarget(config))||learningCleanupDue(repo)<=Date.now()
  );
}
export const learningCleanupDue=repo=>cleanupSchedules.get(repo)?.due??Infinity;
function queueCleanup(repo, attempts=0) {
  const delay=Math.min(3600000,60000*2**Math.min(attempts,6));
  cleanupSchedules.set(repo,{due:Date.now()+delay,attempts:attempts+1});
}
async function directories(path,pattern) {
  try{
    if(!(await lstat(path)).isDirectory())return [];
    return (await readdir(path,{withFileTypes:true})).filter(entry=>entry.isDirectory()&&pattern.test(entry.name));
  }catch(error){if(error.code==="ENOENT")return [];throw error;}
}
const cleanupCursors=new WeakMap();
export async function recoverLearningCleanup(repo,target,executeCommand) {
  const result={completed:0,failed:0};
  if(!validLearningServiceTarget(target))return result;
  const candidates=[];
  for(const [folder,pattern] of [["learning",/^[a-f0-9-]{36}$/],["learning-training",/^[a-f0-9]{64}$/]]){
    const base=join(repo.root,folder);
    for(const {name} of await directories(base,pattern)){
      const workspace=join(base,name);
      for(const entry of await directories(join(workspace,"rounds"),/^r\d{3,6}$/))
        candidates.push({workspace,round:entry.name});
    }
  }
  // Rotate past a blocked receipt. Missing markers on one round must not
  // prevent a later meeting's cleanup. Bound each pass on an offline host.
  const start=cleanupCursors.get(repo)||0;
  for(let n=0;n<candidates.length;n++){
    const index=(start+n)%candidates.length;
    try{
      const onBusy=()=>{result.busy=true;};
      if(await retryLearningCleanup({...candidates[index],...target,executeCommand,onBusy}))result.completed++;
    }catch{result.failed++;}
    if(result.completed===4 || result.failed){
      cleanupCursors.set(repo,index+1);
      return result;
    }
  }
  cleanupCursors.delete(repo);
  return result;
}

export async function runLearningCycle(repo, providers = {}, config) {
  if(repo.backend!=='sqlite' && !providers.learningPreparation)return;
  if(!providers.learningPreparation){
    config??=await readConfig(repo.root,process.env,{cache:true});
    const target=learningServiceTarget(config);
    if(changedTarget(repo,target)){
      if(cleanupTargets.has(repo))learningServiceFor(repo).invalidate();
      cleanupTargets.set(repo,target);
      cleanupSchedules.delete(repo);
      cleanupCursors.delete(repo);
    }
  }
  if(!providers.learningPreparation && (cleanupSchedules.get(repo)?.due??0)<=Date.now()){
    const attempts=cleanupSchedules.get(repo)?.attempts||0;
    queueCleanup(repo,attempts);
    const result=await recoverLearningCleanup(repo,cleanupTargets.get(repo),providers.learningCleanupCommand);
    if(result.failed)console.warn("[learning] remote cleanup pending, retry scheduled");
    else if(result.completed===4 || result.busy)queueCleanup(repo);
    else cleanupSchedules.set(repo,{due:Infinity,attempts:0});
  }
  if (!providers.learningPreparation && !(await learningServiceFor(repo).check()).available) {
    for(const job of await repo.listDueJobs("learning-training")){
      if(job.status==="running" && job.attempts>=3)
        await repo.change(job.id,state=>{expireFinalLease(state);});
    }
    for(const metadata of await repo.listWork({lane:'learning',metadataOnly:true})){
      const candidate=await repo.get(metadata.id);if(!candidate)continue;
      if(!candidate.deleted && candidate.learning?.status==='running' && candidate.learning.attempts>=3)
        await repo.change(candidate.id,record=>{if(expireFinalLease(record.learning))emit(record,"learning.failed");});
      if(!candidate.deleted && ['queued','failed'].includes(candidate.learning?.status) && (candidate.learning.retryAt||0)<=Date.now())
        await repo.change(candidate.id,record=>{if(!record.deleted && ['queued','failed'].includes(record.learning?.status) && (record.learning.retryAt||0)<=Date.now())record.learning.retryAt=Date.now()+30000;});
    }
    return;
  }
  for (const record of await repo.listWork({ lane: 'learning', metadataOnly:true }))
    if (!record.deleted && record.capture === "completed")
      await processLearningRecord(repo, record.id, providers);
  for (const state of await repo.listDueJobs("learning-training"))
    if (["queued", "running"].includes(state.status))
      await processLearningTraining(repo, state.owner, providers);
}
