import AVFoundation
import UIKit
import Darwin

final class NativeMicrophone {
    private let session = AVAudioSession.sharedInstance()
    private var capture: Capture?
    private var startingID: String?
    private var startPaused = false
    private var requestNumber: UInt = 0
    private var engine: AVAudioEngine?
    private var observers: [NSObjectProtocol] = []
    private var wantsRecording = false
    private var interrupted = false
    private var draining = false
    private var released: (id: String, bytes: Int)?
    private var saveTask: UIBackgroundTaskIdentifier = .invalid
    private var saveNumber: UInt = 0

    private func protectSave() {
        guard saveTask == .invalid else { return }
        saveNumber &+= 1
        let number = saveNumber
        saveTask = UIApplication.shared.beginBackgroundTask(withName: "Save recording") { [weak self] in
            guard let self, self.saveNumber == number else { return }
            self.endSave()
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

    func cancelPendingStart() {
        startingID = nil
        startPaused = false
    }

    func receive(_ command: String) {
        guard command.utf8.count <= 144 else { return }
        let parts = command.split(separator: ":", omittingEmptySubsequences: false)
        if parts.count == 2, parts[0] == "native-find", Capture.validOwner(parts[1]) {
            let owner = String(parts[1])
            DispatchQueue.global(qos: .utility).async { [weak self] in
                let result = Capture.find(owner: owner)
                DispatchQueue.main.async { [weak self] in self?.reply("native-found:" + owner + ":" + result) }
            }
            return
        }
        let tagged = parts.count == 5 && parts[0] == "native-start"
        guard tagged || parts.count == 2 || parts.count == 3, UUID(uuidString: String(parts[1])) != nil else { return }
        let id = String(parts[1])
        let reading = parts[0] == "native-read" || parts[0] == "native-read-batch"
        var bytes: Int?
        if parts.count == 3 {
            guard reading || parts[0] == "native-release",
                  parts[2].allSatisfy({ $0.isASCII && $0.isNumber }),
                  let value = Int(parts[2]), value.isMultiple(of: 2) else { return }
            bytes = value
        } else if reading { return }
        if parts[0] == "native-start" {
            let tag = tagged ? Capture.tag(parts[2], parts[3], parts[4]) : nil
            guard !tagged || tag != nil else { send(id, "error"); return }
            if startingID == id { send(id, "status:starting") }
            else if let capture, capture.id == id, !draining { reportState(capture) }
            else { start(id, tag: tag) }
            return
        }
        if startingID == id && parts[0] != "native-attach" {
            // The permission dialog can outlive the page or a pause request.
            switch parts[0] {
            case "native-finish": cancelPendingStart()
            case "native-pause": startPaused = true
            case "native-resume": startPaused = false
            case "native-status": send(id, "status:starting")
            default:
                if reading, let bytes { send(id, "read:\(bytes):starting") }
            }
            return
        }
        if parts[0] == "native-attach" && parts.count == 2 {
            if startingID == id { cancelPendingStart() }
            guard startingID == nil else { send(id, "error"); return }
            if capture == nil {
                do {
                    capture = try Capture(id: id, restoring: true)
                    draining = true
                    released = nil
                }
                catch let error as CocoaError where [.fileNoSuchFile, .fileReadNoSuchFile].contains(error.code) { send(id, "missing"); return }
                catch { send(id, "error"); return }
            }
            guard let capture, capture.id == id else { send(id, "error"); return }
            // A foreground recovery can request a fresh save window. Duplicate
            // finish commands alone must not renew an expired background task.
            if draining { protectSave() }
            reportState(capture)
            return
        }
        if parts[0] == "native-release" {
            guard let capture, capture.id == id, !wantsRecording, draining else {
                if let bytes { send(id, released?.id == id && released?.bytes == bytes ? "released" : "retained") }
                return
            }
            // Legacy clients omit the byte count. They still have to read EOF.
            let expected = bytes
            capture.removeConfirmed(bytes: expected) { [weak self] removed in
                guard let self else { return }
                if removed && self.capture === capture {
                    self.capture = nil
                    self.released = expected.map { (id, $0) }
                    self.endSave()
                }
                guard let expected else { return }
                let acknowledged = removed || (self.released?.id == id && self.released?.bytes == expected)
                self.send(id, acknowledged ? "released" : "retained")
            }
            return
        }
        guard let capture, capture.id == id else { return }
        switch parts[0] {
        case "native-read", "native-read-batch":
            guard let offset = bytes else { return }
            capture.read(offset: offset, batch: parts[0] == "native-read-batch") { [weak self] result in
                guard let self, self.capture === capture else { return }
                self.send(id, "read:\(offset):" + result)
            }
        case "native-status":
            capture.status { [weak self] result in
                guard let self, self.capture === capture else { return }
                self.send(id, result)
            }
        case "native-pause":
            wantsRecording = false
            stopEngine()
            // The previous resume acknowledgment may still be in WebKit's
            // queue. Always confirm the newer user action in order.
            send(id, "native-paused")
        case "native-resume":
            guard !draining else { send(id, "native-paused"); return }
            // Some interruptions have no matching end notification. An
            // explicit user action can still try to reactivate the session.
            interrupted = false
            wantsRecording = true
            resume(capture)
        case "native-finish":
            finish()
        default:
            break
        }
    }

    func finish() {
        if capture != nil && !draining { draining = true; protectSave() }
        wantsRecording = false
        interrupted = false
        cancelPendingStart()
        stopEngine()
        capture?.finish()
    }

    private func send(_ id: String, _ result: String) {
        reply(id + ":" + result)
    }

    private func reportState(_ recording: Capture) {
        recording.status { [weak self] result in
            guard let self, self.capture === recording else { return }
            self.send(recording.id, result)
            if !self.draining && self.engine == nil { self.send(recording.id, "native-paused") }
        }
    }

    private func start(_ id: String, tag: String?) {
        guard capture == nil, engine == nil, startingID == nil else { send(id, "error"); return }
        requestNumber &+= 1
        let ticket = requestNumber
        startingID = id
        startPaused = false
        AVAudioApplication.requestRecordPermission { [weak self] granted in
            DispatchQueue.main.async {
                guard let self, self.startingID == id, self.requestNumber == ticket, self.capture == nil else { return }
                let paused = self.startPaused
                self.cancelPendingStart()
                guard granted else { self.send(id, "permission"); return }
                do {
                    let recording = try Capture(id: id, tag: tag)
                    self.capture = recording
                    self.draining = false
                    self.interrupted = false
                    self.released = nil
                    if !paused { try self.startEngine(recording) }
                    self.wantsRecording = !paused
                    self.reportState(recording)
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
        guard !draining, !interrupted, wantsRecording, self.capture === capture else { return }
        do {
            try startEngine(capture)
            send(capture.id, "native-resumed")
        } catch {
            wantsRecording = false
            stopEngine()
            send(capture.id, "native-paused")
        }
    }

    private func reconfigure() {
        guard let capture, wantsRecording, !interrupted, !draining else { return }
        stopEngine(deactivate: false)
        resume(capture)
    }

    private func handleInterruption(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        if type == .began && startingID != nil {
            startPaused = true
            return
        }
        guard let capture, !draining else { return }
        if type == .began {
            guard wantsRecording, !interrupted else { return }
            interrupted = true
            stopEngine(deactivate: false)
            send(capture.id, "native-paused")
        } else if type == .ended && interrupted {
            interrupted = false
            guard wantsRecording, let options = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt,
                  AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume) else {
                wantsRecording = false
                return
            }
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

    // The optional tag belongs to this inode. It disappears with the
    // recording and contains no vault key, marks, title or audio.
    private static let ownerAttribute = "com.tts.meeting.manual-owner-v1"

    static func validOwner(_ owner: Substring) -> Bool {
        owner.utf8.count == 64 && owner.allSatisfy { $0.isASCII && $0.isHexDigit && !$0.isUppercase }
    }

    static func tag(_ owner: Substring, _ at: Substring, _ delivery: Substring) -> String? {
        guard validOwner(owner), (1...13).contains(at.count), at.allSatisfy({ $0.isASCII && $0.isNumber }),
              ["local", "legacy", "live", "held", "held-legacy"].contains(String(delivery)) else { return nil }
        return "\(owner):\(at):\(delivery)"
    }

    // Query only UUID-named files in this flat private directory. Never
    // publish or remove a legacy, untagged or differently owned recording.
    static func find(owner: String) -> String {
        guard let directory = try? recordingDirectory(create: false),
              let files = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles, .skipsSubdirectoryDescendants]) else { return "" }
        var data = [UInt8](repeating: 0, count: 96)
        for case let url as URL in files.prefix(128) {
            let id = url.deletingPathExtension().lastPathComponent
            guard url.pathExtension == "pcm", UUID(uuidString: id) != nil, id.lowercased() == id else { continue }
            var info = stat()
            guard lstat(url.path, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1 else { continue }
            let size = data.withUnsafeMutableBytes { getxattr(url.path, ownerAttribute, $0.baseAddress, $0.count, 0, XATTR_NOFOLLOW) }
            guard size > 0 else { continue }
            let fields = String(decoding: data.prefix(size), as: UTF8.self).split(separator: ":", omittingEmptySubsequences: false)
            guard fields.count == 3, fields[0] == owner, tag(fields[0], fields[1], fields[2]) != nil else { continue }
            return "\(id):\(fields[1]):\(fields[2])"
        }
        return ""
    }

    private static func recordingDirectory(create: Bool) throws -> URL {
        var directory = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("LingJiRecording", isDirectory: true)
        if create { try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true) }
        let location = try directory.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        guard location.isDirectory == true, location.isSymbolicLink == false else { throw CocoaError(.fileReadCorruptFile) }
        guard create else { return directory }
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true
        try directory.setResourceValues(attributes)
        return directory
    }

    init(id: String, restoring: Bool = false, tag: String? = nil) throws {
        self.id = id
        let directory = try Self.recordingDirectory(create: !restoring)
        url = directory.appendingPathComponent(id + ".pcm")
        if !restoring {
            try Data().write(to: url, options: [.withoutOverwriting, .completeFileProtectionUntilFirstUserAuthentication])
        }
        // Do not follow links while reopening a recovery file. Check the
        // opened descriptor before reading or appending any audio.
        let descriptor = url.withUnsafeFileSystemRepresentation { path in
            path.map { Darwin.open($0, O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK) } ?? -1
        }
        guard descriptor >= 0 else {
            throw CocoaError(errno == ENOENT ? .fileReadNoSuchFile : .fileReadUnknown)
        }
        var info = stat()
        guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1 else {
            Darwin.close(descriptor)
            throw CocoaError(.fileReadCorruptFile)
        }
        file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        if !restoring, let tag {
            // An unavailable attribute must not prevent normal recording
            // or recovery via the two existing web handles.
            _ = Data(tag.utf8).withUnsafeBytes {
                fsetxattr(descriptor, Self.ownerAttribute, $0.baseAddress, $0.count, 0, XATTR_CREATE)
            }
        }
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
            guard !self.ended else { return }
            self.ended = true
            do { try self.file.synchronize() } catch { self.failed = true }
        }
    }

    // Only unlink the regular file this capture actually opened. A renamed
    // file, symlink or replacement directory cannot satisfy the receipt.
    private func unlinkOwnedFile(expectedBytes: Int? = nil) -> Bool {
        var opened = stat()
        guard fstat(file.fileDescriptor, &opened) == 0, opened.st_nlink == 1 else { return false }
        return url.withUnsafeFileSystemRepresentation { path in
            var current = stat()
            guard let path, lstat(path, &current) == 0, current.st_mode & S_IFMT == S_IFREG,
                  current.st_dev == opened.st_dev, current.st_ino == opened.st_ino, current.st_nlink == 1 else { return false }
            if let expectedBytes, current.st_size != off_t(expectedBytes) { return false }
            return unlink(path) == 0
        }
    }

    // A failed unlink keeps the handle readable. Never infer success from a
    // missing callback or discard a file that grew after the final read.
    func removeConfirmed(bytes: Int?, reply: @escaping (Bool) -> Void) {
        queue.async {
            var removed = false
            if self.ended && self.readToEnd && (bytes == nil || bytes == self.bytesWritten),
               self.unlinkOwnedFile(expectedBytes: self.bytesWritten) {
                try? self.file.close()
                removed = true
            }
            let result = removed
            DispatchQueue.main.async { reply(result) }
        }
    }

    func remove() {
        queue.async {
            _ = self.unlinkOwnedFile()
            try? self.file.close()
        }
    }
}
