package com.rookiehouse.lingji.preview;

import android.content.Context;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.UUID;

/** Instrumentation checks for an isolated test installation, with a new owner per run. */
public final class MeetingPublicationTest {
    private static void check(boolean value, String name) {
        if (!value) throw new AssertionError(name);
    }

    public static void run(Context context) throws IOException {
        listenerLifecycle();
        sessionOwnership(context);
        java.util.concurrent.atomic.AtomicInteger syncs = new java.util.concurrent.atomic.AtomicInteger();
        NativeMicrophone.Checkpoints checkpoints = new NativeMicrophone.Checkpoints(() -> {
            if (syncs.incrementAndGet() == 1) throw new IOException("async failure");
        });
        checkpoints.update(1_048_576);
        try {
            checkpoints.close();
            throw new AssertionError("checkpoint failure hidden");
        } catch (IOException expected) {
            check(syncs.get() == 2 && expected.getCause() instanceof IOException, "final sync after async failure");
        }
        manualRecovery(context);
        String owner = UUID.randomUUID().toString().replace("-", "");
        owner += owner;
        for (int size : new int[]{0, 1, 59, 60}) {
            String id = UUID.randomUUID().toString();
            File file = NativeMicrophone.meetingFile(context, owner, id);
            check(file.createNewFile(), "isolated fragment");
            try {
                Files.write(file.toPath(), new byte[size]);
                String state = new NativeMicrophone(context, id, owner).restore();
                check((size < 60 ? "missing" : "damaged").equals(state), "header length " + size);
                check((NativeMicrophone.findMeeting(context, owner) == null) == (size < 60), "discovery " + size);
                if (size == 60) {
                    check(NativeMicrophone.deferDamaged(context, owner, id), "defer damaged");
                    check(NativeMicrophone.findMeeting(context, owner) == null, "nonblocking damage");
                }
                check(file.isFile() && file.length() == size, "preserve fragment");
            } finally { Files.delete(file.toPath()); }
        }

        String id = UUID.randomUUID().toString();
        File file = NativeMicrophone.meetingFile(context, owner, id);
        NativeMicrophone first = new NativeMicrophone(context, id, owner);
        NativeMicrophone second = new NativeMicrophone(context, id, owner);
        File directory = context.getNoBackupFilesDir();
        File header = File.createTempFile(".meeting-", ".pending", directory);
        File unknown = File.createTempFile(".meeting-", ".pending", directory);
        File foreign = File.createTempFile(".unrelated-", ".pending", directory);
        try {
            Files.write(header.toPath(), new byte[MeetingCipher.HEADER]);
            Files.write(unknown.toPath(), new byte[MeetingCipher.HEADER + 1]);
            first.prepareMeeting();
            check(!header.exists() && unknown.isFile() && foreign.isFile(), "sweep only unpublished, empty headers");
        } finally {
            Files.deleteIfExists(header.toPath());
            Files.deleteIfExists(unknown.toPath());
            Files.deleteIfExists(foreign.toPath());
        }
        second.prepareMeeting();
        check(!file.exists() && NativeMicrophone.findMeeting(context, owner) == null, "unpublished headers");
        try (NativeMicrophone.MeetingWriter writer = first.new MeetingWriter()) {
            check(file.length() == 60, "entire header visible at open");
            writer.append(new byte[MeetingCipher.FRAME]);
            byte[] original = Files.readAllBytes(file.toPath());
            try {
                second.new MeetingWriter();
                throw new AssertionError("published twice");
            } catch (IOException expected) {
                check(Arrays.equals(original, Files.readAllBytes(file.toPath())), "never overwrite existing audio");
            }
        }
        check(!NativeMicrophone.deferDamaged(context, owner, id), "cannot defer healthy recording");
        NativeMicrophone recovered = new NativeMicrophone(context, id, owner);
        check(recovered.restore().startsWith("status:8000:"), "valid winner");
        check(android.util.Base64.decode(recovered.read(0), 0).length == MeetingCipher.FRAME, "decrypt winner");
        check("end".equals(recovered.read(MeetingCipher.FRAME)), "meeting EOF");
        rejectReplacement(file, recovered, MeetingCipher.FRAME, true);
        check(recovered.releaseMeeting(MeetingCipher.FRAME), "release");
    }

    private static void rejectReplacement(File file, NativeMicrophone capture, int bytes, boolean meeting) throws IOException {
        File saved = new File(file.getParentFile(), file.getName() + ".test");
        Files.move(file.toPath(), saved.toPath());
        try {
            Files.copy(saved.toPath(), file.toPath());
            boolean released = meeting ? capture.releaseMeeting(bytes) : capture.releaseManual(bytes);
            check(!released && file.isFile(), "late receipt must not unlink a replacement");
        } finally {
            Files.deleteIfExists(file.toPath());
            Files.move(saved.toPath(), file.toPath());
        }
    }

    // Exercise listener callbacks without granting notification access,
    // registering a real call or enabling the microphone on the test device.
    private static void listenerLifecycle() {
        MeetingCallListener first = new MeetingCallListener();
        MeetingCallListener second = new MeetingCallListener();
        android.app.Notification notification = new android.app.Notification();
        notification.category = android.app.Notification.CATEGORY_CALL;
        notification.flags = android.app.Notification.FLAG_ONGOING_EVENT;
        android.service.notification.StatusBarNotification call = new android.service.notification.StatusBarNotification(
            "com.microsoft.teams", "com.microsoft.teams", 1, "probe", 1000, 1, 0, notification, android.os.Process.myUserHandle(), 1L);
        android.service.notification.StatusBarNotification[] snapshot = { call };
        MeetingCallListener.watch(true);
        try {
            first.onListenerConnected();
            first.publishSnapshot(null);
            check(!MeetingCallListener.connected(), "missing snapshot cannot arm");
            first.publishSnapshot(snapshot);
            Object token = MeetingCallListener.binding();
            check(token != null && MeetingCallListener.inMeeting(), "connected meeting");
            first.onListenerDisconnected();
            check(!MeetingCallListener.connected() && !MeetingCallListener.inMeeting(), "disconnect clears the call");
            first.onListenerConnected();
            first.publishSnapshot(snapshot);
            check(MeetingCallListener.connected() && !MeetingCallListener.connected(token), "quick reconnect invalidates old mic");
            second.onListenerConnected();
            second.publishSnapshot(snapshot);
            first.onNotificationRemoved(call);
            first.onListenerDisconnected();
            check(MeetingCallListener.connected() && MeetingCallListener.inMeeting(), "stale callback ignored");
            second.onNotificationRemoved(call);
            check(!MeetingCallListener.inMeeting(), "active listener removal");
            MeetingCallListener.watch(false);
            second.onNotificationPosted(call);
            check(!MeetingCallListener.connected() && !MeetingCallListener.inMeeting(), "disarmed listener ignores calls");
        } finally {
            MeetingCallListener.watch(false);
            second.onListenerDisconnected();
            first.onListenerDisconnected();
        }
    }

    private static void sessionOwnership(Context context) {
        String id = UUID.randomUUID().toString();
        String first = RecordingService.reserve(id);
        check(first != null && first.equals(RecordingService.sessionFor(id)), "manual start reservation");
        check(RecordingService.reserve(null) == null && RecordingService.reserve(UUID.randomUUID().toString()) == null,
            "overlapping starts refused");
        check("status:starting".equals(RecordingService.attach(context, id)), "pending start is not a missing recording");
        check(RecordingService.revoke(first, true), "cancel pending native start");
        String retry = RecordingService.reserve(id);
        check(retry != null && !retry.equals(first), "same capture new session");
        check(!RecordingService.revoke(first, false) && !RecordingService.detach(first), "stale close ignored");
        check(RecordingService.reattach(UUID.randomUUID().toString()) == null, "unrelated attach denied");
        check(RecordingService.detach(retry) && RecordingService.revoke(retry, false), "detach before start cancels");
        check(!RecordingService.owns(null) && !RecordingService.owns(retry), "no active session");
    }

    private static void manualRecovery(Context context) throws IOException {
        String id = UUID.randomUUID().toString();
        File file = new File(context.getNoBackupFilesDir(), "recording-" + id + ManualSpool.EXTENSION);
        MeetingCipher cipher = MeetingCipher.create(file);
        ManualSpool spool = new ManualSpool(cipher);
        byte[] pcm = new byte[320478];
        new java.util.Random(736).nextBytes(pcm);
        try (java.io.FileOutputStream out = new java.io.FileOutputStream(file)) {
            out.write(cipher.header);
            for (int i = 0; i < pcm.length;) {
                int length = Math.min(i % 3 == 0 ? 2000 : 1738, pcm.length - i);
                spool.append(out, Arrays.copyOfRange(pcm, i, i + length), length);
                i += length;
            }
            out.write(0); // torn two-byte length of the following callback
        }
        byte[] data = Files.readAllBytes(file.toPath());
        check(!Arrays.equals(Arrays.copyOfRange(data, 62, 2062), Arrays.copyOf(pcm, 2000)), "manual ciphertext");
        NativeMicrophone restored = new NativeMicrophone(context, id);
        check(restored.restore().startsWith("status:" + pcm.length + ":"), "manual restore");
        check(Arrays.equals(android.util.Base64.decode(restored.read(0), 0), Arrays.copyOf(pcm, 32000)), "legacy 32k");
        check(Arrays.equals(android.util.Base64.decode(restored.read(32000, true), 0), Arrays.copyOfRange(pcm, 32000, 288000)), "batch 256k");
        check(Arrays.equals(android.util.Base64.decode(restored.read(288000, true), 0), Arrays.copyOfRange(pcm, 288000, pcm.length)), "short tail");
        check(!restored.releaseManual(pcm.length) && file.isFile(), "manual reject before EOF");
        check("interrupted".equals(restored.read(pcm.length)), "torn record signalled");
        rejectReplacement(file, restored, pcm.length, false);
        check(!restored.releaseManual(pcm.length - 2) && file.isFile(), "manual wrong end");
        try (java.io.FileOutputStream out = new java.io.FileOutputStream(file, true)) { out.write(0); }
        check(!restored.releaseManual(pcm.length) && file.isFile(), "manual changed after EOF");
        restored.closeReader();
        data[80] ^= 1;
        Files.write(file.toPath(), data);
        restored = new NativeMicrophone(context, id);
        check(restored.restore().startsWith("status:") && "unreadable".equals(restored.read(0)), "manual tamper");
        restored.closeReader();
        Files.delete(file.toPath());
        File old = new File(context.getNoBackupFilesDir(), "recording-" + id + ".pcm");
        Files.write(old.toPath(), pcm);
        restored = new NativeMicrophone(context, id);
        check(restored.restore().startsWith("status:" + pcm.length + ":")
            && Arrays.equals(android.util.Base64.decode(restored.read(0), 0), Arrays.copyOf(pcm, 32000)), "manual legacy");
        restored.closeReader();
        check(RecordingService.attach(context, id).startsWith("status:"), "legacy attach");
        check(!RecordingService.releaseManual(context, id, pcm.length), "guard before EOF");
        check("end".equals(RecordingService.read(id, pcm.length)), "legacy EOF");
        check(!RecordingService.releaseManual(context, id, pcm.length - 2), "legacy reject byte mismatch");
        check(RecordingService.releaseManual(context, id, pcm.length) && !old.exists(), "legacy confirmed cleanup");
        check(RecordingService.releaseManual(context, id, pcm.length), "legacy replay ACK");
    }
}
