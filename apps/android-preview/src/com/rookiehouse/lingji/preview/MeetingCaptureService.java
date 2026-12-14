package com.rookiehouse.lingji.preview;

import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.PowerManager;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioRecordingConfiguration;
import android.media.MediaRecorder;
import android.media.audiofx.NoiseSuppressor;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

public final class MeetingCaptureService extends Service {
    private static final int RATE = 16000;
    private static final int SAMPLES = RATE / 4;
    static Consumer<String> messages;
    private java.lang.ref.WeakReference<Consumer<String>> recipient;
    private static volatile MeetingCaptureService active;
    // Android can destroy the Service while its worker still owns AudioRecord
    // or is syncing the last encrypted frame. Only that worker clears this flag.
    private static volatile boolean monitoring;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicInteger queued = new AtomicInteger();
    private final byte[] bytes = new byte[SAMPLES * 2];
    private long sent;
    private static String authorized;
    private static boolean authorizationIssued;
    private static long generation;
    private long session;
    private Object binding;
    private long nextAccessCheck;
    private boolean opening;
    private String captureId, owner;
    private NativeMicrophone recording;
    private volatile NativeMicrophone.MeetingWriter writer;
    private int latestStart;

    static synchronized boolean authorize(String id) {
        if (authorizationIssued || active != null || monitoring) return false;
        generation++;
        authorizationIssued = true;
        authorized = id;
        return true;
    }

    static synchronized boolean keepRecording() {
        return active != null && active.running && (active.writer != null || active.opening)
            && active.captureId != null && accepts(active.captureId, active.session);
    }

    static boolean monitoring() { return monitoring; }

    @Override public void onTaskRemoved(Intent rootIntent) {
        if (!keepRecording()) {
            if (accepts(captureId, session)) revoke(captureId);
            stopSelf(latestStart);
        }
        super.onTaskRemoved(rootIntent);
    }

    // A late service start or a simultaneous first frame must not create an
    // untracked file after the activity confirms cancellation.
    static synchronized long generation() { return generation; }

    static synchronized boolean accepts(String id, long token) {
        return authorizationIssued && token != 0 && token == generation && java.util.Objects.equals(authorized, id);
    }

    static synchronized boolean revoke(String id) {
        if (!authorizationIssued || !java.util.Objects.equals(id, authorized)) return false;
        authorizationIssued = false;
        authorized = null;
        generation++;
        return active != null && active.opening;
    }

    private boolean openMeeting() throws IOException {
        if (owner == null || NativeMicrophone.findMeeting(this, owner) != null) throw new IOException("Recover previous meeting first");
        synchronized (MeetingCaptureService.class) {
            if (!running || !accepts(captureId, session) || !MeetingCallListener.connected(binding)) return false;
            opening = true;
        }
        // Publication may block on storage. While it is outstanding,
        // cancellation must keep the recovery handle even if stat says ENOENT.
        try {
            writer = RecordingService.openMeeting(recording);
            return running && !finishing && accepts(captureId, session) && stillConnected();
        } finally {
            synchronized (MeetingCaptureService.class) { opening = false; }
        }
    }
    private volatile boolean running, paused, finishing;
    private long nextStorageCheck;
    private boolean storageWarning;

    // One hour of mono PCM alone needs 115.2 MB. This is an early
    // warning, never a reason to discard audio or stop a working mic.
    static boolean lowSpace(long usable) { return usable >= 0 && usable < 120_000_000L; }

    private void checkStorage() {
        long now = SystemClock.elapsedRealtime();
        if (now < nextStorageCheck) return;
        nextStorageCheck = now + 15_000;
        boolean low = lowSpace(getNoBackupFilesDir().getUsableSpace());
        if (low && !storageWarning) report("system-audio-warning:手机剩余空间不足 120 MB，请尽快腾出空间或结束录音");
        storageWarning = low;
    }

    static void finish() {
        if (active != null) active.finishing = true;
        else if (messages != null) messages.accept("system-audio-ended");
    }

    // A user can stop a detached meeting without reopening the WebView.
    // Scope the intent to this exact recording, including pending-intent identity.
    Intent stopIntent() {
        if (captureId == null || writer == null) return null;
        return new Intent(this, MeetingCaptureService.class)
            .setAction("com.rookiehouse.lingji.STOP_MEETING." + captureId + "." + session)
            .putExtra("generation", session)
            .putExtra("stopMeeting", captureId);
    }

    static void acknowledge() {
        MeetingCaptureService instance = active;
        if (instance != null) instance.queued.updateAndGet(count -> Math.max(0, count - 1));
    }

    static void changePause(boolean pause, int elapsed) {
        if (active == null) return;
        active.paused = pause;
        active.showStatus(pause, elapsed, null);
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        latestStart = startId;
        if (intent != null && intent.hasExtra("stopMeeting")) {
            if (!running) stopSelf(startId);
            else if (captureId != null && captureId.equals(intent.getStringExtra("stopMeeting"))
                    && session == intent.getLongExtra("generation", 0)) finishing = true;
            return START_NOT_STICKY;
        }
        if (running) return START_NOT_STICKY;
        captureId = intent == null ? null : intent.getStringExtra("capture");
        session = intent == null ? 0 : intent.getLongExtra("generation", 0);
        if (!accepts(captureId, session)) {
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        recipient = new java.lang.ref.WeakReference<>(messages);
        try {
            android.app.Notification notice = RecordingService.notification(this, false, 0, "等待会议通话");
            if (Build.VERSION.SDK_INT >= 30) startForeground(2, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            else startForeground(2, notice);
        } catch (RuntimeException denied) {
            if (accepts(captureId, session)) revoke(captureId);
            send("system-audio-error:请回到聆记并允许麦克风权限后重试");
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        owner = intent == null ? null : intent.getStringExtra("owner");
        active = this;
        MeetingCallListener.watch(true);
        running = true;
        monitoring = true;
        try { new Thread(this::monitor, "lingji-meeting-audio").start(); }
        catch (RuntimeException failure) {
            monitoring = running = false;
            send("system-audio-error:无法启动录音，请稍后重试");
            stopSelf(startId);
        }
        return START_NOT_STICKY;
    }

    private boolean inMeeting(AudioManager audio) {
        return MeetingCallListener.inMeeting() && audio.getMode() == AudioManager.MODE_IN_COMMUNICATION;
    }

    // Android can revoke listener access without first notifying the app.
    // Recheck on the worker, never on each audio sample or under a class lock.
    private boolean stillConnected() {
        if (!MeetingCallListener.connected(binding)) return false;
        long now = SystemClock.elapsedRealtime();
        if (now < nextAccessCheck) return true;
        if (!MeetingCallListener.accessGranted(this)) return false;
        nextAccessCheck = now + 1000;
        return MeetingCallListener.connected(binding);
    }

    private void monitor() {
        int calls = 0;
        try {
            AudioManager audio = getSystemService(AudioManager.class);
            if (captureId != null) {
                // Warm the Keystore off both the UI and audio threads before opening AudioRecord.
                recording = new NativeMicrophone(this, captureId, owner);
                try { recording.prepareMeeting(); }
                catch (IOException failure) {
                    report("system-audio-error:无法启用会议录音加密保护，请解锁手机后重试");
                    return;
                }
            }
            if (!awaitConnection()) return;
            main.post(() -> { if (running && accepts(captureId, session) && MeetingCallListener.connected()) send("system-audio-armed"); });
            while (running && !finishing && accepts(captureId, session)) {
                if (!MeetingCallListener.connected(binding)) {
                    calls = 0;
                    if (!awaitConnection()) return;
                }
                if (!stillConnected()) break;
                calls = inMeeting(audio) ? calls + 1 : 0;
                SystemClock.sleep(250);
                if (calls >= 4) {
                    if (!MeetingCallListener.connected(binding) || !inMeeting(audio)) { calls = 0; continue; }
                    nextAccessCheck = 0;
                    if (stillConnected() && running && !finishing && accepts(captureId, session)) capture(audio);
                    break;
                }
            }
            if (running && !finishing && !stillConnected()) report("system-audio-error:通话通知连接中断，已停止录音，请检查授权");
        } catch (IOException | RuntimeException failure) {
            if (running) {
                if (captureId != null && lowSpace(getNoBackupFilesDir().getUsableSpace())) {
                    report("system-audio-error:录音中断，手机空间不足。请腾出空间后检查录音并恢复未保存的片段");
                } else report("system-audio-error:录音中断，请检查麦克风权限与可用存储空间");
            }
        } finally {
            monitoring = false;
            if (recording != null) recording.discardHeader();
            main.post(() -> {
                // The writer is now closed. A destroyed service must never
                // send an end event to a newly armed recording.
                if (active == this) stopSelf(latestStart);
                if (active == this) send("system-audio-ended");
            });
        }
    }

    private boolean awaitConnection() {
        nextAccessCheck = 0;
        for (int attempt = 0; attempt < 2 && running && !finishing && accepts(captureId, session); attempt++) {
            binding = MeetingCallListener.binding();
            if (binding != null && stillConnected()) return true;
            MeetingCallListener.reconnect(this);
            for (int i = 0; i < 10 && running && !finishing && !MeetingCallListener.connected(); i++) SystemClock.sleep(250);
        }
        if (!running || finishing || !accepts(captureId, session)) return false;
        binding = MeetingCallListener.binding();
        if (binding != null && stillConnected()) return true;
        report("system-audio-error:通话通知检测尚未连接，请检查授权后重试");
        return false;
    }

    private void capture(AudioManager audio) throws IOException {
        PowerManager.WakeLock lock = getSystemService(PowerManager.class)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LingJi:meeting");
        if (captureId != null) {
            lock.acquire();
            try { capture(audio, null, lock); }
            finally {
                try { if (writer != null) writer.close(); }
                finally { if (lock.isHeld()) lock.release(); }
            }
            return;
        }
        File file = File.createTempFile("meeting-", ".pcm", getNoBackupFilesDir());
        try (RandomAccessFile spool = new RandomAccessFile(file, "rw")) {
            // Only the live service owns this backlog. A process exit closes the unlinked file.
            if (!file.delete()) throw new IOException("Unable to secure meeting spool");
            lock.acquire();
            try { capture(audio, spool, lock); }
            finally {
                if (lock.isHeld()) lock.release();
                // A bridge ACK represents a durable write, including a short
                // last packet. Keep the backlog open until all ACKs arrive.
                while (running && sent < spool.length()) {
                    drain(spool);
                    if (sent < spool.length()) SystemClock.sleep(50);
                }
                main.post(() -> { if (running) send("system-audio-tail"); });
                while (running && queued.get() != 0) SystemClock.sleep(50);
            }
        } finally {
            if (file.exists()) file.delete();
        }
    }

    private void capture(AudioManager audio, RandomAccessFile spool, PowerManager.WakeLock lock) throws IOException {
        int minimum = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        AudioRecord recorder = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION,
            RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(minimum, SAMPLES * 8));
        NoiseSuppressor noise = null;
        short[] samples = new short[SAMPLES];
        boolean started = false, warned = false, micPaused = false;
        long endedAt = 0;
        try {
            if (!running || finishing || !stillConnected()) return;
            if (NoiseSuppressor.isAvailable()) {
                try {
                    noise = NoiseSuppressor.create(recorder.getAudioSessionId());
                    if (noise != null) noise.setEnabled(true);
                } catch (RuntimeException ignored) {}
            }
            recorder.startRecording();
            if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IOException("Cannot start meeting microphone");
            while (running && !finishing && (recording == null || !recording.ending)
                    && accepts(captureId, session) && stillConnected()) {
                if (paused && writer != null) {
                    if (!micPaused) {
                        recorder.stop();
                        writer.pause();
                        if (lock.isHeld()) lock.release();
                        micPaused = true;
                    }
                    long now = SystemClock.elapsedRealtime();
                    if (inMeeting(audio)) endedAt = 0;
                    else if (endedAt == 0) endedAt = now;
                    else if (now - endedAt >= 10_000) return;
                    SystemClock.sleep(250);
                    continue;
                }
                if (micPaused) {
                    lock.acquire();
                    recorder.startRecording();
                    if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IOException("Cannot resume meeting microphone");
                    micPaused = false;
                }
                int size = 0;
                while (running && size < SAMPLES) {
                    int count = recorder.read(samples, size, SAMPLES - size, AudioRecord.READ_BLOCKING);
                    if (count <= 0) throw new IllegalStateException("Audio read interrupted");
                    size += count;
                }
                if (!running || finishing || recording != null && recording.ending || !accepts(captureId, session) || !stillConnected()) break;
                if (spool != null) drain(spool);
                if (!inMeeting(audio)) {
                    long now = SystemClock.elapsedRealtime();
                    if (endedAt == 0) endedAt = now;
                    if (now - endedAt >= 10_000) return;
                    continue;
                }
                endedAt = 0;
                AudioRecordingConfiguration config = recorder.getActiveRecordingConfiguration();
                if (config == null || config.isClientSilenced()) {
                    if (!warned) report("system-audio-warning:会议应用正在占用麦克风，等待 Android 开放收音");
                    warned = true;
                    continue;
                }
                if (paused) continue;
                if (!started) {
                    if (captureId != null && !openMeeting()) return;
                    started = true;
                    main.post(() -> {
                        if (!running) return;
                        showStatus(false, 0, null);
                        send(captureId == null ? "system-audio-detected" : "system-audio-detected:" + captureId);
                    });
                }
                queue(samples, spool);
            }
        } finally {
            try { if (noise != null) noise.release(); } finally { recorder.release(); }
        }
    }

    private void queue(short[] samples, RandomAccessFile spool) throws IOException {
        for (int i = 0; i < SAMPLES; i++) {
            bytes[2 * i] = (byte)samples[i];
            bytes[2 * i + 1] = (byte)(samples[i] >> 8);
        }
        if (writer != null) {
            writer.append(bytes);
            checkStorage();
            return;
        }
        if (queued.get() < 32 && spool.length() == 0) {
            dispatchFrame();
            return;
        }
        long end = spool.length();
        spool.seek(end);
        try { spool.write(bytes); }
        catch (IOException failure) {
            // A short final write must not make the earlier full frames unreadable.
            spool.setLength(end);
            throw failure;
        }
    }

    private void drain(RandomAccessFile spool) throws IOException {
        long end = spool.length();
        if (sent == end) return;
        spool.seek(sent);
        while (running && sent < end && queued.get() < 32) {
            spool.readFully(bytes);
            sent += bytes.length;
            dispatchFrame();
        }
        if (sent == end) {
            spool.setLength(0);
            sent = 0;
        }
    }

    private void dispatchFrame() {
        queued.incrementAndGet();
        String data = Base64.encodeToString(bytes, Base64.NO_WRAP);
        main.post(() -> { if (running) send("system-audio-frame:" + data); });
    }

    private void showStatus(boolean pause, int elapsed, String waiting) {
        RecordingService.updateNotification(this, 2, pause, elapsed, waiting);
    }

    private void report(String message) { main.post(() -> { if (running) send(message); }); }

    private void send(String message) {
        // The page that happens to be visible now may own a different vault.
        // Never deliver a previous meeting's frames or terminal events to it.
        if (messages != null && recipient != null && messages == recipient.get()) messages.accept(message);
    }

    @Override public void onDestroy() {
        running = false;
        if (active == this) {
            if (accepts(captureId, session)) revoke(captureId);
            active = null;
            MeetingCallListener.watch(false);
        }
        if (recording != null) recording.stop();
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
