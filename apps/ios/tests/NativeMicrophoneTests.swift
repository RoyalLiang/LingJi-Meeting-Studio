// Compiled by native-microphone.sh together with the production controller.
import Foundation
import Darwin

let AVAudioSessionInterruptionTypeKey = "kind"
let AVAudioSessionInterruptionOptionKey = "option"
extension Notification.Name {
    static let AVAudioEngineConfigurationChange = Notification.Name("configuration")
}
final class AVAudioSession: NSObject {
    static let shared = AVAudioSession()
    static func sharedInstance() -> AVAudioSession { shared }
    static let interruptionNotification = Notification.Name("interrupt")
    static let mediaServicesWereResetNotification = Notification.Name("reset")
    enum InterruptionType: UInt { case began = 1, ended = 0 }
    struct InterruptionOptions: OptionSet {
        let rawValue: UInt
        static let shouldResume = InterruptionOptions(rawValue: 1)
    }
}
final class AVAudioEngine { static var starts = 0 }
struct UIBackgroundTaskIdentifier: Equatable {
    let id: Int
    static let invalid = UIBackgroundTaskIdentifier(id: -1)
}
final class UIApplication {
    static let shared = UIApplication()
    var expired: [()->Void] = []
    var ended: [Int] = []
    func beginBackgroundTask(withName: String, expirationHandler: @escaping ()->Void) -> UIBackgroundTaskIdentifier {
        expired.append(expirationHandler)
        return UIBackgroundTaskIdentifier(id: expired.count)
    }
    func endBackgroundTask(_ task: UIBackgroundTaskIdentifier) { ended.append(task.id) }
}
enum AVAudioApplication {
    static var callbacks: [(Bool)->Void] = []
    static func requestRecordPermission(_ handler: @escaping (Bool)->Void) { callbacks.append(handler) }
}

extension NativeMicrophone {
    fileprivate func interrupt(_ kind: UInt, _ option: UInt) {
        handleInterruption(Notification(name: AVAudioSession.interruptionNotification, userInfo: [
            AVAudioSessionInterruptionTypeKey: kind, AVAudioSessionInterruptionOptionKey: option
        ]))
    }
    @MainActor fileprivate func settle() async {
        // A permission result hops to the main queue first. Then wait for
        // the file queue and its ordered main-queue replies.
        await withCheckedContinuation { continuation in
            DispatchQueue.main.async { continuation.resume() }
        }
        if let capture {
            _ = await withCheckedContinuation { continuation in
                capture.status { continuation.resume(returning: $0) }
            }
        }
    }
    fileprivate func injectInterruptedTail(_ bytes: Data) {
        capture?.append(bytes, rms: 0) { }
        capture?.failForTest()
    }
}
extension Capture {
    fileprivate func failForTest() {
        queue.async { self.failed = true }
    }
}
@main struct MicrophoneTests {
    static var failures = 0
    static func check(_ passed: Bool, _ label: String) {
        if !passed { failures += 1 }
        print(passed ? "PASS" : "FAIL", label)
    }
    @MainActor static func main() async throws {
        let root = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("LingJiRecording")
        let fm = FileManager.default
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        let app = UIApplication.shared
        for interrupt in [false, true] {
            let id = UUID().uuidString
            var replies: [String] = []
            let mic = NativeMicrophone { replies.append($0) }
            let before = AVAudioEngine.starts
            mic.receive("native-start:" + id)
            mic.receive("native-start:" + id)
            mic.receive("native-read-batch:" + id + ":0")
            if interrupt { mic.interrupt(1, 0) } else { mic.receive("native-pause:" + id) }
            AVAudioApplication.callbacks.last!(true)
            await mic.settle()
            check(!replies.contains(id+":error"), "same-ID start is idempotent")
            check(replies.contains(id+":read:0:starting"), "pending batch read reports starting")
            check(AVAudioEngine.starts == before,
                  interrupt ? "interruption during authorization" : "pause during authorization")
            check(replies.last == id+":native-paused", "paused state arrives after startup status")
            mic.receive("native-resume:" + id)
            check(AVAudioEngine.starts == before+1, "explicit resume starts once")
            mic.receive("native-start:" + id)
            await mic.settle()
            check(!replies.contains(id+":error") && AVAudioEngine.starts == before+1, "active start is idempotent")
            mic.receive("native-resume:" + id)
            mic.receive("native-pause:" + id)
            check(replies.suffix(2).elementsEqual([id+":native-resumed",id+":native-paused"]),
                  "a queued resume cannot undo a newer pause in WebKit")
            mic.receive("native-finish:" + id)
            let tasks = app.expired.count
            app.expired.last!()
            mic.receive("native-finish:" + id)
            check(app.expired.count == tasks, "duplicate finish after expiry cannot renew background budget")
            mic.receive("native-release:" + id + ":")
            await mic.settle()
            mic.receive("native-read-batch:" + id + ":0")
            await mic.settle()
            check(replies.contains(id+":read:0:end"), "malformed release does not unlink")
            mic.receive("native-release:" + id + ":0")
            await mic.settle()
            check(replies.contains(id+":released"), "receipt after EOF")
        }
        let id = UUID().uuidString, path = root.appendingPathComponent(id+".pcm")
        let bytes = Data(repeating: 77, count: 256034)
        try bytes.write(to: path)
        var events: [String] = []
        let restored = NativeMicrophone { events.append($0) }
        let starts = AVAudioEngine.starts, tasks = app.expired.count
        restored.receive("native-attach:" + id)
        await restored.settle()
        check(app.expired.count == tasks+1, "restore starts save protection before status")
        restored.receive("native-resume:" + id)
        check(AVAudioEngine.starts == starts, "restored file cannot restart microphone")
        restored.receive("native-release:" + id)
        await restored.settle()
        restored.receive("native-read-batch:" + id + ":0")
        await restored.settle()
        check(events.contains(id+":read:0:"+bytes.prefix(256000).base64EncodedString()), "legacy release before EOF preserves audio")
        restored.receive("native-read-batch:" + id + ":256000")
        await restored.settle()
        check(events.contains(id+":read:256000:"+bytes.suffix(34).base64EncodedString()), "restored tail")
        restored.receive("native-read-batch:" + id + ":256034")
        await restored.settle()
        restored.receive("native-release:" + id)
        await restored.settle()
        check(!fm.fileExists(atPath: path.path), "legacy release after EOF")
        let alias = UUID().uuidString, target = root.appendingPathComponent("other.pcm")
        try bytes.write(to: target)
        try fm.createSymbolicLink(at: root.appendingPathComponent(alias+".pcm"), withDestinationURL: target)
        check((try? Capture(id: alias, restoring: true)) == nil, "restore rejects symbolic link")
        let hard = UUID().uuidString
        try fm.linkItem(at: target, to: root.appendingPathComponent(hard+".pcm"))
        check((try? Capture(id: hard, restoring: true)) == nil, "restore rejects shared inode")
        let remaining = try Data(contentsOf: target)
        check(remaining == bytes, "unrelated file untouched")
        let failed = UUID().uuidString
        var interrupted: [String] = []
        let live = NativeMicrophone { interrupted.append($0) }
        live.receive("native-start:" + failed)
        AVAudioApplication.callbacks.last!(true)
        await live.settle()
        live.injectInterruptedTail(bytes)
        live.receive("native-finish:" + failed)
        live.receive("native-read-batch:" + failed + ":0")
        live.receive("native-read-batch:" + failed + ":256000")
        live.receive("native-read-batch:" + failed + ":256034")
        await live.settle()
        check(interrupted.suffix(3).elementsEqual([
            failed+":read:0:"+bytes.prefix(256000).base64EncodedString(),
            failed+":read:256000:"+bytes.suffix(34).base64EncodedString(),
            failed+":read:256034:interrupted"
        ]), "interrupted marker follows readable data and carries EOF offset")
        live.receive("native-release:" + failed + ":256000")
        await live.settle()
        check(interrupted.last == failed+":retained", "incomplete receipt retained")
        let extra = root.appendingPathComponent("duplicate.pcm")
        try fm.linkItem(at: root.appendingPathComponent(failed+".pcm"), to: extra)
        live.receive("native-release:" + failed + ":256034")
        await live.settle()
        check(interrupted.last == failed+":retained" && fm.fileExists(atPath: extra.path), "added link blocks release")
        try fm.removeItem(at: extra)
        live.receive("native-release:" + failed + ":256034")
        await live.settle()
        check(interrupted.last == failed+":released", "complete interrupted receipt released")
        live.receive("native-release:" + failed + ":256034")
        check(interrupted.suffix(2).elementsEqual([failed+":released",failed+":released"]), "replayed release acknowledged")
        let owned = UUID().uuidString.lowercased(), owner = String(repeating: "a", count: 64)
        let other = String(repeating: "b", count: 64)
        let tagged = NativeMicrophone { _ in }
        tagged.receive("native-start:" + owned + ":" + owner + ":123456:local")
        AVAudioApplication.callbacks.last!(true)
        await tagged.settle()
        tagged.injectInterruptedTail(bytes)
        tagged.finish()
        await tagged.settle()
        check(Capture.find(owner: owner) == owned + ":123456:local", "new recording has an owner after interruption")
        check(Capture.find(owner: other).isEmpty, "another vault cannot claim the file")
        let unclaimed = UUID().uuidString.lowercased()
        try bytes.write(to: root.appendingPathComponent(unclaimed + ".pcm"))
        let recovered = NativeMicrophone { _ in }
        recovered.receive("native-attach:" + owned)
        await recovered.settle()
        recovered.receive("native-read-batch:" + owned + ":0")
        recovered.receive("native-read-batch:" + owned + ":256000")
        recovered.receive("native-read-batch:" + owned + ":256034")
        await recovered.settle()
        recovered.receive("native-release:" + owned + ":256034")
        await recovered.settle()
        check(Capture.find(owner: owner).isEmpty, "release removes discovery tag with file")
        check(fm.fileExists(atPath: root.appendingPathComponent(unclaimed + ".pcm").path), "unclaimed legacy file is preserved")
        if failures > 0 { exit(1) }
    }
}
