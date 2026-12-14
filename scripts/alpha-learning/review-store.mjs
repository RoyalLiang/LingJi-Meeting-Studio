import { readFile, writeFile, rename, appendFile, readdir, lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
export const reviewRoundPattern = /^r\d{3,6}$/;
export const readJson = (path) => readFile(path, "utf8").then(JSON.parse);
export const readLines = (path) =>
  readFile(path, "utf8").then((text) =>
    text.split("\n").filter(Boolean).map(JSON.parse),
  );
const optional = async (path, reader, fallback) => {
  try {
    return await reader(path);
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
};
export function roundDirectory(workspace, name) {
  if (!reviewRoundPattern.test(name || "")) throw Error("invalid_round");
  return join(workspace, "rounds", name);
}
export async function loadReviewRound(workspace, name) {
  const dir = roundDirectory(workspace, name);
  let cases;
  for (const file of [
    "annotation-results.jsonl",
    "dataset/cases.jsonl",
    "prelabel/cases.jsonl",
  ]) {
    cases = await optional(join(dir, file), readLines, null);
    if (cases) break;
  }
  if (!cases) cases = [];
  const reviews = await optional(join(dir, "reviews.jsonl"), readLines, []);
  const byId = new Map(reviews.map((row) => [row.sample_id, row]));
  const records = await optional(join(dir, "records.json"), readJson, {
    records: [],
  });
  const byRecord = new Map(
    records.records.map((record) => [record.id, record]),
  );
  cases = cases.map((row) => {
    const record = byRecord.get(row.source.recordId),
      focus = record?.segments.find(
        (segment) => segment.id === row.source.focus.segmentId,
      ),
      review = byId.get(row.sample_id);
    return {
      ...row,
      display: {
        ...row.display,
        ...(record?.title ? { meetingTitle: record.title } : {}),
        ...(focus ? { startMs: focus.startMs, endMs: focus.endMs } : {}),
      },
      target: row.target ?? null,
      ...(review?.input_hash === row.input_hash ? review : {}),
    };
  });
  return {
    cases,
    report: await optional(join(dir, "round-report.json"), readJson, null),
    meta: await optional(join(dir, "round.json"), readJson, {}),
  };
}
const queues = new Map();
async function serialized(dir, action) {
  const pending = (queues.get(dir) || Promise.resolve()).catch(() => {}).then(action);
  queues.set(dir, pending);
  try { return await pending; }
  finally { if (queues.get(dir) === pending) queues.delete(dir); }
}
async function replaceFile(path,text){
  const temporary=path+"."+randomUUID()+".tmp";
  try{
    await writeFile(temporary,text,{mode:0o600,flag:"wx"});
    await rename(temporary,path);
  }finally{await rm(temporary,{force:true});}
}
async function checkPath(path){
  const info=await optional(path,lstat,null);
  if(info?.isSymbolicLink())throw Object.assign(Error("learning_unsafe_workspace"),{code:"learning_unsafe_workspace"});
}
// Legacy interrupted launches can leave shared plaintext outside rounds/. Only
// touch documented artifacts with an exact source match. Never delete a folder.
export async function forgetLearningScratch(workspace,recordId){
  // Audio workers may withdraw several meetings from the same shared
  // bundle concurrently. Serialize the complete read/filter/replace cycle.
  const scrub=dir=>serialized(dir,async()=>{
    await checkPath(dir);
    const read=async(name,reader)=>{
      const path=join(dir,name);
      await checkPath(path);
      return optional(path,reader,null);
    };
    const snapshot=await read("records.json",readJson);
    for(const name of ["candidates.jsonl","asr-candidates.jsonl","reviews.jsonl"]){
      const rows=await read(name,readLines);
      if(!rows)continue;
      const kept=rows.filter(row=>{
        if(row.source?.recordId&&row.recordId&&row.source.recordId!==row.recordId)return true;
        return (row.source?.recordId||row.recordId)!==recordId;
      });
      if(kept.length!==rows.length)await replaceFile(join(dir,name),kept.map(row=>JSON.stringify(row)+"\n").join(""));
    }
    for(const name of ["registry.json","split-map.json"]){
      const map=await read(name,readJson);
      if(!map||!Object.hasOwn(map,recordId))continue;
      delete map[recordId];await replaceFile(join(dir,name),JSON.stringify(map));
    }
    if(snapshot?.records?.some(row=>row.id===recordId)){
      snapshot.records=snapshot.records.filter(row=>row.id!==recordId);
      await replaceFile(join(dir,"records.json"),JSON.stringify(snapshot));
    }
  });
  for(const entry of await readdir(workspace,{withFileTypes:true})){
    if(!entry.isDirectory())continue;
    const dir=join(workspace,entry.name);
    if(/^(intake|asr)-r\d{3,6}$/.test(entry.name))await scrub(dir);
    if(entry.name==="inputs"){
      for(const input of await readdir(dir,{withFileTypes:true})){
        if(input.isDirectory()&&/^r\d{3,6}-[a-f0-9-]{36}$/.test(input.name))await scrub(join(dir,input.name));
      }
    }
  }
}
// A training round can contain records from several meetings. Remove only the
// specified record and its sample ids. Write the records index last for retries.
export async function forgetReviewRecord(workspace, name, recordId) {
  const dir=roundDirectory(workspace,name);
  return serialized(dir, async()=>{
    for(const name of ["records.json","dataset","prelabel"])await checkPath(join(dir,name));
    const snapshot=await optional(join(dir,"records.json"),readJson,null);
    // A partial download may have no records.json, or it may have been
    // scrubbed before the last incoming file landed. Trust explicit row
    // provenance first. An ambiguous sample id cannot remove a legacy review.
    const ids=new Set(),otherIds=new Set(),files=new Map();
    let changedAny=false;
    const matches=row=>(row.recordId||row.source?.recordId)===recordId&&
      (!row.source?.recordId||row.source.recordId===recordId);
    const indexes=["annotation-results.jsonl","dataset/cases.jsonl","prelabel/cases.jsonl"];
    for(const file of indexes){
      await checkPath(join(dir,file));
      const rows=await optional(join(dir,file),readLines,[]);
      for(const row of rows)if(row.sample_id)(matches(row)?ids:otherIds).add(row.sample_id);
      files.set(file,rows);
    }
    const replace=(file,text)=>{changedAny=true;return replaceFile(join(dir,file),text);};
    const keep=row=>(row.recordId||row.source?.recordId)?!matches(row):!ids.has(row.sample_id)||otherIds.has(row.sample_id);
    for(const folder of ["prelabel","dataset"]){
      for(const file of ["split-map.json","manifest.json"]){
        const path=join(dir,folder,file);
        await checkPath(path);
        const value=await optional(path,readJson,null);
        if(!value)continue;
        let changed=false;
        for(const map of file==="manifest.json"?[value.split_map,value.record_splits]:[value]){
          if(map&&Object.hasOwn(map,recordId)){delete map[recordId];changed=true;}
        }
        if(changed)await replace(folder+"/"+file,JSON.stringify(value));
      }
    }
    const sets=["train","dev","test","weak-test","review","label-audit","asr-candidates","effective-reviews","asr-supervision"];
    for(const file of ["reviews.jsonl","review-history.jsonl","reviews-input.jsonl","teacher.jsonl",
      "base-predictions.jsonl","adapter-predictions.jsonl","asr-candidates.jsonl",
      ...["prelabel","dataset"].flatMap(folder=>sets.map(set=>folder+"/"+set+".jsonl")),...indexes]){
      await checkPath(join(dir,file));
      const rows=files.get(file)||await optional(join(dir,file),readLines,[]);
      let changed=false;
      const filtered=[];
      for(const row of rows){
        if(!keep(row)){changed=true;continue;}
        if(Array.isArray(row.reviews)){
          const next=row.reviews.filter(keep);
          if(next.length!==row.reviews.length){changed=true;if(!next.length)continue;row.reviews=next;}
        }
        filtered.push(row);
      }
      if(changed)await replace(file,filtered.map(row=>JSON.stringify(row)+"\n").join(""));
    }
    if(snapshot?.records?.some(row=>row.id===recordId)){
      snapshot.records=snapshot.records.filter(row=>row.id!==recordId);
      await replace("records.json",JSON.stringify(snapshot));
    }
    return changedAny;
  });
}
export async function saveReviews(workspace, name, input) {
  const dir = roundDirectory(workspace, name),
    data = await loadReviewRound(workspace, name),
    lookup = new Map(data.cases.map((row) => [row.sample_id, row]));
  if (!Array.isArray(input) || !input.length || input.length > 12)
    throw Error("invalid_review_batch");
  const seen = new Set(),
    cleaned = [];
  for (const review of input) {
    const found = lookup.get(review?.sample_id);
    if (
      !found ||
      found.input_hash !== review.input_hash ||
      seen.has(review.sample_id)
    )
      throw Error("stale_review");
    seen.add(review.sample_id);
    const targets = Object.keys(
      Object.values(found.request.questions)[0].criteria,
    );
    if (
      ![...targets, "skip", "abstain"].includes(review.target) ||
      typeof review.reviewer !== "string" ||
      !review.reviewer.trim() ||
      review.reviewer.length > 80
    )
      throw Error("invalid_review");
    if (
      typeof review.correctedText !== "string" ||
      review.correctedText.length > 2000 ||
      typeof review.note !== "string" ||
      review.note.length > 2000
    )
      throw Error("invalid_review_text");
    if (found.family !== "asr" && review.correctedText)
      throw Error("correction_requires_asr_case");
    if (
      found.family === "asr" &&
      review.audioVerified === true &&
      !found.source.audioSha256
    )
      throw Error("audio_not_verified");
    cleaned.push({
      recordId: found.source.recordId,
      sample_id: found.sample_id,
      input_hash: found.input_hash,
      target: review.target,
      reviewer: review.reviewer.trim(),
      note: review.note,
      correctedText: review.correctedText,
      audioVerified: review.audioVerified === true,
      blindReview: review.blindReview === true,
      reviewedAt: new Date().toISOString(),
    });
  }
  await serialized(dir,async () => {
      const current=await loadReviewRound(workspace,name);
      const valid=new Map(current.cases.map(row=>[row.sample_id,row.input_hash]));
      if(cleaned.some(row=>valid.get(row.sample_id)!==row.input_hash))throw Error("stale_review");
      const rows = await optional(join(dir, "reviews.jsonl"), readLines, []),
        map = new Map(rows.map((row) => [row.sample_id, row]));
      for (const review of cleaned) map.set(review.sample_id, review);
      await appendFile(
        join(dir, "review-history.jsonl"),
        JSON.stringify({ eventId: randomUUID(), reviews: cleaned }) + "\n",
        { mode: 0o600 },
      );
      await replaceFile(join(dir,"reviews.jsonl"),
        [...map.values()].map(row=>JSON.stringify(row)+"\n").join(""));
    });
  return { saved: cleaned.length };
}
export function trainingPlan(cases) {
  const meetings = new Set();
  const counts = { intent: 0, asr: 0 },
    labels = [],
    evaluation = { intent: 0, asr: 0 }, evaluationBySplit = { dev:{intent:0,asr:0}, test:{intent:0,asr:0} };
  for (const row of cases) {
    if (
      !row.reviewer?.trim() ||
      !row.target ||
      ["skip", "abstain"].includes(row.target) ||
      row.rejected
    )
      continue;
    if (row.family === "asr" && (!row.audioVerified || !row.source.audioSha256))
      continue;
    meetings.add(row.source.recordId);
    labels.push(
      Object.fromEntries(
        [
          "sample_id",
          "input_hash",
          "target",
          "reviewer",
          "correctedText",
          "audioVerified",
          "blindReview",
        ].map((key) => [key, row[key] ?? null]),
      ),
    );
    if (row.split === "train") counts[row.family]++;
    else if (row.blindReview === true) { evaluation[row.family]++; if(evaluationBySplit[row.split])evaluationBySplit[row.split][row.family]++; }
  }
  labels.sort((a, b) => a.sample_id.localeCompare(b.sample_id));
  const planHash = createHash("sha256")
      .update(JSON.stringify(labels))
      .digest("hex"),
    ready = counts.intent > 0 && counts.asr > 0;
  return {
    planHash,
    ready,
    counts,
    evaluation: evaluation.intent + evaluation.asr,
    evaluationBySplit,
    meetings: meetings.size,
    labels,
    message: `仅使用 ${meetings.size} 场会议的人工确认标签：训练意图 ${counts.intent} 条、转录候选 ${counts.asr} 条；独立盲标评测 ${evaluation.intent + evaluation.asr} 条。${ready ? "" : " 两类任务均需至少一条可训练的人工标签。"}`,
  };
}
