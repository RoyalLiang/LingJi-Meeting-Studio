package com.rookiehouse.lingji.preview;

import android.content.Context;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioRecordingConfiguration;
import android.os.Build;
import android.os.SystemClock;
import android.media.MediaRecorder;
import android.media.audiofx.NoiseSuppressor;
import android.os.PowerManager;
import android.os.Process;
import android.util.Base64;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.util.concurrent.CompletableFuture;

/** Records independently of WebView scheduling. The page drains completed PCM blocks. */
final class NativeMicrophone {
    private static final int RATE = 16000;
    private static final int BLOCK = RATE / 16;
    private static final long WAV_LIMIT = 0xffffffdaL;
    private final File file;
    private final PowerManager.WakeLock lock;
    final String id;
    volatile boolean paused, ending, ready, done;
    private RandomAccessFile reader;
    private boolean retired;
    private volatile long available;
    private volatile double level;
    private volatile boolean failed, silenced;

    final String owner;

    static File meetingFile(Context context, String owner, String id) {
        return new File(context.getNoBackupFilesDir(), "meeting-" + owner + "-" + id + ".pcm");
    }

    // A WebView can die before flushing localStorage. Only disclose a
    // matching vault's handle, never a list of captures.
    static String findMeeting(Context context, String owner) {
        String prefix = "meeting-" + owner + "-";
        File[] files = context.getNoBackupFilesDir().listFiles();
        if (files != null) for (File file : files) {
            String name = file.getName();
            if (!name.startsWith(prefix) || !file.isFile()) continue;
            String suffix = name.substring(prefix.length());
            if (suffix.matches("[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}[.]pcm")) {
                return suffix.substring(0, 36) + ":" + file.lastModified() + ":" + file.length() + ":" + file.getUsableSpace();
            }
        }
        return null;
    }

    private boolean readToEnd;

    NativeMicrophone(Context context, String id) {
        this(context, id, null);
    }

    NativeMicrophone(Context context, String id, String owner) {
        this.owner = owner;
        this.id = id;
        file = owner == null ? new File(context.getNoBackupFilesDir(), "recording-" + id + ".pcm")
            : meetingFile(context, owner, id);
        lock = context.getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LingJi:recording");
        lock.setReferenceCounted(false);
    }

    String restore() {
        long length = file.length();
        if (!file.exists()) return "missing";
        if (!file.isFile() || !file.canRead() || length > WAV_LIMIT + 1) return "error";
        available = length & ~1L; // A torn last sample does not invalidate the whole recording.
        done = ready = true;
        return status();
    }

    void start(Context context) {
        AudioManager manager = context.getSystemService(AudioManager.class);
        new Thread(() -> capture(manager), "lingji-native-microphone").start();
    }

    private static AudioRecord open(int mask) {
        int min = AudioRecord.getMinBufferSize(RATE, mask, AudioFormat.ENCODING_PCM_16BIT);
        if (min <= 0) throw new IllegalStateException("Unsupported microphone format");
        AudioRecord record = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION,
            RATE, mask, AudioFormat.ENCODING_PCM_16BIT, Math.max(min * 2, RATE * 2 * (mask == AudioFormat.CHANNEL_IN_STEREO ? 2 : 1)));
        if (record.getState() == AudioRecord.STATE_INITIALIZED) return record;
        record.release();
        throw new IllegalStateException("Microphone unavailable");
    }

    private static AudioRecord openMicrophone(AudioManager manager) {
        for (AudioDeviceInfo device : manager.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            if (device.getType() != AudioDeviceInfo.TYPE_BUILTIN_MIC) continue;
            for (int count : device.getChannelCounts()) {
                if (count != 2) continue;
                try { return open(AudioFormat.CHANNEL_IN_STEREO); }
                catch (RuntimeException unsupported) { return open(AudioFormat.CHANNEL_IN_MONO); }
            }
        }
        return open(AudioFormat.CHANNEL_IN_MONO);
    }

    // Keep periodic fsync off the audio callback. At most one sync can be in flight.
    private static final class Checkpoints implements AutoCloseable {
        private final FileOutputStream output;
        private CompletableFuture<Void> pending = CompletableFuture.completedFuture(null);
        private long synced;
        Checkpoints(FileOutputStream output) { this.output = output; }

        void update(long length) {
            if (length - synced < 1_048_576 || !pending.isDone()) return;
            pending.join();
            pending = CompletableFuture.runAsync(() -> {
                try { output.getFD().sync(); }
                catch (IOException failure) { throw new java.util.concurrent.CompletionException(failure); }
            });
            synced = length;
        }

        void flush() throws IOException {
            pending.join();
            output.getFD().sync();
        }

        @Override public void close() throws IOException { flush(); }
    }

    // A meeting already owns its AudioRecord. Publish only complete writes to
    // the same offset-based reader used by manual recordings.
    final class MeetingWriter implements AutoCloseable {
        private final FileOutputStream output;
        private final Checkpoints checkpoints;

        MeetingWriter() throws IOException {
            if (owner == null || !file.createNewFile()) throw new IOException("Recording already exists");
            try {
                output = new FileOutputStream(file);
                checkpoints = new Checkpoints(output);
            } catch (IOException failure) {
                file.delete();
                throw failure;
            }
        }

        void append(byte[] pcm) throws IOException {
            if (available + pcm.length > WAV_LIMIT) throw new IOException("Meeting size limit");
            output.write(pcm);
            long energy = 0;
            for (int i = 0; i < pcm.length; i += 2) {
                int value = (pcm[i] & 255) | (pcm[i + 1] << 8);
                energy += (long)value * value;
            }
            level = Math.sqrt((double)energy * 2 / pcm.length) / 32768;
            available += pcm.length;
            ready = true;
            checkpoints.update(available);
        }

        @Override public void close() throws IOException {
            try (FileOutputStream stream = output) {
                checkpoints.close();
            } finally {
                available = file.length() & ~1L;
                ready = done = true;
            }
        }
    }

    private void capture(AudioManager manager) {
        AudioRecord recorder = null;
        NoiseSuppressor noise = null;
        try {
            Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO);
            lock.acquire();
            if (!file.createNewFile()) throw new IOException("Recording already exists");
        } catch (IOException | RuntimeException failure) {
            failed = done = true;
            if (lock.isHeld()) lock.release();
            return;
        }
        try (FileOutputStream output = new FileOutputStream(file); Checkpoints checkpoint = new Checkpoints(output)) {
            recorder = openMicrophone(manager);
            if (NoiseSuppressor.isAvailable()) {
                try {
                    noise = NoiseSuppressor.create(recorder.getAudioSessionId());
                    if (noise != null) noise.setEnabled(true);
                } catch (RuntimeException ignored) {}
            }
            int channels = recorder.getChannelCount();
            short[] samples = new short[BLOCK * channels];
            byte[] pcm = new byte[BLOCK * 2];
            double previous = 0, filtered = 0, right = 0;
            if (ending) return;
            recorder.startRecording();
            if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IllegalStateException("Microphone capture did not start");
            ready = true;
            long nextStatus = 0;
            while (!ending && available < WAV_LIMIT) {
                if (paused) {
                    recorder.stop();
                    previous = filtered = right = level = 0;
                    silenced = false;
                    checkpoint.flush();
                    synchronized (this) {
                        if (lock.isHeld()) lock.release();
                        while (paused && !ending) wait();
                        if (ending) break;
                        lock.acquire();
                    }
                    recorder.startRecording();
                    if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) throw new IOException("Cannot resume microphone");
                }
                final int count = recorder.read(samples, 0, samples.length, AudioRecord.READ_BLOCKING);
                if (count <= 0) {
                    if (ending) break;
                    throw new IOException("Microphone read failed");
                }
                if (Build.VERSION.SDK_INT >= 29 && SystemClock.elapsedRealtime() >= nextStatus) {
                    AudioRecordingConfiguration state = recorder.getActiveRecordingConfiguration();
                    silenced = state != null && state.isClientSilenced();
                    nextStatus = SystemClock.elapsedRealtime() + 1000;
                }
                if (paused || silenced) { previous = filtered = 0; continue; }
                final int frames = (int)Math.min(count / channels, (WAV_LIMIT - available) / 2);
                long correlation = 0;
                if (channels == 2) {
                    for (int i = 0; i < frames; i++) correlation += (long)samples[i * 2] * samples[i * 2 + 1];
                }
                long energy = 0;
                for (int i = 0; i < frames; i++) {
                    double sample = samples[i * channels];
                    // A phase-opposed stereo route would cancel speech if averaged.
                    if (channels == 2) {
                        right += ((correlation >= 0 ? .5 : 0) - right) * .01;
                        sample += right * (samples[i * 2 + 1] - sample);
                    }
                    filtered = .974 * (filtered + sample - previous);
                    previous = sample;
                    int value = (int)Math.max(-32768, Math.min(32767, Math.round(filtered)));
                    pcm[i * 2] = (byte)value;
                    pcm[i * 2 + 1] = (byte)(value >> 8);
                    energy += (long)value * value;
                }
                output.write(pcm, 0, frames * 2);
                level = frames == 0 ? 0 : Math.sqrt((double)energy / frames) / 32768;
                available += frames * 2;
                checkpoint.update(available);
            }
        } catch (IOException | InterruptedException | RuntimeException failure) {
            failed = true;
        } finally {
            try { if (noise != null) noise.release(); } catch (RuntimeException ignored) {}
            try { if (recorder != null) recorder.release(); } catch (RuntimeException ignored) {}
            try { if (lock.isHeld()) lock.release(); } finally { done = true; }
        }
    }

    String status() {
        if (!ready && done) return failed ? "interrupted" : "end";
        return ready ? "status:" + available + ":" + level + (silenced ? ":silenced" : ":active") : "status:starting";
    }

    synchronized String read(long offset) {
        if (retired) return "error";
        boolean complete = done;
        long length = available;
        if (offset < 0 || offset > length || offset % 2 != 0) return "error";
        int size = (int)Math.min(length - offset, RATE * 2);
        if (!complete && size != RATE * 2) return ready ? "wait" : "starting";
        if (size == 0) {
            readToEnd = true;
            return failed ? "interrupted" : "end";
        }
        byte[] bytes = new byte[size];
        try {
            if (reader == null) reader = new RandomAccessFile(file, "r");
            reader.seek(offset);
            reader.readFully(bytes);
            return Base64.encodeToString(bytes, Base64.NO_WRAP);
        } catch (IOException failure) {
            return "error";
        }
    }

    synchronized void pause(boolean value) {
        paused = value;
        notifyAll();
    }

    synchronized void stop() {
        // The audio thread owns all JNI calls. A read covers at most one block.
        ending = true;
        notifyAll();
    }

    synchronized void closeReader() {
        retired = true;
        try { if (reader != null) reader.close(); } catch (IOException ignored) {}
        reader = null;
    }

    synchronized boolean releaseMeeting(long bytes) {
        if (owner == null || !done || !readToEnd || bytes != available || bytes != (file.length() & ~1L)) return false;
        return release();
    }

    synchronized boolean release() {
        if (!done) return false;
        // Android permits unlinking an open file. If cleanup fails the user
        // must still be able to reattach and read it in this process.
        if (file.exists() && !file.delete()) return false;
        closeReader();
        return true;
    }
}
