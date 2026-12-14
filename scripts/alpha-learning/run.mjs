import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { readFile, writeFile, mkdir, stat, cp } from "node:fs/promises";
import { join, resolve } from "node:path";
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

const activeCommands=new Set();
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
  await mkdir(join(workspace, "rounds"), { recursive: true, mode: 0o700 });
  const dir = join(workspace, "rounds", round);
  await mkdir(dir, { recursive: false, mode: 0o700 });
  const log = join(dir, "bridge.log");
  let meta, createdRemote = false, keepAdapter = false;
  const ownershipMarker=".lingji-"+randomUUID();
  const sshOptions=["-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","ConnectTimeout=10"];
  const remote = (script) =>
    executeCommand(
      "ssh",
      [...sshOptions,host,script],
      log,
    );
  const upload = (source, destination) =>
    executeCommand("scp", [...sshOptions,source, host + ":" + destination], log);
  const download = (source, destination) =>
    executeCommand("scp", [...sshOptions,host + ":" + source, destination], log);
  try {
    const previous = parent
      ? await json(join(workspace, "rounds", parent, "round.json"))
      : null;
    const group = previous?.remoteGroup || learningRemoteGroup(workspace);
    if (!/^[a-zA-Z0-9_-]+$/.test(group)) throw Error("invalid_remote_group");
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
    const currentSources=()=>{
      const live=new Map();
      for(const root of new Set(Object.values(registry).map(value=>value.root))){
        const selected=new Set(original.filter(row=>registry[row.id]?.root===root).map(row=>row.id));
        for(const value of readSnapshot(root,Date.now(),selected))live.set(value.id,value);
      }
      return original.filter(value=>{
        const current=live.get(value.id);
        return current && current.generation===value.generation && current.transcriptRevision===value.transcriptRevision;
      });
    };
    const records = currentSources();
    const assertCurrent=()=>{
      const current=new Set(currentSources().map(row=>row.id));
      if(!records.length || records.some(row=>!current.has(row.id)) || (inputBundle && records.length!==original.length))
        throw Error("learning_approval_changed");
    };
    assertCurrent();
    const valid = new Set(records.map((value) => value.id));
    await store(join(dir, "records.json"), { records });
    const parentDir = parent ? join(workspace, "rounds", parent) : null;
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
    await remote(
      "set -e\numask 077\nmkdir -p " +
        shellQuote(remoteBase + "/learning") +
        "\nmkdir " +
        shellQuote(remoteRoot) + "\n: > " + shellQuote(remoteRoot+"/"+ownershipMarker),
    );
    createdRemote=true;
    await store(join(dir,"remote-cleanup.json"),{round,remoteRoot,status:"pending"});
    await remote("mkdir " + shellQuote(remoteRoot + "/runtime"));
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
    await remote(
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
    await download(remoteRoot + "/prelabel/*", join(dir, "prelabel"));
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
    await remote("set -e\ncd " + shellQuote(remoteBase) + "\n" + build);
    await mkdir(join(dir, "dataset"), { mode: 0o700 });
    await download(remoteRoot + "/dataset/*", join(dir, "dataset"));
    const train = await lines(join(dir, "dataset/train.jsonl"));
    const both =
      !prepareOnly && new Set(train.map((row) => row.family)).size === 2;
    const parentCheckpoint =
      previous &&
      (await exists(join(parentDir, "checkpoint/lora-training-report.json")))
        ? previous.remoteRoot + "/checkpoint/adapter"
        : null;
    const baseline = parentCheckpoint
      ? " --adapter " + shellQuote(parentCheckpoint)
      : "";
    const commands = [
      "set -e",
      "cd " + shellQuote(remoteBase),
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
          " --max-examples 2048 --verify-only",
      );
      commands.push(
        ".venv/bin/python -u " +
          shellQuote(remoteRoot + "/runtime/predict_learning.py") +
          " --model-dir " +
          shellQuote(remoteBase + "/model") +
          " --cases " +
          shellQuote(remoteRoot + "/dataset/cases.jsonl") +
          " --output " +
          shellQuote(remoteRoot + "/adapter-predictions.jsonl") +
          " --adapter " +
          shellQuote(remoteRoot + "/checkpoint/adapter"),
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
    assertCurrent();
    await remote(
      "cd " +
        shellQuote(remoteBase) +
        "\nflock -n .learning-gpu.lock sh -c " +
        shellQuote(commands.join("\n")),
    );
    await download(remoteRoot + "/*.json*", dir);
    if (both) {
      await mkdir(join(dir, "checkpoint"), { mode: 0o700 });
      await download(
        remoteRoot + "/checkpoint/*.json",
        join(dir, "checkpoint"),
      );
    }
    const report = await json(join(dir, "round-report.json"));
    assertCurrent();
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
    if (meta)
      await store(join(dir, "round.json"), {
        ...meta,
        status: "失败",
        error: error.message,
        failedAt: new Date().toISOString(),
      });
    throw error;
  } finally {
    if(createdRemote){
      // Only this invocation's newly created round is eligible. Keep an
      // approved checkpoint for the next round, never the uploaded sources.
      const root=shellQuote(meta.remoteRoot);
      const cleanup=keepAdapter
        ? "set -e\ncd "+root+"\nfind . -mindepth 1 -maxdepth 1 ! -name checkpoint -exec rm -rf -- {} +\nfind checkpoint -mindepth 1 -maxdepth 1 ! -name adapter -exec rm -rf -- {} +"
        : "rm -rf -- "+root;
      // A path alone is not authority to delete a previous or replaced round.
      await remote("set -e\ntest ! -L "+root+"\ntest -f "+shellQuote(meta.remoteRoot+"/"+ownershipMarker)+"\n"+cleanup);
      await store(join(dir,"remote-cleanup.json"),{round,remoteRoot:meta.remoteRoot,status:"complete",keepAdapter});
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
