#!/bin/bash
# Run the real file queue and controller on macOS without UIKit or a microphone.
set -euo pipefail
cd "$(dirname "$0")"
work="$(mktemp -d "${TMPDIR:-/tmp}/lingji-native-tests.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT
xcrun swiftc -frontend -parse ../LingJi/*.swift
python3 - "${1:-../LingJi/NativeMicrophone.swift}" "$work/probe.swift" <<'PY'
from pathlib import Path
import sys
source = Path(sys.argv[1]).read_text()
source = source[source.index('final class NativeMicrophone'):]
source = source[:source.index('    private func startEngine(')] + '''
    private func startEngine(_ capture: Capture) throws {
        guard engine == nil else { return }
        AVAudioEngine.starts += 1
        engine = AVAudioEngine()
    }
    private func stopEngine(deactivate: Bool = true) { engine = nil }
''' + source[source.index('    private func resume('):]
root = 'try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)'
if source.count(root) != 1 or 'installTap(' in source:
    raise RuntimeError('Could not isolate the file root or microphone. Update this test adapter.')
source = source.replace(root, 'URL(fileURLWithPath: CommandLine.arguments[1])')
Path(sys.argv[2]).write_text(Path('NativeMicrophoneTests.swift').read_text()+'\n'+source)
PY
xcrun swiftc -swift-version 5 -parse-as-library -module-cache-path "${SWIFT_MODULE_CACHE_PATH:-$work/cache}" "$work/probe.swift" -o "$work/test"
"$work/test" "$work"
