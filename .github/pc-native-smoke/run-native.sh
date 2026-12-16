#!/bin/bash
set -euo pipefail
tools_dir=$1
source_sha=$2
test "$(git rev-parse HEAD)" = "$source_sha"
test "$(uname -m)" = arm64
if ! git diff --quiet -- apps/desktop/src-tauri/src/main.rs apps/desktop/src-tauri/src/probe.js; then
  exit 1
fi
mkdir -p .agent-runtime
probe_original=$(mktemp -d)
main=apps/desktop/src-tauri/src/main.rs
js=apps/desktop/src-tauri/src/probe.js
cp "$main" "$probe_original/main.rs"
cp "$js" "$probe_original/probe.js"
restore_probe() {
  cp "$probe_original/main.rs" "$main"
  cp "$probe_original/probe.js" "$js"
}
trap restore_probe EXIT
python3 "$tools_dir/install-probe.py" "$tools_dir"
cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml --locked --features smoke-test
node "$tools_dir/run.mjs" .agent-runtime/studio-fixture.mjs .agent-runtime/native-studio.json "$source_sha"
restore_probe
git diff --quiet -- "$main" "$js"
