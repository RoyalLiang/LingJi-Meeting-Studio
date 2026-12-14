import test from "node:test";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readFile, symlink, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { createRepository } from "../services/records/src/repository.mjs";
import {
  createRecord,
  addSource,
  acknowledge,
  seal,
  commitTranscript,
  publicRecord,
  digest,
} from "../packages/records/src/record.mjs";
import {
  processLearningRecord,
  processLearningTraining,
  trainingCorpus,
  queueHumanTraining,
  trainingStateId,
  learningWorkspace,
  trainingWorkspace,
  purgeLearningRecord,
  recoverLearningCleanup,
  runLearningCycle,
  checkLearningCleanup,
  meetingFold,
} from "../services/records/src/learning-worker.mjs";
import {
  saveReviews,
  loadReviewRound,
} from "../scripts/alpha-learning/review-store.mjs";
import { recoverLocalWork } from "../services/records/src/desktop-backend.mjs";
import { createRecordServer } from "../services/records/src/server.mjs";
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "alpha-integrated-"));
  const repo = await createRepository({ root });
  return {
    root,
    repo,
    close: async () => {
      await repo.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
async function meeting(repo, owner = "synthetic-owner", completed = true) {
  const record = createRecord(owner, {
    learningEnabled: true,
    retainAudio: true,
    title: "合成测试会议",
  });
  while (meetingFold(record.id) !== "train") record.id = randomUUID();
  const source = addSource(record, { kind: "microphone", label: "合成音轨" });
  const pcm = Buffer.alloc(32000),
    object = await repo.putAudio(record.id, pcm);
  acknowledge(record, {
    sourceId: source.id,
    sessionId: source.sessionId,
    epoch: source.epoch,
    sequence: 0,
    sampleOffset: 0,
    sampleCount: 16000,
    sampleRate: 16000,
    ...object,
  });
  seal(record, [{ sourceId: source.id, epoch: source.epoch, lastSequence: 0 }]);
  if (completed)
    commitTranscript(
      record,
      record.chunks[0].key,
      "为啥为啥他他他这些 IP 全全不通呢？",
      record.generation,
    );
  await repo.insert(record);
  return record;
}
function cases(record) {
  const focus = record.segments[0],
    source = {
      recordId: record.id,
      transcriptRevision: record.transcriptRevision,
      focus: { segmentId: focus.id, revision: focus.revision },
      audioSha256: digest(Buffer.alloc(32000)),
    };
  return ["decision", "asr_selection"].map((task) => ({
    sample_id: record.id + task,
    input_hash: record.id + task,
    family: task === "decision" ? "intent" : "asr",
    task,
    split: meetingFold(record.id),
    source,
    request: {
      state: focus.text,
      questions: {
        [task]: {
          type: "choice",
          instructions: "合成测试",
          criteria:
            task === "decision"
              ? { present: "存在", absent: "不存在" }
              : { c0: focus.text, none: "无法判断" },
        },
      },
    },
    display: {
      original: focus.text,
      meetingTitle: record.title,
      candidates: [focus.text],
    },
    target: null,
    teacherTarget: task === "decision" ? "present" : "c0",
  }));
}
async function prepared(repo, options) {
  const record = await repo.get(options.recordId),
    dir = join(options.workspace, "rounds", options.round);
  await mkdir(join(dir, "dataset"), { recursive: true });
  const rows = cases(record);
  await writeFile(
    join(dir, "annotation-results.jsonl"),
    rows.map(JSON.stringify).join("\n") + "\n",
  );
  await writeFile(
    join(dir, "records.json"),
    JSON.stringify({ records: [record] }),
  );
  await writeFile(
    join(dir, "round.json"),
    JSON.stringify({ round: options.round, status: "已完成" }),
  );
  await writeFile(
    join(dir, "round-report.json"),
    JSON.stringify({ trained: false, goldTestReady: false }),
  );
  await writeFile(
    join(dir, "dataset/asr-candidates.jsonl"),
    JSON.stringify({
      recordId: record.id,
      segmentId: record.segments[0].id,
      revision: record.segments[0].revision,
      candidates: [{ text: record.segments[0].text, source: "stored_asr" }],
    }) + "\n",
  );
  return { cases: rows, report: { trained: false } };
}
const reviewed = (rows) =>
  rows.map((row) => ({
    sample_id: row.sample_id,
    input_hash: row.input_hash,
    target: row.family === "intent" ? "present" : "c0",
    reviewer: "合成核对测试",
    audioVerified: true,
    blindReview: false,
    correctedText: "",
    note: "",
  }));
test("meeting-end preparation waits for drain, is idempotent and never trains weak labels", async () => {
  const f = await fixture();
  try {
    const record = await meeting(f.repo, "synthetic-owner", false);
    let calls = 0;
    const providers = {
      learningPreparation: async (opts) => {
        calls++;
        return prepared(f.repo, opts);
      },
    };
    assert.equal(
      await processLearningRecord(f.repo, record.id, providers),
      false,
    );
    assert.equal(calls, 0);
    await f.repo.change(record.id, (r) =>
      commitTranscript(r, r.chunks[0].key, "合成发言", r.generation),
    );
    await Promise.all([
      processLearningRecord(f.repo, record.id, providers),
      processLearningRecord(f.repo, record.id, providers),
    ]);
    assert.equal(calls, 1);
    assert.equal((await f.repo.get(record.id)).learning.status, "ready");
    assert.equal(
      (await trainingCorpus(f.repo, record.owner)).plan.ready,
      false,
    );
    assert.equal(await f.repo.get(trainingStateId(record.owner)), null);
    const visible = JSON.stringify(publicRecord(await f.repo.get(record.id)));
    assert.ok(!visible.includes("fingerprint"));
    assert.ok(!visible.includes("fence"));
  } finally {
    await f.close();
  }
});
test("source edit during preparation fences old results; retry allocates a fresh round", async () => {
  const f = await fixture();
  try {
    const record = await meeting(f.repo);
    let release, started;
    const start = new Promise((resolve) => {
      started = resolve;
    });
    const work = processLearningRecord(f.repo, record.id, {
      learningPreparation: async (opts) => {
        const result = await prepared(f.repo, opts);
        started();
        await new Promise((resolve) => {
          release = resolve;
        });
        return result;
      },
    });
    await start;
    await f.repo.change(record.id, (r) => {
      r.segments[0].text = "人工修订";
      r.segments[0].revision++;
      r.transcriptRevision++;
    });
    release();
    await work;
    assert.notEqual((await f.repo.get(record.id)).learning.status, "ready");
    await processLearningRecord(f.repo, record.id, {
      learningPreparation: (opts) => prepared(f.repo, opts),
    });
    const latest = await f.repo.get(record.id);
    assert.equal(latest.learning.status, "ready");
    assert.equal(latest.learning.round, "r002");
    assert.equal(latest.segments[0].text, "人工修订");
  } finally {
    await f.close();
  }
});
test("human-only corpus isolates owners and invalidates approval after feedback changes", async () => {
  const f = await fixture();
  try {
    const record = await meeting(f.repo),
      other = await meeting(f.repo, "another-owner");
    for (const r of [record, other])
      await processLearningRecord(f.repo, r.id, {
        learningPreparation: (opts) => prepared(f.repo, opts),
      });
    const data = await loadReviewRound(
      learningWorkspace(f.repo, record.id),
      "r001",
    );
    await saveReviews(
      learningWorkspace(f.repo, record.id),
      "r001",
      reviewed(data.cases),
    );
    const corpus = await trainingCorpus(f.repo, record.owner);
    assert.deepEqual(corpus.plan.counts, { intent: 1, asr: 1 });
    assert.equal(corpus.records.length, 1);
    await assert.rejects(
      queueHumanTraining(f.repo, record.owner, {
        confirmed: false,
        planHash: corpus.plan.planHash,
      }),
      (error) => error.code === "human_review_required",
    );
    await queueHumanTraining(f.repo, record.owner, {
      confirmed: true,
      planHash: corpus.plan.planHash,
    });
    const changed = reviewed(data.cases);
    changed[0].target = "absent";
    await saveReviews(learningWorkspace(f.repo, record.id), "r001", changed);
    let trained = false;
    await processLearningTraining(f.repo, record.owner, {
      learningTraining: async () => {
        trained = true;
      },
    });
    assert.equal(trained, false);
    assert.equal(
      (await f.repo.get(trainingStateId(record.owner))).status,
      "failed",
    );
  } finally {
    await f.close();
  }
});
test("integrated learning routes enforce account and CSRF and serve grouped UI assets", async () => {
  const f = await fixture();
  let app;
  try {
    app = await createRecordServer({
      repo: f.repo,
      port: 0,
      localAccount: true,
      learningProbe: async () => true,
    });
    const address = await app.start(),
      base = "http://127.0.0.1:" + address.port,
      cookie = await app.localSession();
    const boot = await (
      await fetch(base + "/api/bootstrap", { headers: { cookie } })
    ).json();
    const user = (await f.repo.list("user"))[0];
    assert.ok(user);
    const record = await meeting(f.repo, user.id),
      other = await meeting(f.repo, "different-owner");
    await processLearningRecord(f.repo, record.id, {
      learningPreparation: (opts) => prepared(f.repo, opts),
    });
    const path = base + "/api/records/" + record.id + "/learning";
    assert.equal(
      (
        await fetch(base + "/api/records/" + other.id + "/learning/bootstrap", {
          headers: { cookie },
        })
      ).status,
      404,
    );
    assert.equal(
      (await fetch(path + "/view", { headers: { cookie } })).status,
      404,
    );
    const data = await (
      await fetch(path + "/round?name=r001", { headers: { cookie } })
    ).json();
    const audioCase=data.cases.find(row=>row.family==='asr');
    const waveform=await (await fetch(path+`/audio?round=r001&sample=${encodeURIComponent(audioCase.sample_id)}&waveform=1`,{headers:{cookie}})).json();
    assert.equal(waveform.peaks.length,192);assert.equal(waveform.sampleRate,16000);
    const body = { round: "r001", reviews: reviewed(data.cases) };
    assert.equal(
      (
        await fetch(path + "/reviews", {
          method: "POST",
          headers: { cookie, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      ).status,
      403,
    );
    const headers = {
      cookie,
      "Content-Type": "application/json",
      "X-CSRF-Token": boot.csrf,
    };
    assert.equal(
      (
        await fetch(path + "/reviews", {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        })
      ).status,
      200,
    );
    const plan = await (
      await fetch(path + "/plan", { headers: { cookie } })
    ).json();
    assert.equal(plan.ready, true);
    assert.equal(
      (
        await fetch(path + "/next", {
          method: "POST",
          headers,
          body: JSON.stringify({ planHash: plan.planHash }),
        })
      ).status,
      409,
    );
  } finally {
    if (app) await app.stop();
    else await f.repo.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("approved human training publishes a new round and later feedback is inherited", async () => {
  const f = await fixture();
  try {
    const record = await meeting(f.repo);
    await processLearningRecord(f.repo, record.id, {
      learningPreparation: (opts) => prepared(f.repo, opts),
    });
    const original = await loadReviewRound(
      learningWorkspace(f.repo, record.id),
      "r001",
    );
    await saveReviews(
      learningWorkspace(f.repo, record.id),
      "r001",
      reviewed(original.cases),
    );
    const corpus = await trainingCorpus(f.repo, record.owner);
    await queueHumanTraining(f.repo, record.owner, {
      confirmed: true,
      planHash: corpus.plan.planHash,
    });
    let called = 0;
    await processLearningTraining(f.repo, record.owner, {
      learningTraining: async (opts) => {
        called++;
        const reviews = (
          await readFile(join(opts.inputBundle, "reviews.jsonl"), "utf8")
        )
          .trim()
          .split("\n")
          .map(JSON.parse);
        const manifest=JSON.parse(await readFile(join(opts.inputBundle,"manifest.json"),"utf8"));
        const {learningSourceDigest}=await import("../scripts/alpha-learning/run.mjs");
        const {records:sources}=JSON.parse(await readFile(join(opts.inputBundle,"records.json"),"utf8"));
        assert.equal(manifest.approvedSourceCount,sources.length);
        assert.equal(manifest.approvedSourceDigest,learningSourceDigest(sources));
        assert.equal(reviews.length, 2);
        assert.ok(reviews.every((row) => row.reviewer === "合成核对测试"));
        assert.equal(opts.prepareOnly, false);
        const dir = join(opts.workspace, "rounds", opts.round);
        await mkdir(join(dir, "dataset"), { recursive: true });
        await writeFile(
          join(dir, "records.json"),
          await readFile(join(opts.inputBundle, "records.json")),
        );
        await writeFile(
          join(dir, "dataset/asr-candidates.jsonl"),
          await readFile(join(opts.inputBundle, "asr-candidates.jsonl")),
        );
        await writeFile(
          join(dir, "round.json"),
          JSON.stringify({ round: opts.round }),
        );
        await writeFile(
          join(dir, "round-report.json"),
          JSON.stringify({ trained: true }),
        );
        const lookup = new Map(reviews.map((row) => [row.sample_id, row]));
        await writeFile(
          join(dir, "annotation-results.jsonl"),
          original.cases
            .map((row) =>
              JSON.stringify({ ...row, ...lookup.get(row.sample_id) }),
            )
            .join("\n") + "\n",
        );
        return { cases: original.cases, report: { trained: true, promotionAllowed:true } };
      },
    });
    assert.equal(called, 1);
    const state = await f.repo.get(trainingStateId(record.owner));
    assert.equal(state.status, "completed");
    assert.equal(state.lastTrainedRound, "r001");
    const next = await trainingCorpus(f.repo, record.owner);
    assert.equal(next.parent, "r001");
    assert.equal(next.reviews.length, 2);
  } finally {
    await f.close();
  }
});

test("restart recovery revokes old leases and allocates a fresh approved training round", async () => {
  const f = await fixture();
  try {
    const record = await meeting(f.repo);
    await f.repo.change(record.id, (r) => {
      r.learning.status = "running";
      r.learning.lease = Date.now() + 60000;
      r.learning.fence = "old";
    });
    await f.repo.insert({
      id: trainingStateId(record.owner),
      kind: "learning-training",
      owner: record.owner,
      status: "running",
      sequence: 1,
      round: "r001",
      approvedAt: Date.now(),
      planHash: "approved",
      fence: "old",
      lease: Date.now() + 60000,
    });
    await recoverLocalWork(f.repo);
    const r = await f.repo.get(record.id),
      state = await f.repo.get(trainingStateId(record.owner));
    assert.equal(r.learning.status, "queued");
    assert.equal(r.learning.fence, undefined);
    assert.equal(state.status, "queued");
    assert.equal(state.round, "r002");
    assert.equal(state.planHash, "approved");
  } finally {
    await f.close();
  }
});

test("a focus review batch is atomic when one target is invalid", async () => {
  const f = await fixture();
  try {
    const record = await meeting(f.repo);
    await processLearningRecord(f.repo, record.id, {
      learningPreparation: (opts) => prepared(f.repo, opts),
    });
    const workspace = learningWorkspace(f.repo, record.id),
      data = await loadReviewRound(workspace, "r001"),
      reviews = reviewed(data.cases);
    reviews[1].target = "invalid";
    await assert.rejects(
      saveReviews(workspace, "r001", reviews),
      /invalid_review/,
    );
    await assert.rejects(
      readFile(join(workspace, "rounds/r001/reviews.jsonl")),
      { code: "ENOENT" },
    );
    assert.ok(
      (await loadReviewRound(workspace, "r001")).cases.every(
        (row) => row.target === null,
      ),
    );
  } finally {
    await f.close();
  }
});
test("expired source records cannot be included in an approved training corpus", async () => {
  const f = await fixture();
  try {
    const record = await meeting(f.repo);
    await processLearningRecord(f.repo, record.id, {
      learningPreparation: (opts) => prepared(f.repo, opts),
    });
    const workspace = learningWorkspace(f.repo, record.id),
      data = await loadReviewRound(workspace, "r001");
    await saveReviews(workspace, "r001", reviewed(data.cases));
    const old = await trainingCorpus(f.repo, record.owner);
    assert.equal(old.plan.ready, true);
    await f.repo.change(record.id, (r) => {
      r.deleteAt = new Date(Date.now() - 1000).toISOString();
    });
    const current = await trainingCorpus(f.repo, record.owner);
    assert.equal(current.records.length, 0);
    await assert.rejects(
      queueHumanTraining(f.repo, record.owner, {
        confirmed: true,
        planHash: old.plan.planHash,
      }),
      (error) => error.code === "human_review_required",
    );
  } finally {
    await f.close();
  }
});


test('unavailable learning service blocks preparation without changing the queued record', async () => {
  const f=await fixture();let app;
  try {
    let calls=0;
    app=await createRecordServer({repo:f.repo,port:0,localAccount:true,learningProbe:async()=>{calls++;return false;}});
    const address=await app.start(),base=`http://127.0.0.1:${address.port}`,cookie=await app.localSession();
    const boot=await (await fetch(base+'/api/bootstrap',{headers:{cookie}})).json();
    const owner=(await f.repo.list('user'))[0].id,record=await meeting(f.repo,owner);
    const before=JSON.stringify((await f.repo.get(record.id)).learning);
    const result=await fetch(`${base}/api/records/${record.id}/learning/prepare`,{method:'POST',headers:{cookie,'X-CSRF-Token':boot.csrf,'Content-Type':'application/json'},body:'{}'});
    assert.equal(result.status,503);assert.equal((await result.json()).error,'learning_service_unavailable');
    assert.equal(JSON.stringify((await f.repo.get(record.id)).learning),before);
    const status=await (await fetch(base+'/api/learning/status',{headers:{cookie}})).json();
    assert.equal(status.available,false);assert.equal(calls,1);
    await processLearningRecord(f.repo,record.id,{learningPreparation:opts=>prepared(f.repo,opts)});
    const data=await loadReviewRound(learningWorkspace(f.repo,record.id),"r001");
    const saved=await fetch(base+"/api/records/"+record.id+"/learning/reviews",{method:"POST",
      headers:{cookie,"X-CSRF-Token":boot.csrf,"Content-Type":"application/json"},
      body:JSON.stringify({round:"r001",reviews:reviewed(data.cases)})});
    assert.equal(saved.status,200);assert.equal(calls,1);
    assert.ok((await trainingCorpus(f.repo,owner)).reviews.every(item=>Date.parse(item.reviewedAt)>0));
  } finally {if(app)await app.stop();else await f.repo.close();await rm(f.root,{recursive:true,force:true});}
});


test('absent learning service defers queued work without retries or repeated writes',async()=>{
 const f=await fixture();try{
  const {learningServiceFor}=await import('../services/records/src/learning-service.mjs');
  const {runLearningCycle}=await import('../services/records/src/learning-worker.mjs');
  const record=await meeting(f.repo);let probes=0,writes=0;
  learningServiceFor(f.repo,async()=>{probes++;return false;});
  const change=f.repo.change;f.repo.change=(...args)=>{writes++;return change(...args);};
  await runLearningCycle(f.repo);await runLearningCycle(f.repo);
  const saved=await f.repo.get(record.id);
  assert.ok(saved.learning.retryAt>Date.now());assert.equal(saved.learning.attempts,0);
  assert.equal(saved.learning.status,'queued');assert.equal(probes,1);assert.equal(writes,1);
 }finally{await f.close();}
});

test("expired final leases fail explicitly and stale callbacks cannot take over",async()=>{
  const f=await fixture();
  try{
    const record=await meeting(f.repo),id=trainingStateId(record.owner);
    const exhausted={status:"running",attempts:3,fence:"expired",lease:Date.now()-1};
    await f.repo.insert({kind:"learning-training",id,owner:record.owner,...exhausted});
    await f.repo.change(record.id,r=>Object.assign(r.learning,exhausted));
    await processLearningRecord(f.repo,record.id,{learningPreparation:()=>assert.fail("lease exhausted")});
    await processLearningTraining(f.repo,record.owner,{learningTraining:()=>assert.fail("lease exhausted")});
    for(const state of [(await f.repo.get(record.id)).learning,await f.repo.get(id)]){
      assert.equal(state.status,"failed");assert.equal(state.error,"learning_lease_expired");
      assert.equal(state.lease,undefined);assert.equal(state.fence,undefined);
    }
  }finally{await f.close();}
});

test("unreviewed meetings stay out of training and cleanup preserves unrelated feedback",async()=>{
  const f=await fixture();
  try{
    const record=await meeting(f.repo),other=await meeting(f.repo);
    for(const row of [record,other])await processLearningRecord(f.repo,row.id,{learningPreparation:opts=>prepared(f.repo,opts)});
    const workspace=learningWorkspace(f.repo,record.id);
    await saveReviews(workspace,"r001",reviewed(cases(await f.repo.get(record.id))));
    assert.deepEqual((await trainingCorpus(f.repo,record.owner)).records.map(row=>row.id),[record.id]);
    const shared=trainingWorkspace(f.repo,record.owner),dir=join(shared,"rounds/r001");
    const a=await f.repo.get(record.id),b=await f.repo.get(other.id);
    const rows=[...cases(a),...cases(b).map(row=>({...row,sample_id:"other-"+row.sample_id}))];
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,"records.json"),JSON.stringify({records:[a,b]}));
    await writeFile(join(dir,"annotation-results.jsonl"),rows.map(JSON.stringify).join("\n"));
    await saveReviews(shared,"r001",reviewed(rows));
    const id=trainingStateId(a.owner);
    await f.repo.insert({kind:"learning-training",id,owner:a.owner,status:"completed",lastTrainedRound:"r001",history:[{round:"r001",records:[{id:a.id},{id:b.id}]}]});
    await f.repo.change(a.id,r=>{r.deleted=true;});
    await purgeLearningRecord(f.repo,a);await purgeLearningRecord(f.repo,a);
    await assert.rejects(readFile(join(workspace,"rounds/r001/records.json")),{code:"ENOENT"});
    const remaining=await loadReviewRound(shared,"r001");
    assert.equal(remaining.cases.length,2);assert.ok(remaining.cases.every(row=>row.reviewer&&row.source.recordId===b.id));
    assert.equal((await f.repo.get(id)).lastTrainedRound,undefined);
    assert.equal((await loadReviewRound(learningWorkspace(f.repo,b.id),"r001")).cases.length,2);
  }finally{await f.close();}
});

test("retention fences training before cleanup and preserves other sources, symlinks and checkpoints",async()=>{
  const f=await fixture();
  try{
    const first=await meeting(f.repo),other=await meeting(f.repo),owner=first.owner;
    const workspace=trainingWorkspace(f.repo,owner),local=learningWorkspace(f.repo,first.id);
    const input=join(workspace,"inputs","r001-"+randomUUID()),scratch=join(workspace,"intake-r001");
    const outside=join(f.root,"other"),checkpoint=join(local,"rounds/r001/checkpoint/adapter");
    for(const path of [input,scratch,checkpoint,outside])await mkdir(path,{recursive:true});
    const data={records:[{id:first.id,title:"remove-me"},{id:other.id,title:"keep-me"}]};
    const rows=[first,other].map(row=>JSON.stringify({recordId:row.id,note:row.id})).join("\n");
    for(const dir of [input,scratch,outside])await writeFile(join(dir,"records.json"),JSON.stringify(data));
    await writeFile(join(input,"reviews.jsonl"),rows);
    await writeFile(join(input,"registry.json"),JSON.stringify({[first.id]:{},[other.id]:{}}));
    await writeFile(join(local,"records.json"),"frozen");
    await writeFile(join(local,"custom.json"),"keep");
    await writeFile(join(checkpoint,"model.json"),"weights");
    const generated=["worker-bridge.log","rounds/r001/base-predictions.report.json","rounds/r001/adapter-predictions.report.json",
      "rounds/r001/base-scores.json","rounds/r001/adapter-scores.json",
      "rounds/r001/checkpoint/lora-training-report.json","rounds/r001/checkpoint/lora-reload-report.json"];
    for(const file of generated)await writeFile(join(local,file),"forget");
    await writeFile(join(local,"rounds/r001/remote-cleanup.json"),"pending");
    await symlink(outside,join(workspace,"rounds"),"dir");
    const id=trainingStateId(owner);
    await f.repo.insert({kind:"learning-training",id,owner,status:"running",fence:"active",records:[{id:first.id},{id:other.id}]});
    await purgeLearningRecord(f.repo,{...first,deleted:true});
    assert.equal(await readFile(join(local,"records.json"),"utf8"),"frozen");
    await f.repo.change(first.id,row=>{row.deleted=true;});
    await purgeLearningRecord(f.repo,{...first,owner:"other"});
    assert.equal((await f.repo.get(id)).fence,"active");
    await assert.rejects(purgeLearningRecord(f.repo,first),{code:"learning_unsafe_workspace"});
    assert.equal((await f.repo.get(id)).status,"stale");
    assert.equal((await f.repo.get(id)).fence,undefined);
    await rm(join(workspace,"rounds"));
    await purgeLearningRecord(f.repo,first);
    await purgeLearningRecord(f.repo,first);
    assert.equal(await readFile(join(checkpoint,"model.json"),"utf8"),"weights");
    for(const file of generated)await assert.rejects(readFile(join(local,file)),{code:"ENOENT"});
    assert.equal(await readFile(join(local,"rounds/r001/remote-cleanup.json"),"utf8"),"pending");
    assert.equal(await readFile(join(local,"custom.json"),"utf8"),"keep");
    assert.deepEqual(JSON.parse(await readFile(join(outside,"records.json"),"utf8")),data);
    for(const dir of [input,scratch])assert.deepEqual(JSON.parse(await readFile(join(dir,"records.json"),"utf8")).records,[data.records[1]]);
    assert.equal(JSON.parse(await readFile(join(input,"reviews.jsonl"),"utf8")).recordId,other.id);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(join(input,"registry.json"),"utf8"))),[other.id]);
  }finally{await f.close();}
});

for(const interrupted of [false,true])test("synthetic bridge blocks revoked upload, cleanup interruption="+interrupted,async()=>{
  const {runLearningRound}=await import("../scripts/alpha-learning/run.mjs");
  const f=await fixture();
  try{
    const record=await meeting(f.repo),workspace=trainingWorkspace(f.repo,record.owner),inputBundle=join(workspace,"inputs","r001-"+randomUUID());
    const scratch=join(workspace,"intake-r001");
    await mkdir(inputBundle,{recursive:true});await mkdir(scratch,{recursive:true});
    await writeFile(join(scratch,"records.json"),"unrelated");
    await writeFile(join(inputBundle,"records.json"),JSON.stringify({records:[record]}));
    await writeFile(join(inputBundle,"registry.json"),JSON.stringify({[record.id]:{root:f.root}}));
    await writeFile(join(inputBundle,"asr-candidates.jsonl"),"");
    let revoked=false,cleanup=false;
    const sent=[];
    const executeCommand=async(command,args)=>{
      assert.ok(args.includes("StrictHostKeyChecking=yes"));
      if(command==="scp"){
        sent.push(args.at(-2));
        if(!revoked){revoked=true;await f.repo.change(record.id,r=>{r.deleted=true;});}
      }
      if(command==="ssh"&&args.at(-1).includes("rm -f -- records.json")){
        assert.match(args.at(-1),/test -f .*\.lingji-[a-f0-9-]{36}/);
        cleanup=true;
        if(interrupted)throw Error("simulated_disconnect");
      }
    };
    await assert.rejects(runLearningRound({workspace,inputBundle,round:"r001",host:"fixture",remoteBase:"/fixture",executeCommand}),
      /learning_approval_changed/);
    assert.ok(revoked&&cleanup);
    assert.equal(sent.some(path=>path.endsWith("records.json")||path.endsWith("asr-candidates.jsonl")),false);
    assert.equal(await readFile(join(scratch,"records.json"),"utf8"),"unrelated");
    const receipt=JSON.parse(await readFile(join(workspace,"rounds/r001/remote-cleanup.json"),"utf8"));
    assert.equal(receipt.status,interrupted?"pending":"complete");
    if(interrupted){
      assert.equal(receipt.pid,null);
      assert.match(receipt.ownershipMarker,/^\.lingji-/);
      let attempts=0;
      const recover=host=>recoverLearningCleanup(f.repo,{host,remoteBase:"/fixture"},async(command,args)=>{
        assert.equal(command,"ssh");
        assert.ok(args.at(-1).includes(receipt.ownershipMarker));
        attempts++;
      });
      assert.deepEqual(await recover("wrong-host"),{completed:0,failed:0});
      assert.deepEqual(await recover("fixture"),{completed:1,failed:0});
      assert.deepEqual(await recover("fixture"),{completed:0,failed:0});
      assert.equal(attempts,1);
    }
  }finally{await f.close();}
});

test("bridge timeout is bounded before any transport is configured",async()=>{
  const {learningBridge}=await import("../services/records/src/learning-worker.mjs");
  const workspace=await mkdtemp(join(tmpdir(),"learning-timeout-"));
  try{
    await assert.rejects(learningBridge({workspace,round:"r001",host:"",remoteBase:"",timeoutMs:1}),{code:"learning_bridge_timeout"});
  }finally{await rm(workspace,{recursive:true,force:true});}
});

test("cleanup recovery rechecks marker, workspace and process and tolerates a lost acknowledgement", {skip:process.platform==="win32"}, async()=>{
  const {retryLearningCleanup,learningRemoteGroup}=await import("../scripts/alpha-learning/run.mjs");
  const f=await fixture();
  try{
    const record=await meeting(f.repo),workspace=learningWorkspace(f.repo,record.id);
    const round="r003",remoteGroup=learningRemoteGroup(workspace),remoteBase=await realpath(f.root);
    const dir=join(workspace,"rounds",round),remoteRoot=join(remoteBase,"learning",remoteGroup+"-"+round);
    const ownershipMarker=".lingji-"+randomUUID(),host="fixture";
    const receipt={round,remoteGroup,remoteRoot,ownershipMarker,host,status:"pending",pid:null};
    const path=join(dir,"remote-cleanup.json");
    const save=value=>writeFile(path,JSON.stringify(value));
    await mkdir(dir,{recursive:true});
    await mkdir(join(remoteRoot,"checkpoint/adapter"),{recursive:true});
    await writeFile(join(remoteRoot,"checkpoint/adapter/weights"),"keep");
    await writeFile(join(remoteRoot,"notes.json"),"keep");
    for(const name of ["dataset",".intent-dataset-abcde123"]){
      await mkdir(join(remoteRoot,name));
      await writeFile(join(remoteRoot,name,"custom.json"),"keep");
      await writeFile(join(remoteRoot,name,"cases.jsonl"),"forget");
    }
    await writeFile(join(remoteRoot,"records.json"),"forget");
    const calls=[];
    let loseAck=false,lockBusy=true;
    const retry=()=>retryLearningCleanup({workspace,round,host,remoteBase,executeCommand:async(command,args)=>{
      assert.equal(command,"ssh");
      assert.equal(args.at(-2),"fixture");
      assert.ok(args.at(-1).includes(remoteRoot));
      calls.push(command);
      // Exercise the exact generated cleanup script in a private temporary
      // directory. No SSH connection or real model is used.
      assert.match(args.at(-1),/flock -n 9/);
      // macOS has no flock utility. Inject its success/busy return status
      // while running the real ownership, symlink and delete checks.
      const lock='flock(){ return '+(lockBusy?1:0)+'; }\n';
      await promisify(execFile)("/bin/sh",["-c",lock+args.at(-1)],{cwd:f.root});
      if(loseAck)throw Error("lost_acknowledgement");
    }});
    for(const changes of [{pid:process.pid},{remoteRoot:f.root},{remoteGroup:learningRemoteGroup("different")},{ownershipMarker:undefined}]){
      await save({...receipt,...changes});assert.equal(await retry(),false);
    }
    assert.equal(calls.length,0);
    await save(receipt);
    await assert.rejects(retry());
    await symlink(join(remoteRoot,"notes.json"),join(remoteRoot,ownershipMarker));
    await assert.rejects(retry());
    assert.equal(await readFile(join(remoteRoot,"records.json"),"utf8"),"forget");
    await rm(join(remoteRoot,ownershipMarker));
    await writeFile(join(remoteRoot,ownershipMarker),"");
    await assert.rejects(retry());
    assert.equal(await readFile(join(remoteRoot,"records.json"),"utf8"),"forget");
    lockBusy=false;
    loseAck=true;
    await assert.rejects(retry(),/lost_acknowledgement/);
    assert.equal(JSON.parse(await readFile(path,"utf8")).status,"pending");
    await assert.rejects(readFile(join(remoteRoot,"records.json")),{code:"ENOENT"});
    loseAck=false;
    assert.equal(await retry(),true);
    assert.equal(await retry(),false);
    assert.equal(JSON.parse(await readFile(path,"utf8")).status,"complete");
    assert.equal(await readFile(join(remoteRoot,"checkpoint/adapter/weights"),"utf8"),"keep");
    assert.equal(await readFile(join(remoteRoot,"notes.json"),"utf8"),"keep");
    for(const name of ["dataset",".intent-dataset-abcde123"]){
      assert.equal(await readFile(join(remoteRoot,name,"custom.json"),"utf8"),"keep");
      await assert.rejects(readFile(join(remoteRoot,name,"cases.jsonl")),{code:"ENOENT"});
    }
  } finally {await f.close();}
});

test("detached learning bridge reaps its local command after a hard parent exit",{skip:process.platform==="win32",timeout:10000},async()=>{
  const root=await mkdtemp(join(tmpdir(),"learning-parent-exit-"));
  const marker=join(root,"fixture-pids");
  const module=new URL("../services/records/src/learning-worker.mjs",import.meta.url).href;
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  let parent;
  try{
    // PATH contains only this fixture. Even if the shim fails, no real
    // ssh/scp can be launched by the detached test process.
    await writeFile(join(root,"ssh"),'#!/bin/sh\necho "$PPID $$" > "$TEST_PIDS"\nexec /bin/sleep 8\n',{mode:0o700});
    const script='import {learningBridge} from '+JSON.stringify(module)+';await learningBridge({workspace:process.env.PATH,round:"r010",host:"fixture",remoteBase:"/fixture"});';
    parent=spawn(process.execPath,["--input-type=module","-e",script],{env:{PATH:root,TEST_PIDS:marker},stdio:"ignore"});
    let ids;
    for(let i=0;i<120&&!ids;i++){
      await delay(25);
      const text=await readFile(marker,"utf8").catch(()=>"");
      if(/^\d+ \d+$/.test(text.trim()))ids=text.trim().split(" ").map(Number);
    }
    assert.ok(ids);
    const alive=pid=>{try{process.kill(pid,0);return true;}catch(error){if(error.code==="ESRCH")return false;throw error;}};
    assert.ok(ids.every(alive));
    parent.kill("SIGKILL");
    for(let i=0;i<100&&ids.some(alive);i++)await delay(25);
    assert.ok(ids.every(pid=>!alive(pid)),"detached bridge and shim exited");
  }finally{
    if(parent&&parent.exitCode===null&&parent.signalCode===null)parent.kill("SIGKILL");
    await rm(root,{recursive:true,force:true});
  }
});

test("a late shared download is scrubbed even when the round index is missing and sample ids collide",async()=>{
  const f=await fixture();
  try{
    const a=await meeting(f.repo),b=await meeting(f.repo);
    const dir=join(trainingWorkspace(f.repo,a.owner),"rounds","r010");
    await f.repo.insert({kind:"learning-training",id:trainingStateId(a.owner),owner:a.owner,status:"failed"});
    await mkdir(join(dir,"dataset"),{recursive:true});
    const rows=[a,b].map(record=>({source:{recordId:record.id},sample_id:"collision",text:record.id}));
    await writeFile(join(dir,"dataset/cases.jsonl"),rows.map(JSON.stringify).join("\n"));
    await writeFile(join(dir,"dataset/manifest.json"),JSON.stringify({record_splits:{[a.id]:"dev",[b.id]:"test"}}));
    const earlier={sample_id:"collision",note:"unattributed"};
    await writeFile(join(dir,"reviews.jsonl"),[earlier,{sample_id:"collision",recordId:a.id}].map(JSON.stringify).join("\n"));
    await f.repo.change(a.id,row=>{row.deleted=true;});
    await purgeLearningRecord(f.repo,a);
    await purgeLearningRecord(f.repo,a);
    assert.deepEqual(JSON.parse(await readFile(join(dir,"dataset/cases.jsonl"),"utf8")),rows[1]);
    assert.deepEqual(JSON.parse(await readFile(join(dir,"reviews.jsonl"),"utf8")),earlier);
    assert.deepEqual(JSON.parse(await readFile(join(dir,"dataset/manifest.json"),"utf8")).record_splits,{[b.id]:"test"});
  }finally{await f.close();}
});

test("a blocked cleanup rotates so other pending receipts run without touching a live bridge",async()=>{
  const {learningRemoteGroup}=await import("../scripts/alpha-learning/run.mjs");
  const f=await fixture();
  try{
    const account=await meeting(f.repo),workspace=trainingWorkspace(f.repo,account.owner);
    const target={host:"fixture",remoteBase:"/fixture"};
    const group=learningRemoteGroup(workspace);
    for(const round of ["r001","r002","r003"]){
      const dir=join(workspace,"rounds",round);
      await mkdir(dir,{recursive:true});
      await writeFile(join(dir,"remote-cleanup.json"),JSON.stringify({round,host:target.host,
        remoteGroup:group,remoteRoot:target.remoteBase+"/learning/"+group+"-"+round,
        ownershipMarker:".lingji-"+randomUUID(),status:"pending",pid:round==="r003"?process.pid:null}));
    }
    const commands=[];
    const recover=()=>recoverLearningCleanup(f.repo,target,async(_cmd,args)=>{
      commands.push(args.at(-1));
      if(commands.length===1)throw Error("offline");
    });
    assert.deepEqual(await recover(),{completed:0,failed:1});
    const second=await recover();
    assert.equal(second.completed,2);
    assert.equal(second.busy,true);
    assert.equal(commands.length,3);
    assert.notEqual(commands[0],commands[1]);
    assert.equal(commands[0],commands[2]);
    assert.ok(commands.every(script=>!script.includes("-r003")));
  }finally{await f.close();}
});

test("an invalid parent is rejected before any transfer or source processing",async()=>{
  const {runLearningRound,learningRemoteGroup}=await import("../scripts/alpha-learning/run.mjs");
  const f=await fixture();
  try{
    const workspace=trainingWorkspace(f.repo,"synthetic-owner"),parent="r001",host="fixture",remoteBase="/fixture";
    const dir=join(workspace,"rounds",parent),remoteGroup=learningRemoteGroup(workspace);
    const remoteRoot=remoteBase+"/learning/"+remoteGroup+"-"+parent;
    const meta={remoteGroup,remoteRoot,round:parent,status:"已完成",host,remoteBase};
    const report={roundId:parent,status:"complete",trained:true,promotionAllowed:true};
    const cleanup={round:parent,remoteRoot,status:"complete",keepAdapter:true};
    await mkdir(join(dir,"checkpoint"),{recursive:true});
    await writeFile(join(dir,"checkpoint/lora-training-report.json"),JSON.stringify({adapter_sha256:"a".repeat(64)}));
    const foreign=learningRemoteGroup(join(workspace,"foreign"));
    let number=1,transfers=0;
    for(const [metadata,approval,receipt] of [
      [{host:"different"}],[{remoteBase:"/elsewhere"}],[{round:"r999"}],
      [{remoteRoot:"/another/round"}],[{remoteGroup:foreign,remoteRoot:remoteBase+"/learning/"+foreign+"-"+parent}],
      [{remoteGroup:"legacy"}],[{}, {promotionAllowed:false}],[{}, {roundId:"r008"}],
      [{},{},{status:"pending"}],[{},{},{keepAdapter:false}],[{},{},{ownershipMarker:"invalid"}],
      [{},{},{host:"different",remoteGroup}]
    ]){
      await writeFile(join(dir,"round.json"),JSON.stringify({...meta,...metadata}));
      await writeFile(join(dir,"round-report.json"),JSON.stringify({...report,...approval}));
      await writeFile(join(dir,"remote-cleanup.json"),JSON.stringify({...cleanup,...receipt}));
      await assert.rejects(runLearningRound({workspace,parent,host,remoteBase,round:"r"+String(++number).padStart(3,"0"),
        inputBundle:join(workspace,"never-read"),executeCommand:async()=>{transfers++;}}),/learning_parent_unverified/);
    }
    assert.equal(transfers,0);
  }finally{await f.close();}
});

for(const legacy of [false,true])test("approved adapter stays pinned while a new round owns its receipt and downloads only results, legacy="+legacy,{skip:process.platform==="win32"},async()=>{
  const {runLearningRound,learningRemoteGroup,retryLearningCleanup}=await import("../scripts/alpha-learning/run.mjs");
  const f=await fixture();
  try{
    const record=await meeting(f.repo),workspace=trainingWorkspace(f.repo,record.owner);
    const current=learningRemoteGroup(workspace),host="fixture",remoteBase=await realpath(f.root);
    const parent="r001",round="r002",remoteGroup=current.replace(/^alpha-\d{8}/,"alpha-20010101");
    const previous=join(workspace,"rounds",parent),dir=join(workspace,"rounds",round);
    const remoteRoot=join(remoteBase,"learning",remoteGroup+"-"+parent);
    const ownershipMarker=".lingji-"+randomUUID(),adapter=join(remoteRoot,"checkpoint","adapter");
    const inputBundle=join(workspace,"inputs",round+"-"+randomUUID());
    const save=(path,value)=>writeFile(path,JSON.stringify(value));
    for(const path of [join(previous,"checkpoint"),adapter,inputBundle])await mkdir(path,{recursive:true});
    const savedBase=legacy?remoteBase+"/":remoteBase;
    const savedRoot=savedBase+"/learning/"+remoteGroup+"-"+parent;
    await save(join(previous,"round.json"),{round:parent,host,remoteBase:savedBase,remoteRoot:savedRoot,remoteGroup,status:"已完成"});
    await save(join(previous,"round-report.json"),{roundId:parent,status:"complete",trained:true,promotionAllowed:true});
    await save(join(previous,"remote-cleanup.json"),{round:parent,remoteRoot:savedRoot,status:"complete",keepAdapter:true,
      ...(!legacy?{host,remoteGroup,ownershipMarker}:{})});
    await save(join(previous,"checkpoint/lora-training-report.json"),{adapter_sha256:createHash("sha256").update("approved").digest("hex")});
    if(!legacy)await writeFile(join(remoteRoot,ownershipMarker),"");
    await save(join(adapter,"adapter_config.json"),{});
    await writeFile(join(adapter,"adapter_model.safetensors"),"approved");
    await save(join(inputBundle,"records.json"),{records:[record]});
    await save(join(inputBundle,"registry.json"),{[record.id]:{root:f.root}});
    for(const name of ["asr-candidates.jsonl","reviews.jsonl"])await writeFile(join(inputBundle,name),"");
    await save(join(inputBundle,"split-map.json"),{[record.id]:"train"});
    const receipt=join(dir,"remote-cleanup.json");
    let verified=false,downloaded=false;
    const executeCommand=async(command,args)=>{
      if(command==="ssh"){
        const script=args.at(-1);
        if(script.includes(".learning-gpu.lock")){
          assert.ok(script.includes(adapter));
          const check=script.replaceAll("'\\''","'").match(/\(\nset -e\ncd -P [^\n]+\n[\s\S]+?\n\)/)?.[0];
          assert.ok(check?.includes("sha256sum"));
          // Run just the generated read-only adapter verification against the
          // synthetic directory. Never execute a remote command or model.
          await promisify(execFile)("/bin/sh",["-c",check],{cwd:f.root});
          await writeFile(join(adapter,"adapter_model.safetensors"),"replaced");
          await assert.rejects(promisify(execFile)("/bin/sh",["-c",check],{cwd:f.root}));
          verified=true;
        }
        if(script.includes("rm -f -- records.json")){
          assert.ok(script.includes(current+"-"+round));
          // Simulate a damaged receipt followed by transport loss. Recovery
          // must not rely on rereading a JSON file that is already corrupt.
          await writeFile(receipt,"{");
          throw Error("lost_cleanup_reply");
        }
        return;
      }
      assert.equal(command,"scp");
      const destination=args.at(-1);
      if(destination===join(dir,"prelabel"))await writeFile(join(destination,"cases.jsonl"),"");
      if(destination===join(dir,"dataset"))await writeFile(join(destination,"train.jsonl"),'{"family":"asr"}\n{"family":"intent"}\n');
      if(destination===dir||destination===join(dir,"checkpoint")){
        const sources=args.filter(arg=>arg.startsWith(host+":"));
        assert.ok(sources.length>=2);
        assert.ok(sources.every(source=>!source.includes("*")&&!/\/(remote-cleanup|round|records)\.json$/.test(source)));
        if(destination===dir){
          assert.ok(sources.some(source=>source.endsWith("/round-report.json")));
          await save(join(dir,"round-report.json"),{roundId:round,status:"complete",trained:true,promotionAllowed:true});
          downloaded=true;
        }
      }
    };
    await assert.rejects(runLearningRound({workspace,inputBundle,round,parent,host,remoteBase:savedBase,executeCommand}),/lost_cleanup_reply/);
    assert.ok(verified&&downloaded);
    const pending=JSON.parse(await readFile(receipt,"utf8"));
    assert.equal(pending.status,"pending");assert.equal(pending.pid,null);
    assert.equal(pending.remoteGroup,current);assert.notEqual(pending.ownershipMarker,ownershipMarker);
    assert.equal(await retryLearningCleanup({workspace,round,host,remoteBase,executeCommand:async(_,args)=>{
      assert.ok(args.at(-1).includes(pending.ownershipMarker));
      assert.ok(!args.at(-1).includes(ownershipMarker));
    }}),true);
    assert.equal(JSON.parse(await readFile(receipt,"utf8")).status,"complete");
  }finally{await f.close();}
});

test("a linked workspace cannot create an output round outside the selected directory",{skip:process.platform==="win32"},async()=>{
  const {runLearningRound}=await import("../scripts/alpha-learning/run.mjs");
  const f=await fixture();
  try{
    const outside=join(f.root,"unrelated"),workspace=join(f.root,"linked");
    await mkdir(outside);
    await symlink(outside,workspace,"dir");
    await assert.rejects(runLearningRound({workspace,round:"r001",host:"fixture",remoteBase:"/fixture",
      executeCommand:()=>assert.fail("no transport should run")}),/learning_unsafe_workspace/);
    await assert.rejects(realpath(join(outside,"rounds")),{code:"ENOENT"});
  }finally{await f.close();}
});

test("restoring a cleanup target invalidates idle and backoff schedules without a restart",async()=>{
  const {learningServiceFor}=await import("../services/records/src/learning-service.mjs");
  const {learningRemoteGroup}=await import("../scripts/alpha-learning/run.mjs");
  const f=await fixture();
  try{
    const workspace=trainingWorkspace(f.repo,"fixture-owner"),round="r001",dir=join(workspace,"rounds",round);
    const remoteGroup=learningRemoteGroup(workspace),host="fixture",remoteBase="/fixture";
    const selected={LEARNING_SSH_HOST:host,LEARNING_REMOTE_BASE:remoteBase};
    const other={...selected,LEARNING_REMOTE_BASE:"/another"};
    const receipt=join(dir,"remote-cleanup.json");
    await mkdir(dir,{recursive:true});
    await writeFile(receipt,JSON.stringify({host,round,remoteGroup,remoteRoot:remoteBase+"/learning/"+remoteGroup+"-"+round,
      ownershipMarker:".lingji-"+randomUUID(),pid:null,status:"pending"}));
    let calls=0,probes=0;
    learningServiceFor(f.repo,async()=>{probes++;return false;});
    const cycle=config=>runLearningCycle(f.repo,{learningCleanupCommand:async(command,args)=>{
      assert.equal(command,"ssh");
      assert.equal(args.at(-2),host);
      calls++;
      if(calls===1)throw Error("offline");
    }},config);
    const check=config=>checkLearningCleanup(f.repo,config);
    assert.equal(check({}),true);
    await cycle({});
    assert.equal(check({}),false);
    assert.equal(check(other),true);
    await cycle(other);
    assert.equal(calls,0);
    for(let i=0;i<50;i++)assert.equal(check(other),false);
    assert.equal(probes,2);
    assert.equal(check(selected),true);
    await cycle(selected);
    assert.equal(calls,1);assert.equal(check(selected),false);
    assert.equal(check({}),true);
    await cycle({});
    assert.equal(calls,1);
    assert.equal(check(selected),true);
    await cycle(selected);
    assert.equal(calls,2);
    assert.equal(check({...selected,LEARNING_REMOTE_BASE:"/fixture/"}),false);
    assert.equal(JSON.parse(await readFile(receipt,"utf8")).status,"complete");
  }finally{await f.close();}
});

test("concurrent source withdrawals cannot resurrect records in the same interrupted bundle",async()=>{
  const {forgetLearningScratch}=await import("../scripts/alpha-learning/review-store.mjs");
  const root=await mkdtemp(join(tmpdir(),"learning-withdraw-"));
  try{
    const dir=join(root,"inputs","r001-"+randomUUID()),ids=Array.from({length:9},()=>randomUUID());
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,"records.json"),JSON.stringify({records:ids.map(id=>({id}))}));
    await writeFile(join(dir,"registry.json"),JSON.stringify(Object.fromEntries(ids.map(id=>[id,{}]))));
    const feedback=ids.map(recordId=>({recordId}));
    await writeFile(join(dir,"reviews.jsonl"),feedback.map(JSON.stringify).join("\n"));
    await Promise.all(ids.slice(0,-1).map(id=>forgetLearningScratch(root,id)));
    assert.deepEqual(JSON.parse(await readFile(join(dir,"records.json"),"utf8")).records,[{id:ids.at(-1)}]);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(join(dir,"registry.json"),"utf8"))),[ids.at(-1)]);
    assert.deepEqual(JSON.parse(await readFile(join(dir,"reviews.jsonl"),"utf8")),feedback.at(-1));
  }finally{await rm(root,{recursive:true,force:true});}
});

for(const point of ["before-bridge","changed-source","before-review","during-preparation","before-download"]){
  test("withdrawal fences the next transfer at "+point,async()=>{
    const {runLearningRound}=await import("../scripts/alpha-learning/run.mjs");
    const f=await fixture();
    try{
      const record=await meeting(f.repo),workspace=trainingWorkspace(f.repo,record.owner),round="r001";
      const inputBundle=join(workspace,"inputs",round+"-"+randomUUID());
      const dir=join(workspace,"rounds",round);
      await mkdir(inputBundle,{recursive:true});
      await writeFile(join(inputBundle,"records.json"),JSON.stringify({records:[record]}));
      await writeFile(join(inputBundle,"registry.json"),JSON.stringify({[record.id]:{root:f.root}}));
      await writeFile(join(inputBundle,"asr-candidates.jsonl"),"");
      await writeFile(join(inputBundle,"reviews.jsonl"),JSON.stringify({recordId:record.id,note:"private"}));
      const changed=["before-bridge","changed-source"].includes(point);
      if(changed)await writeFile(join(inputBundle,"manifest.json"),JSON.stringify({
        schema:"alpha-human-approved-v1",approvedSourceCount:point==="before-bridge"?2:1,
        approvedSourceDigest:"a".repeat(64),planHash:"fixture"}));
      const sent=[];
      let revoked=changed;
      const revoke=async()=>{revoked=true;await f.repo.change(record.id,row=>{row.deleted=true;});};
      const executeCommand=async(command,args)=>{
        const destination=args.at(-1);
        if(command==="ssh"){
          if(point==="before-download"&&destination.includes(".learning-gpu.lock"))await revoke();
          return;
        }
        if(revoked)sent.push(destination);
        if(point==="before-review"&&destination.endsWith("/teacher.jsonl"))await revoke();
        if(destination===join(dir,"prelabel")){
          await writeFile(join(destination,"cases.jsonl"),"");
          await writeFile(join(destination,"manifest.json"),"{}");
          if(point==="during-preparation")await revoke();
        }
        if(destination===join(dir,"dataset"))await writeFile(join(destination,"train.jsonl"),"");
        if(destination===dir)await writeFile(join(destination,"round-report.json"),"{}");
      };
      await assert.rejects(runLearningRound({workspace,inputBundle,round,host:"fixture",remoteBase:"/fixture",
        prepareOnly:point==="during-preparation",executeCommand}),/learning_approval_changed/);
      assert.ok(revoked);
      assert.deepEqual(sent,[]);
      if(!changed)
        assert.equal(JSON.parse(await readFile(join(dir,"remote-cleanup.json"),"utf8")).status,"complete");
    }finally{await f.close();}
  });
}

test("failed mkdir cleanup reconciles absent rounds but never a dangling or redirected directory",{skip:process.platform==="win32"},async()=>{
  const {runLearningRound,retryLearningCleanup}=await import("../scripts/alpha-learning/run.mjs");
  const f=await fixture();
  try{
    const record=await meeting(f.repo),workspace=trainingWorkspace(f.repo,record.owner),round="r001",host="fixture";
    const inputBundle=join(workspace,"inputs",round+"-"+randomUUID()),remoteBase=await realpath(f.root);
    await mkdir(inputBundle,{recursive:true});
    await writeFile(join(inputBundle,"records.json"),JSON.stringify({records:[record]}));
    await writeFile(join(inputBundle,"registry.json"),JSON.stringify({[record.id]:{root:f.root}}));
    await writeFile(join(inputBundle,"asr-candidates.jsonl"),"");
    const options={workspace,round,remoteBase,host};
    await assert.rejects(runLearningRound({...options,inputBundle,executeCommand:async(command,args)=>{
      assert.equal(command,"ssh");if(args.at(-1).includes("mkdir -p"))throw Error("mkdir_denied");
    }}),/mkdir_denied/);
    const path=join(workspace,"rounds",round,"remote-cleanup.json");
    const pending=JSON.parse(await readFile(path,"utf8"));
    assert.equal(pending.status,"pending");assert.equal(pending.pid,null);
    const retry=()=>retryLearningCleanup({...options,executeCommand:async(command,args)=>{
      assert.equal(command,"ssh");
      await promisify(execFile)("/bin/sh",["-c",args.at(-1)],{cwd:f.root});
    }});
    const parent=join(remoteBase,"learning");
    await symlink(join(remoteBase,"missing"),parent);
    await assert.rejects(retry());
    await rm(parent);
    assert.equal(await retry(),true);
    await mkdir(parent);
    await writeFile(path,JSON.stringify(pending));
    await symlink(join(remoteBase,"missing"),pending.remoteRoot);
    await assert.rejects(retry());
    await rm(pending.remoteRoot);
    assert.equal(await retry(),true);
    assert.equal(await retry(),false);
    assert.equal(JSON.parse(await readFile(path,"utf8")).status,"complete");
  }finally{await f.close();}
});

test("a damaged preparation removes only its own meeting and invalidates stale training consent",async()=>{
  const f=await fixture();
  try {
    const first=await meeting(f.repo),second=await meeting(f.repo);
    for(const record of [first,second]){
      await processLearningRecord(f.repo,record.id,{learningPreparation:opts=>prepared(f.repo,opts)});
      const workspace=learningWorkspace(f.repo,record.id);
      await saveReviews(workspace,"r001",reviewed(cases(await f.repo.get(record.id))));
    }
    const before=await trainingCorpus(f.repo,first.owner);
    assert.equal(before.records.length,2);
    const dir=join(learningWorkspace(f.repo,first.id),"rounds/r001");
    const path=join(dir,"dataset/asr-candidates.jsonl");
    for(const damaged of [null,"{","null"]){
      if(damaged===null)await rm(path);else await writeFile(path,damaged);
      const corpus=await trainingCorpus(f.repo,first.owner);
      assert.equal(corpus.plan.unavailableMeetings,1);
      assert.deepEqual(corpus.records.map(row=>row.id),[second.id]);
      assert.ok(corpus.plan.ready);
      assert.notEqual(corpus.plan.planHash,before.plan.planHash);
      await assert.rejects(queueHumanTraining(f.repo,first.owner,{confirmed:true,planHash:before.plan.planHash}),{code:"human_review_required"});
    }
  }finally{await f.close();}
});

test("the bridge waits for brief SQLite writer locks on snapshots and header projections",{timeout:12000},async()=>{
  const {runLearningRound}=await import("../scripts/alpha-learning/run.mjs");
  const {DatabaseSync}=await import("node:sqlite");
  const f=await fixture();
  try{
    const record=await meeting(f.repo),workspace=trainingWorkspace(f.repo,record.owner),round="r001";
    const inputBundle=join(workspace,"inputs",round+"-"+randomUUID());
    await mkdir(inputBundle,{recursive:true});
    const db=new DatabaseSync(join(f.root,"records.sqlite"));
    const path=join(inputBundle,"records.sqlite");
    try {db.prepare("VACUUM INTO ?").run(path);} finally {db.close();}
    await writeFile(join(inputBundle,"records.json"),JSON.stringify({records:[record]}));
    await writeFile(join(inputBundle,"registry.json"),JSON.stringify({[record.id]:{root:inputBundle}}));
    await writeFile(join(inputBundle,"asr-candidates.jsonl"),"");
    let locks=0;
    const lock=()=>new Promise((resolve,reject)=>{
      const script="import {DatabaseSync} from 'node:sqlite';const db=new DatabaseSync(process.argv[1]);db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');process.stdout.write('ready');setTimeout(()=>db.close(),160);";
      const child=spawn(process.execPath,["--input-type=module","-e",script,path],{stdio:["ignore","pipe","ignore"]});
      child.once("error",reject);
      child.once("exit",code=>{if(code)reject(Error("lock failed"));});
      child.stdout.once("data",()=>{locks++;resolve();});
    });
    await assert.rejects(runLearningRound({workspace,inputBundle,round,host:"fixture",remoteBase:"/fixture",executeCommand:async(command,args)=>{
      if(command==="ssh"&&args.at(-1).startsWith("test -x "))await lock();
      if(command==="scp"&&args.at(-2).endsWith("/runtime-manifest.json"))await lock();
      if(command==="scp"&&args.at(-2).endsWith("/records.json"))throw Error("source_rechecked");
    }}),/source_rechecked/);
    assert.equal(locks,2);
  }finally{await f.close();}
});
