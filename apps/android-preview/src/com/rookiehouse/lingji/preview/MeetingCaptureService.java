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
    private static MeetingCaptureService active;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicInteger queued = new AtomicInteger();
    private final byte[] bytes = new byte[SAMPLES * 2];
    private long sent;
    private static String authorized;
    private String captureId, owner;
    private NativeMicrophone recording;
    private volatile NativeMicrophone.MeetingWriter writer;
    private int latestStart;

    static synchronized boolean authorize(String id) {
        if (active != null) return false;
        authorized = id;
        return true;
    }

    static synchronized boolean keepRecording() {
        return active != null && active.running && active.writer != null
            && active.captureId != null && active.captureId.equals(authorized);
    }

    @Override public void onTaskRemoved(Intent rootIntent) {
        if (!keepRecording()) {
            revoke(captureId);
            stopSelf(latestStart);
        }
        super.onTaskRemoved(rootIntent);
    }

    // A late service start or a simultaneous first frame must not create an
    // untracked file after the activity confirms cancellation.
    static synchronized void revoke(String id) {
        if (id != null && id.equals(authorized)) authorized = null;
    }

    private boolean openMeeting() throws IOException {
        synchronized (MeetingCaptureService.class) {
            if (!running || !captureId.equals(authorized) || !MeetingCallListener.connected()) return false;
            if (owner == null || NativeMicrophone.findMeeting(this, owner) != null) throw new IOException("Recover previous meeting first");
            writer = RecordingService.openMeeting(recording);
            return true;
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
        else send("system-audio-ended");
    }

    // A user can stop a detached meeting without reopening the WebView.
    // Scope the intent to this exact recording, including pending-intent identity.
    Intent stopIntent() {
        if (captureId == null || writer == null) return null;
        return new Intent(this, MeetingCaptureService.class)
            .setAction("com.rookiehouse.lingji.STOP_MEETING." + captureId)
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
            else if (captureId != null && captureId.equals(intent.getStringExtra("stopMeeting"))) finishing = true;
            return START_NOT_STICKY;
        }
        if (running) return START_NOT_STICKY;
        try {
            android.app.Notification notice = RecordingService.notification(this, false, 0, "等待会议通话");
            if (Build.VERSION.SDK_INT >= 30) startForeground(2, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            else startForeground(2, notice);
        } catch (RuntimeException denied) {
            send("system-audio-error:请回到聆记并允许麦克风权限后重试");
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        captureId = intent == null ? null : intent.getStringExtra("capture");
        owner = intent == null ? null : intent.getStringExtra("owner");
        active = this;
        MeetingCallListener.watch(true);
        running = true;
        new Thread(this::monitor, "lingji-meeting-audio").start();
        return START_NOT_STICKY;
    }

    private boolean inMeeting(AudioManager audio) {
        return MeetingCallListener.inMeeting() && audio.getMode() == AudioManager.MODE_IN_COMMUNICATION;
    }

    private void monitor() {
        AudioManager audio = getSystemService(AudioManager.class);
        int calls = 0;
        long deadline = SystemClock.elapsedRealtime() + 5000;
        try {
            if (captureId != null) {
                // Warm the Keystore off both the UI and audio threads before opening AudioRecord.
                recording = new NativeMicrophone(this, captureId, owner);
                try { recording.prepareMeeting(); }
                catch (IOException failure) {
                    report("system-audio-error:无法启用会议录音加密保护，请解锁手机后重试");
                    return;
                }
            }
            while (running && !MeetingCallListener.connected() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(250);
            if (!running) return;
            if (!MeetingCallListener.connected()) {
                report("system-audio-error:通话通知检测尚未连接，请检查授权后重试");
                return;
            }
            main.post(() -> { if (running) send("system-audio-armed"); });
            while (running && MeetingCallListener.connected() && calls < 4) {
                calls = inMeeting(audio) ? calls + 1 : 0;
                SystemClock.sleep(250);
            }
            if (running && MeetingCallListener.connected()) capture(audio);
            if (running && !MeetingCallListener.connected()) report("system-audio-error:通话通知授权已关闭");
        } catch (IOException | RuntimeException failure) {
            if (running) {
                if (captureId != null && lowSpace(getNoBackupFilesDir().getUsableSpace())) {
                    report("system-audio-error:录音中断，手机空间不足。请腾出空间后检查录音并恢复未保存的片段");
                } else report("system-audio-error:录音中断，请检查麦克风权限与可用存储空间");
            }
        } finally {
            if (recording != null) recording.discardHeader();
            main.post(() -> {
                // The writer is now closed. A destroyed service must never
                // send an end event to a newly armed recording.
                if (active == this) stopSelf(latestStart);
                if (active == this || active == null && authorized == null) send("system-audio-ended");
            });
        }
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
            if (!running) return;
            if (NoiseSuppressor.isAvailable()) {
                try {
                    noise = NoiseSuppressor.create(recorder.getAudioSessionId());
                    if (noise != null) noise.setEnabled(true);
                } catch (RuntimeException ignored) {}
            }
            recorder.startRecording();
            if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IOException("Cannot start meeting microphone");
            while (running && !finishing && (recording == null || !recording.ending) && MeetingCallListener.connected()) {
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
                if (!running || finishing || recording != null && recording.ending || !MeetingCallListener.connected()) break;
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

    private static void send(String message) {
        if (messages != null) messages.accept(message);
    }

    @Override public void onDestroy() {
        running = false;
        revoke(captureId);
        if (active == this) {
            active = null;
            MeetingCallListener.watch(false);
        }
        if (recording != null) recording.stop();
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
