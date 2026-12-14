import { DatabaseSync } from "node:sqlite";
import { flushAudioObject } from "../../services/records/src/audio-storage-sync.mjs";
import { spawn, execFile } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { readFile, writeFile, mkdir, stat, cp, lstat, rename, rm } from "node:fs/promises";
import { join, resolve, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { exportSnapshots, readSnapshot } from "./intake.mjs";
import { collectCandidates, teacherLabels } from "./providers.mjs";
import { learningServiceTarget, validLearningServiceTarget } from '../../packages/records/src/learning.mjs';

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = resolve(here, "../..");
export const learningRemoteGroup = (workspace) =>
  "alpha-" +
  new Date().toISOString().slice(0, 10).replaceAll("-", "") +
  "-" +
  createHash("sha256").update(resolve(workspace)).digest("hex").slice(0, 16);
export const shellQuote = (value) =>
  "'" + String(value).replace(/'/g, "'\\''") + "'";
const json = (path) => readFile(path, "utf8").then(JSON.parse);
const lines = (path) =>
  readFile(path, "utf8").then((text) =>
    text.split("\n").filter(Boolean).map(JSON.parse),
  );
const exists = (path) =>
  stat(path).then(
    () => true,
    () => false,
  );
const store = async (path, value) =>
  writeFile(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
const writeLines = async (path, values) =>
  writeFile(
    path,
    values.map((value) => JSON.stringify(value) + "\n").join(""),
    { mode: 0o600 },
  );

const tools = [
  "learning_data.py",
  "build_learning_round.py",
  "predict_learning.py",
  "score_learning.py",
  "finalize_learning_round.py",
  "train_lora.py",
  "intent_inputs.py",
  "build_dataset.py",
  "intent_policy.json",
  "quantized_runtime.py",
  "train_head.py",
];
const sshOptions=["-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","UpdateHostKeys=no","-o","ConnectTimeout=10"];
const activeCommands=new Set();
export const learningSourceDigest=records=>createHash("sha256")
  .update(JSON.stringify(records.map(row=>[row.id,row.generation,row.transcriptRevision])))
  .digest("hex");

// Recheck only the relevant row headers at every network boundary. Older
// SQLite stores may predate the projection and need the snapshot reader.
function sourceHeaders(root,ids){
  const db=new DatabaseSync(join(resolve(root),"records.sqlite"),{readOnly:true});
  try{
    db.exec("PRAGMA busy_timeout=5000");
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='record_feed_meta'").get()){
      db.exec("BEGIN");
      const lookup=db.prepare("SELECT json_extract(data,'$.analysisInput') AS value FROM record_feed_meta WHERE id=?");
      const headers=[...ids].map(id=>lookup.get(id)?.value);
      if(headers.every(Boolean))return headers.map(JSON.parse).filter(row=>row.kind==="record"&&!row.deleted&&Date.parse(row.deleteAt)>Date.now());
    }
  }finally{db.close();}
  return readSnapshot(root,Date.now(),ids);
}
const validMarker=value=>typeof value==="string"&&/^\.lingji-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
function ownsRound(item,workspace,round,host,remoteBase){
  return item?.host===host&&item.round===round&&typeof item.remoteGroup==="string"&&
    /^alpha-\d{8}-[a-f0-9]{16}$/.test(item.remoteGroup)&&
    item.remoteGroup.endsWith("-"+learningRemoteGroup(workspace).slice(-16))&&
    item.remoteRoot===remoteBase+"/learning/"+item.remoteGroup+"-"+round&&
    posix.normalize(item.remoteRoot)===item.remoteRoot;
}

async function parentAdapter(workspace,dir,previous,parent,host,remoteBase,required){
  // Local labels from a non-training round may still be used by the CLI.
  // A worker-approved parent, however, must never silently revert to base.
  const unverified=()=>{throw Error("learning_parent_unverified");};
  if(!required&&!await exists(join(dir,"checkpoint/lora-training-report.json")))return null;
  // Previously a trailing slash in the configured base produced a doubled
  // separator. Accept only that exact spelling for lookup, never expand
  // cleanup permissions or normalize arbitrary historical paths.
  const originalRoot=previous?.remoteRoot;
  if(typeof previous?.remoteBase==="string"&&previous.remoteBase.endsWith("/")&&
    previous.remoteBase.replace(/\/+$/,"")===remoteBase&&
    originalRoot===previous.remoteBase+"/learning/"+previous.remoteGroup+"-"+parent)
    previous={...previous,remoteBase,remoteRoot:remoteBase+"/learning/"+previous.remoteGroup+"-"+parent};
  if(!ownsRound(previous,workspace,parent,host,remoteBase)||previous.remoteBase!==remoteBase||
    previous.status!=="已完成")unverified();
  const read=async name=>{
    const path=join(dir,name);
    if(!(await lstat(path)).isFile())unverified();
    return json(path);
  };
  const report=await read("round-report.json");
  if(!required&&report.promotionAllowed!==true)return null;
  const cleanup=await read("remote-cleanup.json");
  if(report.roundId!==parent||report.status!=="complete"||report.trained!==true||
    report.promotionAllowed!==true||cleanup.status!=="complete"||cleanup.keepAdapter!==true||
    cleanup.round!==parent||cleanup.remoteRoot!==originalRoot||
    !(await lstat(join(dir,"checkpoint"))).isDirectory())unverified();
  const training=await read("checkpoint/lora-training-report.json");
  if(typeof training.adapter_sha256!=="string"||!/^[a-f0-9]{64}$/.test(training.adapter_sha256))unverified();
  // Old completed receipts omitted their random marker. Their adapter bytes
  // must still match the independently downloaded training report.
  const marker=cleanup.ownershipMarker;
  const legacy=marker===undefined&&cleanup.host===undefined&&cleanup.remoteGroup===undefined;
  if(!legacy&&(!validMarker(marker)||!ownsRound(cleanup,workspace,parent,host,remoteBase)))unverified();
  const path=previous.remoteRoot+"/checkpoint/adapter";
  const checks=[
    "set -e",
    "cd -P "+shellQuote(path),
    'test "$(pwd -P)" = '+shellQuote(path),
    "test ! -L adapter_config.json && test -f adapter_config.json || exit 1",
    "test ! -L adapter_model.safetensors && test -f adapter_model.safetensors || exit 1",
    ...(marker?["test -f "+shellQuote("../../"+marker)+" && test ! -L "+shellQuote("../../"+marker)+" || exit 1"]:[]),
    "printf '%s  adapter_model.safetensors\\n' "+training.adapter_sha256+" | sha256sum -c -",
  ];
  return {path,checks:"(\n"+checks.join("\n")+"\n)"};
}

// Persist authority before creating any remote plaintext. A path alone,
// including a legacy receipt, cannot authorize deletion.
async function receipt(dir, value) {
  const path=join(dir,"remote-cleanup.json");
  const temp=path+"."+randomUUID()+".tmp";
  try {
    await writeFile(temp,JSON.stringify(value)+"\n",{flag:"wx",mode:0o600,flush:true});
    await rename(temp,path);
    await flushAudioObject(path,dir);
  } finally { await rm(temp,{force:true}); }
}

async function cleanupRound(dir, pending, remote) {
  const root=shellQuote(pending.remoteRoot);
  const base=shellQuote(posix.dirname(posix.dirname(pending.remoteRoot)));
  const marker=shellQuote(pending.ownershipMarker);
  // Restrict cleanup to known outputs. Keep the marker for idempotence if
  // the connection drops after deletion but before acknowledgement. A
  // checkpoint adapter or unknown files must never be swept by a retry.
  await remote([
    "set -e",
    // mkdir may never have run. Only infer absence below a reachable,
    // canonical base. Never mistake a broken link or denied lookup for it.
    "cd -P "+base,
    'test "$(pwd -P)" = '+base,
    "test -x .",
    "test ! -L learning",
    "test -e learning || exit 0",
    "cd -P learning",
    'test "$(pwd -P)" = '+shellQuote(posix.dirname(pending.remoteRoot)),
    "test -x .",
    "test ! -L "+root,
    "test -e "+root+" || exit 0",
    "cd -P "+root,
    'test "$(pwd -P)" = '+root,
    "test -f "+marker+" && test ! -L "+marker+" || exit 1",
    "exec 9<"+marker,
    "flock -n 9",
    "test ! -L checkpoint",
    "rm -f -- records.json asr-candidates.jsonl splits.json reviews-input.jsonl teacher.jsonl annotation-results.jsonl runtime-manifest.json round-report.json base-predictions.jsonl adapter-predictions.jsonl base-predictions.report.json adapter-predictions.report.json base-scores.json adapter-scores.json checkpoint/lora-training-report.json checkpoint/lora-reload-report.json",
    // Discard only this live invocation's unpromoted adapter, never
    // historical weights encountered during startup recovery.
    ...(pending.pid===process.pid && pending.keepAdapter===false?[
      "test ! -L checkpoint/adapter",
      "rm -f -- checkpoint/adapter/adapter_model.safetensors checkpoint/adapter/adapter_config.json checkpoint/adapter/README.md",
    ]:[]),
    "test ! -L runtime",
    "rm -f -- "+tools.map(tool=>shellQuote("runtime/"+tool)).join(" "),
    "for dir in prelabel dataset .intent-dataset-????????; do",
    '  test ! -L "$dir"',
    '  if test -d "$dir"; then',
    '    for file in cases.jsonl train.jsonl dev.jsonl test.jsonl weak-test.jsonl review.jsonl label-audit.jsonl asr-candidates.jsonl effective-reviews.jsonl asr-supervision.jsonl split-map.json manifest.json; do',
    '      rm -f -- "$dir/$file"',
    "    done",
    "  fi",
    "done",
  ].join("\n"));
  await receipt(dir,{...pending,pid:null,status:"complete"});
}

const retryCommand=(command,args)=>new Promise((resolve,reject)=>{
  const child=execFile(command,args,{timeout:15000,killSignal:"SIGKILL",maxBuffer:16384,windowsHide:true},error=>error?reject(error):resolve());
  activeCommands.add(child);
  child.once("close",()=>activeCommands.delete(child));
});

export async function retryLearningCleanup({workspace,round,host,remoteBase,executeCommand=retryCommand,onBusy}) {
  if(!validLearningServiceTarget({host,remoteBase}) || !/^r\d{3,6}$/.test(round))return false;
  const dir=join(workspace,"rounds",round),path=join(dir,"remote-cleanup.json");
  let pending;
  try {
    for(const folder of [workspace,join(workspace,"rounds"),dir])if(!(await lstat(folder)).isDirectory())return false;
    const info=await lstat(path);
    if(!info.isFile()||info.size>4096)return false;
    pending=await json(path);
  } catch(error){if(error.code==="ENOENT")return false;throw error;}
  if(pending?.status!=="pending"||!ownsRound(pending,workspace,round,host,remoteBase)||
    !validMarker(pending.ownershipMarker))return false;
  if(pending.pid!==null){
    if(!Number.isSafeInteger(pending.pid)||pending.pid<=0)return false;
    try {process.kill(pending.pid,0);onBusy?.();return false;}
    catch(error){if(error.code!=="ESRCH")return false;}
  }
  await cleanupRound(dir,pending,script=>executeCommand("ssh",[...sshOptions,host,script]));
  return true;
}

async function execute(command, args, log) {
  const fd = openSync(log, "a", 0o600);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repo,
      stdio: ["ignore", fd, fd],
    });
    activeCommands.add(child);
    child.once("close",()=>activeCommands.delete(child));
    child.once("error", (error) => {
      closeSync(fd);
      reject(error);
    });
    child.once("exit", (code) => {
      closeSync(fd);
      code === 0 ? resolve() : reject(Error(command + "_failed_" + code));
    });
  });
}

// Human review needs frozen cases, not teacher labels or GPU predictions.
export async function finishPreparation(dir, round, meta) {
  await cp(join(dir, "prelabel"), join(dir, "dataset"), { recursive:true, errorOnExist:true, force:false });
  const cases = await lines(join(dir, "dataset/cases.jsonl"));
  const manifest = await json(join(dir, "dataset/manifest.json"));
  await writeLines(join(dir, "teacher.jsonl"), []);
  await writeLines(join(dir, "annotation-results.jsonl"), cases.map(row => ({ ...row,
    target:null, reviewer:"", audioVerified:false, blindReview:false, note:"", correctedText:"" })));
  const report = { roundId:round, status:"complete", shadowOnly:true, businessWrites:0,
    cases:cases.length, families:manifest.per_family, datasetCounts:manifest.counts,
    trained:false, goldTestReady:false, baseScores:null, adapterScores:null,
    preparation:"stored-transcript-human-review", qualityStatement:"Unreviewed source; no quality claim." };
  await store(join(dir, "round-report.json"), report);
  await store(join(dir, "round.json"), { ...meta, status:"已完成", completedAt:new Date().toISOString(), trainingSkipped:"人工标注前不运行训练或预测" });
  return report;
}

export async function runLearningRound({
  workspace = ".data/alpha-learning",
  round,
  parent,
  refresh = false,
  steps = 100,
  acceptSilver = false,
  prepareOnly = false,
  sourceRoots,
  recordIds,
  inputBundle,
  splitsFile,
  perRecord = 12,
  host = learningServiceTarget(process.env).host,
  remoteBase = learningServiceTarget(process.env).remoteBase,
  executeCommand = execute,
} = {}) {
  workspace = resolve(workspace);
  if(typeof remoteBase==="string")remoteBase=remoteBase.replace(/\/+$/,"");
  if (
    !/^r\d{3,6}$/.test(round || "") ||
    (parent && !/^r\d{3,6}$/.test(parent)) ||
    !Number.isInteger(steps) ||
    steps < 2 ||
    steps > 2000 ||
    !Number.isInteger(perRecord) ||
    perRecord < 1 ||
    perRecord > 1000 ||
    (recordIds &&
      (!Array.isArray(recordIds) ||
        recordIds.some((id) => !/^[a-f0-9-]{36}$/.test(id)))) ||
    !validLearningServiceTarget({host,remoteBase})
  )
    throw Error("invalid_learning_parameters");
  await mkdir(workspace,{recursive:true,mode:0o700});
  if(!(await lstat(workspace)).isDirectory())throw Error("learning_unsafe_workspace");
  await mkdir(join(workspace, "rounds"), { recursive: true, mode: 0o700 });
  if(!(await lstat(join(workspace,"rounds"))).isDirectory())
    throw Error("learning_unsafe_workspace");
  const dir = join(workspace, "rounds", round);
  await mkdir(dir, { recursive: false, mode: 0o700 });
  const log = join(dir, "bridge.log");
  let meta, createdRemote = false, keepAdapter = false, failed = false;
  const ownershipMarker=".lingji-"+randomUUID();
  let pending;
  const remote = (script) =>
    executeCommand(
      "ssh",
      [...sshOptions,host,script],
      log,
    );
  const upload = (source, destination) =>
    executeCommand("scp", [...sshOptions,source, host + ":" + destination], log);
  const download = (sources, destination) =>
    executeCommand("scp", [...sshOptions,...[sources].flat().map(source=>host+":"+source), destination], log);
  try {
    const parentDir=parent?join(workspace,"rounds",parent):null;
    if(parentDir&&(!(await lstat(parentDir)).isDirectory()||
      !(await lstat(join(parentDir,"round.json"))).isFile()))throw Error("learning_unsafe_workspace");
    const previous=parentDir?await json(join(parentDir,"round.json")):null;
    const adapter=parentDir?await parentAdapter(workspace,parentDir,previous,parent,host,remoteBase,Boolean(inputBundle)):null;
    // A new round always belongs to this workspace, including after a
    // migration. No inherited group can invalidate its recovery receipt.
    const group=learningRemoteGroup(workspace);
    const remoteRoot = remoteBase + "/learning/" + group + "-" + round;
    const intake =
      inputBundle || refresh || !previous ? "intake-" + round : previous.intake;
    const asr =
      inputBundle || refresh || !previous ? "asr-" + round : previous.asr;
    if (!/^[a-zA-Z0-9_-]+$/.test(intake) || !/^[a-zA-Z0-9_-]+$/.test(asr))
      throw Error("invalid_source_names");
    meta = {
      round,
      parent: parent || null,
      intake,
      asr,
      remoteGroup: group,
      remoteRoot,
      remoteBase,
      host,
      status: "运行中",
      steps,
      acceptSilver,
      prepareOnly,
      perRecord,
      startedAt: new Date().toISOString(),
    };
    await store(join(dir, "round.json"), meta);
    await remote(
      "test -x " +
        shellQuote(remoteBase + "/.venv/bin/python") +
        " && test -d " +
        shellQuote(remoteBase + "/model/tokenizer"),
    );
    // A worker-owned input bundle is immutable. Do not create or remove
    // lookalike scratch directories that may predate this invocation.
    if (!inputBundle && (refresh || !previous)) {
        await exportSnapshots(
          sourceRoots || [
            join(
              homedir(),
              "Library/Application Support/com.tts.meeting/backend",
            ),
            join(repo, ".data/records"),
          ],
          join(workspace, intake),
          { recordIds },
        );
        await collectCandidates(join(workspace, intake), join(workspace, asr), {
          limit: prepareOnly ? 0 : 24,
          perRecord: prepareOnly ? 24 : 4,
          includeAll: prepareOnly,
        });
    }
    const sourceDir=inputBundle||join(workspace,intake);
    const original = (await json(join(sourceDir, "records.json"))).records;
    const registry = await json(join(sourceDir, "registry.json"));
    if(inputBundle){
      const manifest=await json(join(inputBundle,"manifest.json")).catch(error=>{
        if(error.code!=="ENOENT")throw error;
        return null;
      });
      // Legacy bundles predate these fields. A new bundle must still match
      // the exact approved sources if cleanup won the race before startup.
      if(manifest&&(Object.hasOwn(manifest,"approvedSourceCount")||Object.hasOwn(manifest,"approvedSourceDigest"))&&
        (manifest.approvedSourceCount!==original.length||manifest.approvedSourceDigest!==learningSourceDigest(original)))
        throw Error("learning_approval_changed");
    }
    const currentSources=(headersOnly=false)=>{
      const live=new Map();
      for(const root of new Set(Object.values(registry).map(value=>value.root))){
        const selected=new Set(original.filter(row=>registry[row.id]?.root===root).map(row=>row.id));
        for(const value of headersOnly?sourceHeaders(root,selected):readSnapshot(root,Date.now(),selected))live.set(value.id,value);
      }
      return original.filter(value=>{
        const current=live.get(value.id);
        return current && current.generation===value.generation && current.transcriptRevision===value.transcriptRevision;
      });
    };
    const records = currentSources();
    const assertCurrent=(full=false)=>{
      const current=new Set(currentSources(!full).map(row=>row.id));
      if(!records.length || records.some(row=>!current.has(row.id)) || (inputBundle && records.length!==original.length))
        throw Error("learning_approval_changed");
    };
    assertCurrent();
    const valid = new Set(records.map((value) => value.id));
    await store(join(dir, "records.json"), { records });
    const asrSource = inputBundle
      ? join(inputBundle, "asr-candidates.jsonl")
      : parentDir &&
          (await exists(join(parentDir, "dataset/asr-candidates.jsonl")))
        ? join(parentDir, "dataset/asr-candidates.jsonl")
        : join(workspace, asr, "candidates.jsonl");
    await writeLines(
      join(dir, "asr-candidates.jsonl"),
      (await lines(asrSource)).filter((value) => valid.has(value.recordId)),
    );
    pending={round,host,remoteGroup:group,remoteRoot,ownershipMarker,status:"pending",pid:process.pid};
    await receipt(dir,pending);
    await remote(
      "set -e\numask 077\nmkdir -p " +
        shellQuote(remoteBase + "/learning") +
        '\ntest "$(cd -P '+shellQuote(remoteBase+"/learning")+' && pwd -P)" = '+shellQuote(remoteBase+"/learning")+
        "\nmkdir " +
        shellQuote(remoteRoot) + "\n: > " + shellQuote(remoteRoot+"/"+ownershipMarker),
    );
    createdRemote=true;
    // If SSH drops while remote Python is writing, cleanup must wait for
    // that command to release this round's marker, including on a retry.
    const runRemote=script=>{
      assertCurrent();
      return remote("set -e\nexec 9<"+shellQuote(remoteRoot+"/"+ownershipMarker)+"\nflock -n 9\n"+script);
    };
    await remote("mkdir " + shellQuote(remoteRoot + "/runtime"));
    const runtimeHashes = {};
    for (const tool of tools) {
      runtimeHashes[tool] = createHash("sha256")
        .update(await readFile(join(repo, "tools/neohorse", tool)))
        .digest("hex");
      await upload(
        join(repo, "tools/neohorse", tool),
        remoteRoot + "/runtime/" + tool,
      );
    }
    await store(join(dir, "runtime-manifest.json"), {
      version: 1,
      files: runtimeHashes,
    });
    await upload(
      join(dir, "runtime-manifest.json"),
      remoteRoot + "/runtime-manifest.json",
    );
    for (const name of ["records.json", "asr-candidates.jsonl"]){
      assertCurrent();
      await upload(join(dir, name), remoteRoot + "/" + name);
    }
    let splits = "";
    if (parentDir || splitsFile || inputBundle) {
      const path = inputBundle
        ? join(inputBundle, "split-map.json")
        : splitsFile ||
          ((await exists(join(parentDir, "dataset/split-map.json")))
            ? join(parentDir, "dataset/split-map.json")
            : join(parentDir, "prelabel/split-map.json"));
      assertCurrent();
      await upload(path, remoteRoot + "/splits.json");
      splits = " --splits " + shellQuote(remoteRoot + "/splits.json");
    }
    const common =
      " --tokenizer " +
      shellQuote(remoteBase + "/model/tokenizer") +
      " --records " +
      shellQuote(remoteRoot + "/records.json") +
      " --asr-candidates " +
      shellQuote(remoteRoot + "/asr-candidates.jsonl") +
      splits +
      " --train-limit 2048 --per-record " +
      perRecord;
    await runRemote(
      "set -e\ncd " +
        shellQuote(remoteBase) +
        "\n.venv/bin/python -u " +
        shellQuote(remoteRoot + "/runtime/build_learning_round.py") +
        "" +
        common +
        " --output " +
        shellQuote(remoteRoot + "/prelabel"),
    );
    await mkdir(join(dir, "prelabel"), { mode: 0o700 });
    assertCurrent();
    await download(remoteRoot + "/prelabel/*", join(dir, "prelabel"));
    assertCurrent();
    if (prepareOnly) return await finishPreparation(dir, round, meta);
    const cases = await lines(join(dir, "prelabel/cases.jsonl")),
      lookup = new Map(cases.map((value) => [value.sample_id, value]));
    let teachers = [],
      reviews = [];
    if (inputBundle) {
      reviews = await lines(join(inputBundle, "reviews.jsonl"));
    } else if (parentDir && !refresh) {
      teachers = await lines(join(parentDir, "teacher.jsonl")).catch(() => []);
      const effective = await lines(
        join(parentDir, "dataset/effective-reviews.jsonl"),
      ).catch(() => []);
      const edited = await lines(join(parentDir, "reviews.jsonl")).catch(
        () => [],
      );
      reviews = [
        ...new Map(
          [...effective, ...edited].map((value) => [value.sample_id, value]),
        ).values(),
      ];
      teachers = teachers.filter(
        (value) => lookup.get(value.sample_id)?.input_hash === value.input_hash,
      );
      reviews = reviews.filter(
        (value) => lookup.get(value.sample_id)?.input_hash === value.input_hash,
      );
    } else {
      await teacherLabels(
        join(dir, "prelabel/cases.jsonl"),
        join(workspace, intake, "registry.json"),
        join(dir, "teacher.jsonl"),
        { limit: 96 },
      );
      teachers = await lines(join(dir, "teacher.jsonl"));
    }
    await writeLines(join(dir, "teacher.jsonl"), teachers);
    await writeLines(join(dir, "reviews-input.jsonl"), reviews);
    assertCurrent();
    await upload(join(dir, "teacher.jsonl"), remoteRoot + "/teacher.jsonl");
    assertCurrent();
    await upload(
      join(dir, "reviews-input.jsonl"),
      remoteRoot + "/reviews-input.jsonl",
    );
    const build =
      ".venv/bin/python -u " +
      shellQuote(remoteRoot + "/runtime/build_learning_round.py") +
      "" +
      common +
      " --teachers " +
      shellQuote(remoteRoot + "/teacher.jsonl") +
      " --reviews " +
      shellQuote(remoteRoot + "/reviews-input.jsonl") +
      (acceptSilver ? " --accept-silver" : "") +
      " --output " +
      shellQuote(remoteRoot + "/dataset");
    await runRemote("set -e\ncd " + shellQuote(remoteBase) + "\n" + build);
    await mkdir(join(dir, "dataset"), { mode: 0o700 });
    assertCurrent();
    await download(remoteRoot + "/dataset/*", join(dir, "dataset"));
    const train = await lines(join(dir, "dataset/train.jsonl"));
    const both =
      !prepareOnly && new Set(train.map((row) => row.family)).size === 2;
    const parentCheckpoint=adapter?.path;
    const baseline = parentCheckpoint
      ? " --adapter " + shellQuote(parentCheckpoint)
      : "";
    const commands = [
      "set -e",
      "cd " + shellQuote(remoteBase),
      ...(adapter?[adapter.checks]:[]),
      ".venv/bin/python -u " +
        shellQuote(remoteRoot + "/runtime/predict_learning.py") +
        " --model-dir " +
        shellQuote(remoteBase + "/model") +
        " --cases " +
        shellQuote(remoteRoot + "/dataset/cases.jsonl") +
        " --output " +
        shellQuote(remoteRoot + "/base-predictions.jsonl") +
        baseline,
    ];
    if (both) {
      commands.push(
        ".venv/bin/python -u " +
          shellQuote(remoteRoot + "/runtime/train_lora.py") +
          " --model-dir " +
          shellQuote(remoteBase + "/model") +
          " --dataset " +
          shellQuote(remoteRoot + "/dataset/train.jsonl") +
          " --output-dir " +
          shellQuote(remoteRoot + "/checkpoint") +
          " --max-examples 2048 --balance-families --steps " +
          Math.min(steps,train.length*2) +
          (parentCheckpoint
            ? " --resume-adapter " + shellQuote(parentCheckpoint)
            : ""),
      );
      commands.push(
        ".venv/bin/python -u " +
          shellQuote(remoteRoot + "/runtime/train_lora.py") +
          " --model-dir " +
          shellQuote(remoteBase + "/model") +
          " --dataset " +
          shellQuote(remoteRoot + "/dataset/train.jsonl") +
          " --output-dir " +
          shellQuote(remoteRoot + "/checkpoint") +
          " --max-examples 2048 --verify-only --predict-cases " +
          shellQuote(remoteRoot + "/dataset/cases.jsonl") +
          " --prediction-output " +
          shellQuote(remoteRoot + "/adapter-predictions.jsonl"),
      );
    }
    commands.push(
      ".venv/bin/python " +
        shellQuote(remoteRoot + "/runtime/score_learning.py") +
        " --cases " +
        shellQuote(remoteRoot + "/dataset/cases.jsonl") +
        " --predictions " +
        shellQuote(remoteRoot + "/base-predictions.jsonl") +
        " --datasets " +
        shellQuote(remoteRoot + "/dataset") +
        " --output " +
        shellQuote(remoteRoot + "/base-scores.json"),
    );
    if (both)
      commands.push(
        ".venv/bin/python " +
          shellQuote(remoteRoot + "/runtime/score_learning.py") +
          " --cases " +
          shellQuote(remoteRoot + "/dataset/cases.jsonl") +
          " --predictions " +
          shellQuote(remoteRoot + "/adapter-predictions.jsonl") +
          " --datasets " +
          shellQuote(remoteRoot + "/dataset") +
          " --output " +
          shellQuote(remoteRoot + "/adapter-scores.json"),
      );
    commands.push(
      ".venv/bin/python " +
        shellQuote(remoteRoot + "/runtime/finalize_learning_round.py") +
        " --root " +
        shellQuote(remoteRoot) +
        " --round-id " +
        shellQuote(round),
    );
    assertCurrent(true);
    await runRemote(
      "cd " +
        shellQuote(remoteBase) +
        "\nflock -n .learning-gpu.lock sh -c " +
        shellQuote(commands.join("\n")),
    );
    // Remote outputs cannot overwrite local-only round metadata, pending
    // cleanup authority or source snapshots that were scrubbed in flight.
    const outputs=["annotation-results.jsonl","round-report.json",
      "base-scores.json","base-predictions.jsonl","base-predictions.report.json"];
    if(both)outputs.push("adapter-scores.json","adapter-predictions.jsonl","adapter-predictions.report.json");
    assertCurrent();
    await download(outputs.map(name=>remoteRoot+"/"+name),dir);
    if (both) {
      await mkdir(join(dir, "checkpoint"), { mode: 0o700 });
      assertCurrent();
      await download(["lora-training-report.json","lora-reload-report.json"].map(
        name=>remoteRoot+"/checkpoint/"+name),join(dir,"checkpoint"));
    }
    const report = await json(join(dir, "round-report.json"));
    assertCurrent(true);
    if(report.roundId!==round||report.status!=="complete"||report.trained!==both)
      throw Error("invalid_learning_report");
    keepAdapter = report.trained === true && report.promotionAllowed === true;
    meta.status = "已完成";
    meta.completedAt = new Date().toISOString();
    meta.trainingSkipped = both ? null : "需要两个任务的有效训练标签";
    await store(join(dir, "round.json"), meta);
    console.log(
      JSON.stringify({
        round,
        cases: report.cases,
        trained: report.trained,
        updatesByFamily: report.updatesByFamily,
        goldTestReady: report.goldTestReady,
      }),
    );
    return report;
  } catch (error) {
    failed=true;
    if (meta)
      await store(join(dir, "round.json"), {
        ...meta,
        status: "失败",
        error: error.message,
        failedAt: new Date().toISOString(),
      });
    throw error;
  } finally {
    if(pending){
      pending.keepAdapter=keepAdapter;
      let cleanupConfirmed=false;
      try {
        try {
          if(createdRemote){
            await cleanupRound(dir,pending,remote);
            cleanupConfirmed=true;
          }
        } finally {
          // A live bridge is never eligible for background reclamation.
          if(!cleanupConfirmed)await receipt(dir,{...pending,pid:null});
        }
      } catch (error) {
        // Preserve the actual failure, e.g. withdrawal of training consent.
        // A cleanup-only failure still fails the bridge and queues recovery.
        if(!failed)throw error;
      }
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if(process.connected&&process.channel){
    // The worker starts this CLI with an IPC channel. A hard parent exit
    // closes it even if the detached bridge did not receive a signal.
    process.once("disconnect",()=>{
      for(const command of activeCommands)if(command.exitCode===null&&command.signalCode===null)command.kill("SIGKILL");
      process.exit(1);
    });
    process.channel.unref();
  }
  const args = process.argv.slice(2),
    options = {};
  const values = {
    "--workspace": "workspace",
    "--round": "round",
    "--parent": "parent",
    "--host": "host",
    "--remote-base": "remoteBase",
    "--input-bundle": "inputBundle",
    "--splits-file": "splitsFile",
  };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === "--accept-silver") options.acceptSilver = true;
    else if (key === "--prepare-only") options.prepareOnly = true;
    else if (key === "--refresh") options.refresh = true;
    else if (key === "--source-root") options.sourceRoots = [args[++i]];
    else if (key === "--record-id") options.recordIds = [args[++i]];
    else if (key === "--steps") options.steps = Number(args[++i]);
    else if (key === "--per-record") options.perRecord = Number(args[++i]);
    else if (values[key]) options[values[key]] = args[++i];
    else throw Error("Unknown learning option");
  }
  await runLearningRound(options);
}
