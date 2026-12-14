import AVFoundation
import UIKit

final class NativeMicrophone {
    private let session = AVAudioSession.sharedInstance()
    private var capture: Capture?
    private var startingID: String?
    private var engine: AVAudioEngine?
    private var observers: [NSObjectProtocol] = []
    private var wantsRecording = false
    private var draining = false
    private var released: (id: String, bytes: Int)?
    private var saveTask: UIBackgroundTaskIdentifier = .invalid

    private func protectSave() {
        guard saveTask == .invalid else { return }
        saveTask = UIApplication.shared.beginBackgroundTask(withName: "Save recording") { [weak self] in
            self?.endSave()
        }
    }

    private func endSave() {
        guard saveTask != .invalid else { return }
        let task = saveTask
        saveTask = .invalid
        UIApplication.shared.endBackgroundTask(task)
    }

    private let reply: (String) -> Void

    init(reply: @escaping (String) -> Void) {
        self.reply = reply
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: .main) { [weak self] note in self?.handleInterruption(note) })
        observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] note in
            guard let self, let changed = note.object as? AVAudioEngine, changed === self.engine else { return }
            self.reconfigure()
        })
        observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: session, queue: .main) { [weak self] _ in self?.reconfigure() })

    }

    deinit {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        stopEngine()
        endSave()
    }

    func receive(_ command: String) {
        guard command.count <= 80 else { return }
        let parts = command.split(separator: ":")
        guard parts.count == 2 || parts.count == 3, UUID(uuidString: String(parts[1])) != nil else { return }
        let id = String(parts[1])
        if parts[0] == "native-start" && parts.count == 2 {
            start(id)
            return
        }
        if parts[0] == "native-attach" && parts.count == 2 {
            if capture == nil {
                do { capture = try Capture(id: id, restoring: true); draining = true }
                catch let error as CocoaError where [.fileNoSuchFile, .fileReadNoSuchFile].contains(error.code) { send(id, "missing"); return }
                catch { send(id, "error"); return }
            }
            guard capture?.id == id else { send(id, "error"); return }
            capture?.status { [weak self] result in
                self?.send(id, result)
                if self?.draining == false && self?.engine == nil { self?.send(id, "native-paused") }
            }
            return
        }
        if parts[0] == "native-release", parts.count == 3 {
            guard let bytes = Int(parts[2]), bytes >= 0, bytes.isMultiple(of: 2) else { return }
            guard let capture, capture.id == id, !wantsRecording, draining else {
                send(id, released?.id == id && released?.bytes == bytes ? "released" : "retained")
                return
            }
            capture.removeConfirmed(bytes: bytes) { [weak self] removed in
                guard let self else { return }
                if removed && self.capture === capture {
                    self.capture = nil
                    self.released = (id, bytes)
                    self.endSave()
                }
                self.send(id, removed ? "released" : "retained")
            }
            return
        }
        guard let capture, capture.id == id else {
            if parts[0] == "native-read" && parts.count == 3 && startingID == id {
                send(id, "read:\(parts[2]):starting")
            }
            return
        }
        switch parts[0] {
        case "native-read", "native-read-batch":
            guard parts.count == 3, let offset = Int(parts[2]), offset >= 0, offset.isMultiple(of: 2) else { return }
            capture.read(offset: offset, batch: parts[0] == "native-read-batch") { [weak self] result in self?.send(id, "read:\(offset):" + result) }
        case "native-status":
            capture.status { [weak self] result in self?.send(id, result) }
        case "native-pause":
            wantsRecording = false
            stopEngine()
        case "native-resume":
            guard !draining else { send(id, "native-paused"); return }
            wantsRecording = true
            resume(capture)
        case "native-finish":
            finish()
        case "native-release":
            guard parts.count == 2, !wantsRecording, draining else { return }
            endSave()
            capture.remove()
            self.capture = nil
        default:
            break
        }
    }

    func finish() {
        if capture != nil { draining = true; protectSave() }
        wantsRecording = false
        startingID = nil
        stopEngine()
        capture?.finish()
    }

    private func send(_ id: String, _ result: String) {
        reply(id + ":" + result)
    }

    private func start(_ id: String) {
        guard capture == nil, engine == nil, startingID == nil else { send(id, "error"); return }
        startingID = id
        AVAudioApplication.requestRecordPermission { [weak self] granted in
            DispatchQueue.main.async {
                guard let self, self.startingID == id else { return }
                self.startingID = nil
                guard granted else { self.send(id, "permission"); return }
                do {
                    let recording = try Capture(id: id)
                    self.capture = recording
                    self.draining = false
                    try self.startEngine(recording)
                    self.wantsRecording = true
                    recording.status { [weak self] result in self?.send(id, result) }
                } catch {
                    self.stopEngine()
                    self.capture?.remove()
                    self.capture = nil
                    self.send(id, "error")
                }
            }
        }
    }

    private func startEngine(_ capture: Capture) throws {
        guard engine == nil else { return }
        try session.setCategory(.record, mode: .measurement, options: [.allowBluetooth])
        try session.setActive(true)
        let recorder = AVAudioEngine()
        let input = recorder.inputNode
        let hardware = input.outputFormat(forBus: 0)
        guard hardware.channelCount > 0, hardware.sampleRate > 0,
              let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: hardware, to: format),
              let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 16_384) else {
            throw CocoaError(.fileReadUnsupportedScheme)
        }
        input.installTap(onBus: 0, bufferSize: 4096, format: hardware) { [weak self] input, _ in
            var used = false
            let result = converter.convert(to: output, error: nil) { _, status in
                status.pointee = used ? .noDataNow : .haveData
                guard !used else { return nil }
                used = true
                return input
            }
            guard result != .error, let samples = output.int16ChannelData?[0], output.frameLength > 0 else { return }
            let count = Int(output.frameLength)
            var energy = 0.0
            for index in 0..<count {
                let value = Double(samples[index]) / 32_768
                energy += value * value
            }
            let bytes = Data(bytes: samples, count: count * 2)
            capture.append(bytes, rms: sqrt(energy / Double(count))) { [weak self] in
                guard let self, self.capture === capture else { return }
                self.finish()
            }
        }
        engine = recorder
        recorder.prepare()
        try recorder.start()
    }

    private func stopEngine(deactivate: Bool = true) {
        if let engine {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
            self.engine = nil
        }
        if deactivate { try? session.setActive(false, options: .notifyOthersOnDeactivation) }
    }

    private func resume(_ capture: Capture) {
        guard !draining, wantsRecording, self.capture === capture else { return }
        do {
            try startEngine(capture)
            send(capture.id, "native-resumed")
        } catch {
            stopEngine()
            send(capture.id, "native-paused")
        }
    }

    private func reconfigure() {
        guard let capture, wantsRecording else { return }
        stopEngine(deactivate: false)
        resume(capture)
    }

    private func handleInterruption(_ notification: Notification) {
        guard let capture, wantsRecording,
              let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .began {
            stopEngine(deactivate: false)
            send(capture.id, "native-paused")
        } else if let options = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt,
                  AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume) {
            resume(capture)
        }
    }
}

private final class Capture {
    let id: String
    private let queue = DispatchQueue(label: "com.tts.meeting.microphone-file", qos: .userInitiated)
    private let url: URL
    private let file: FileHandle
    private let chunkSize = 32_000
    private let limit = 0xffff_ffda
    private var syncedBytes = 0
    private var bytesWritten = 0
    private var level = 0.0
    private var ended = false
    private var readToEnd = false
    private var failed = false

    init(id: String, restoring: Bool = false) throws {
        self.id = id
        var directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("LingJiRecording", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true
        try directory.setResourceValues(attributes)
        url = directory.appendingPathComponent(id + ".pcm")
        if !restoring {
            try Data().write(to: url, options: [.withoutOverwriting, .completeFileProtectionUntilFirstUserAuthentication])
        }
        file = try FileHandle(forUpdating: url)
        if restoring {
            let length = try file.seekToEnd()
            guard length <= UInt64(limit), length.isMultiple(of: 2) else { throw CocoaError(.fileReadCorruptFile) }
            bytesWritten = Int(length)
            ended = true
        }
    }

    func append(_ bytes: Data, rms: Double, limitReached: @escaping () -> Void) {
        queue.async {
            guard !self.ended, !self.failed, self.bytesWritten < self.limit else { return }
            let pcm = bytes.prefix(self.limit - self.bytesWritten)
            do {
                try self.file.seek(toOffset: UInt64(self.bytesWritten))
                try self.file.write(contentsOf: pcm)
                self.level = rms
                self.bytesWritten += pcm.count
                if self.bytesWritten - self.syncedBytes >= 1_048_576 {
                    try self.file.synchronize()
                    self.syncedBytes = self.bytesWritten
                }
            } catch {
                self.failed = true
            }
            if self.failed || self.bytesWritten == self.limit { DispatchQueue.main.async(execute: limitReached) }
        }
    }

    func read(offset: Int, batch: Bool = false, reply: @escaping (String) -> Void) {
        queue.async {
            let available = self.bytesWritten - offset
            let result: String
            if available < 0 {
                result = "error"
            } else if available < self.chunkSize && !self.ended {
                result = "wait"
            } else if available == 0 {
                self.readToEnd = true
                result = self.failed ? "interrupted" : "end"
            } else {
                do {
                    let count = min(available, self.chunkSize * (batch && self.ended ? 8 : 1))
                    try self.file.seek(toOffset: UInt64(offset))
                    if let bytes = try self.file.read(upToCount: count), bytes.count == count {
                        result = bytes.base64EncodedString()
                    } else {
                        result = "error"
                    }
                } catch {
                    result = "error"
                }
            }
            DispatchQueue.main.async { reply(result) }
        }
    }

    func status(reply: @escaping (String) -> Void) {
        queue.async {
            let result = "status:\(self.bytesWritten):\(self.level)"
            DispatchQueue.main.async { reply(result) }
        }
    }

    func finish() {
        queue.async {
            self.ended = true
            do { try self.file.synchronize() } catch { self.failed = true }
        }
    }

    // A failed unlink keeps the handle readable. Never infer success from a
    // missing callback or discard a file that grew after the final read.
    func removeConfirmed(bytes: Int, reply: @escaping (Bool) -> Void) {
        queue.async {
            var removed = false
            if self.ended && self.readToEnd && bytes == self.bytesWritten,
               let length = try? self.file.seekToEnd(), length == UInt64(bytes) {
                do {
                    try FileManager.default.removeItem(at: self.url)
                    try? self.file.close()
                    removed = true
                } catch { /* Leave the active handle available for retry. */ }
            }
            let result = removed
            DispatchQueue.main.async { reply(result) }
        }
    }

    func remove() {
        queue.async {
            try? self.file.close()
            try? FileManager.default.removeItem(at: self.url)
        }
    }
}
