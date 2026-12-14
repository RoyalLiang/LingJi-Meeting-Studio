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
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;
import android.util.Base64;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.file.Files;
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
    private final Object pauseMonitor = new Object();
    private volatile boolean retired;
    private volatile boolean ownsFile;
    private StructStat identity;
    private volatile long available;
    private volatile double level;
    private volatile boolean failed, silenced;

    final String owner;
    private MeetingCipher cipher;
    private boolean wroteMeeting;
    private File stagedHeader;
    private ManualSpool manual;
    private static boolean swept;
    private static final java.util.Set<String> deferred = java.util.concurrent.ConcurrentHashMap.newKeySet();

    // Explicit, process-local deferral. Revalidate before hiding the handle.
    // Neither the file nor a pending outbox copy is removed.
    static boolean deferDamaged(Context context, String owner, String id) {
        if (owner == null || deferred.size() >= 16) return false;
        NativeMicrophone candidate = new NativeMicrophone(context, id, owner);
        if (!"damaged".equals(candidate.restore())) return false;
        deferred.add(candidate.file.getName());
        return true;
    }

    private static synchronized void sweepUnpublishedHeaders(File directory) {
        if (swept) return;
        swept = true;
        File[] files = directory.listFiles();
        if (files == null) return;
        for (File candidate : files) {
            // Only this process creates these names. This runs before the
            // first allocation, so no current staging file is a candidate.
            if (!candidate.getName().matches("[.]meeting-[0-9]+[.]pending")) continue;
            // File.length() also returns zero when stat fails. Never treat an
            // unreadable file or a symbolic link as a known empty header.
            try {
                StructStat stat = Os.lstat(candidate.getPath());
                if (OsConstants.S_ISREG(stat.st_mode) && stat.st_size <= MeetingCipher.HEADER) candidate.delete();
            } catch (ErrnoException ignored) { /* Preserve unverified files. */ }
        }
    }

    private static void syncDirectory(File directory) throws IOException {
        try {
            java.io.FileDescriptor fd = android.system.Os.open(directory.getPath(),
                android.system.OsConstants.O_RDONLY, 0);
            try { android.system.Os.fsync(fd); }
            finally { android.system.Os.close(fd); }
        } catch (android.system.ErrnoException error) { throw new IOException("Recording directory sync failed", error); }
    }

    static File meetingFile(Context context, String owner, String id) {
        String stem = "meeting-" + owner + "-" + id;
        File old = new File(context.getNoBackupFilesDir(), stem + ".pcm");
        return old.exists() ? old : new File(context.getNoBackupFilesDir(), stem + MeetingCipher.EXTENSION);
    }

    // A WebView can die before flushing localStorage. Only disclose a
    // matching vault's handle, never a list of captures.
    static String findMeeting(Context context, String owner) {
        String prefix = "meeting-" + owner + "-";
        File[] files = context.getNoBackupFilesDir().listFiles();
        if (files != null) for (File file : files) {
            String name = file.getName();
            if (!name.startsWith(prefix) || !file.isFile() || deferred.contains(name)) continue;
            String suffix = name.substring(prefix.length());
            if (suffix.matches("[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}[.](?:pcm|lgm1)")) {
                if (MeetingCipher.incompleteHeader(file)) continue;
                return suffix.substring(0, 36) + ":" + file.lastModified() + ":" + MeetingCipher.length(file) + ":" + file.getUsableSpace()
                    + ":" + file.length() + ":" + (name.endsWith(".pcm") ? "legacy" : "encrypted");
            }
        }
        return null;
    }

    private boolean readToEnd;

    NativeMicrophone(Context context, String id) {
        this(context, id, null);
    }

    static File manualFile(Context context, String id) {
        File old = new File(context.getNoBackupFilesDir(), "recording-" + id + ".pcm");
        return old.exists() ? old : new File(context.getNoBackupFilesDir(), "recording-" + id + ManualSpool.EXTENSION);
    }

    NativeMicrophone(Context context, String id, String owner) {
        this.owner = owner;
        this.id = id;
        file = owner == null ? manualFile(context, id) : meetingFile(context, owner, id);
        lock = context.getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LingJi:recording");
        lock.setReferenceCounted(false);
    }

    void prepareMeeting() throws IOException {
        if (owner == null || !file.getName().endsWith(MeetingCipher.EXTENSION) || file.exists() || wroteMeeting) {
            throw new IOException("Unsafe meeting target");
        }
        if (stagedHeader != null) throw new IOException("Meeting already prepared");
        prepareHeader();
    }

    private void prepareHeader() throws IOException {
        sweepUnpublishedHeaders(file.getParentFile());
        cipher = MeetingCipher.create(file);
        // Sync only the wrapped key here, before taking either service lock.
        // A crash before publication leaves no discoverable recording.
        stagedHeader = File.createTempFile(".meeting-", ".pending", file.getParentFile());
        try (FileOutputStream stage = new FileOutputStream(stagedHeader)) {
            stage.write(cipher.header);
            stage.getFD().sync();
        } catch (IOException failure) {
            discardHeader();
            throw failure;
        }
    }

    void discardHeader() {
        if (stagedHeader != null) {
            stagedHeader.delete();
            stagedHeader = null;
        }
    }

    String restore() {
        if (Files.notExists(file.toPath()) || MeetingCipher.incompleteHeader(file)) return "missing";
        try { identity = Os.lstat(file.getPath()); }
        catch (ErrnoException failure) { return "error"; }
        if (!OsConstants.S_ISREG(identity.st_mode) || !file.canRead()) return "error";
        long length = MeetingCipher.length(file);
        boolean isManual = file.getName().endsWith(ManualSpool.EXTENSION);
        if (isManual || file.getName().endsWith(MeetingCipher.EXTENSION)) {
            try {
                cipher = MeetingCipher.restore(file);
                if (isManual) {
                    manual = new ManualSpool(cipher);
                    length = manual.restore(file);
                    failed = manual.partial;
                } else failed = MeetingCipher.partial(file);
            } catch (MeetingCipher.InvalidHeader failure) { return "damaged"; }
            catch (IOException failure) { return "locked"; }
        }
        if (length > WAV_LIMIT + 1 || !samePath()) return "error";
        available = length & ~1L; // A torn last sample does not invalidate the whole recording.
        ownsFile = done = ready = true;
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
    static final class Checkpoints implements AutoCloseable {
        interface Sync { void run() throws IOException; }
        private final Sync sync;
        private CompletableFuture<Void> pending = CompletableFuture.completedFuture(null);
        private long synced;
        Checkpoints(FileOutputStream output) { this(() -> output.getFD().sync()); }
        Checkpoints(Sync sync) { this.sync = sync; }

        private void awaitSync() throws IOException {
            try { pending.join(); }
            catch (java.util.concurrent.CompletionException failure) {
                throw new IOException("Recording checkpoint failed", failure.getCause());
            }
        }

        void update(long length) throws IOException {
            if (length - synced < 1_048_576 || !pending.isDone()) return;
            awaitSync();
            pending = CompletableFuture.runAsync(() -> {
                try { sync.run(); }
                catch (IOException failure) { throw new java.util.concurrent.CompletionException(failure); }
            });
            synced = length;
        }

        void flush() throws IOException {
            IOException prior = null;
            try { awaitSync(); } catch (IOException failure) { prior = failure; }
            try { sync.run(); }
            catch (IOException failure) {
                if (prior == null) throw failure;
                prior.addSuppressed(failure);
            }
            if (prior != null) throw prior;
        }

        @Override public void close() throws IOException { flush(); }
    }

    private FileOutputStream publishHeader() throws IOException {
        FileOutputStream opened = null;
        try {
            opened = new FileOutputStream(stagedHeader, true);
            if (opened.getChannel().size() != cipher.header.length) throw new IOException("Incomplete meeting header");
            try { identity = Os.fstat(opened.getFD()); }
            catch (ErrnoException failure) { throw new IOException("Recording identity unavailable", failure); }
            // A same-directory move uses rename on Android. Serialize the
            // no-replace check across all writers in this app process.
            synchronized (NativeMicrophone.class) {
                Files.move(stagedHeader.toPath(), file.toPath());
                ownsFile = true;
            }
            stagedHeader = null;
            return opened;
        } catch (IOException | RuntimeException failure) {
            if (opened != null) try { opened.close(); } catch (IOException ignored) {}
            throw failure;
        } finally {
            discardHeader();
        }
    }


    // A meeting already owns its AudioRecord. Publish only complete writes to
    // the same offset-based reader used by manual recordings.
    final class MeetingWriter implements AutoCloseable {
        private final FileOutputStream output;
        private final Checkpoints checkpoints;

        MeetingWriter() throws IOException {
            if (cipher == null) prepareMeeting();
            if (wroteMeeting || ready || done || stagedHeader == null) throw new IOException("Recording already exists");
            wroteMeeting = true;
            output = publishHeader();
            checkpoints = new Checkpoints(output);
        }

        void append(byte[] pcm) throws IOException {
            if (available + pcm.length > WAV_LIMIT) throw new IOException("Meeting size limit");
            output.write(cipher.seal(pcm, available));
            long energy = 0;
            for (int i = 0; i < pcm.length; i += 2) {
                int value = (pcm[i] & 255) | (pcm[i + 1] << 8);
                energy += (long)value * value;
            }
            level = Math.sqrt((double)energy * 2 / pcm.length) / 32768;
            available += pcm.length;
            if (!ready) syncDirectory(file.getParentFile());
            ready = true;
            checkpoints.update(available);
        }

        void pause() throws IOException {
            level = 0;
            checkpoints.flush();
        }

        @Override public void close() throws IOException {
            try (FileOutputStream stream = output) {
                checkpoints.close();
            } catch (IOException error) {
                failed = true;
                throw error;
            } finally {
                available = MeetingCipher.length(file);
                failed |= MeetingCipher.partial(file);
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
            if (file.exists() || !file.getName().endsWith(ManualSpool.EXTENSION)) throw new IOException("Recording already exists");
            prepareHeader();
            manual = new ManualSpool(cipher);
        } catch (IOException | RuntimeException failure) {
            failed = done = true;
            if (lock.isHeld()) lock.release();
            return;
        }
        try (FileOutputStream output = publishHeader(); Checkpoints checkpoint = new Checkpoints(output)) {
            syncDirectory(file.getParentFile());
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
                    if (lock.isHeld()) lock.release();
                    synchronized (pauseMonitor) {
                        while (paused && !ending) pauseMonitor.wait();
                    }
                    if (ending) break;
                    lock.acquire();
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
                manual.append(output, pcm, frames * 2);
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
        if (!ready && done) return "status:" + available + ":0:ended";
        return ready ? "status:" + available + ":" + level + (silenced ? ":silenced" : ":active") : "status:starting";
    }

    String read(long offset) { return read(offset, false); }

    synchronized String read(long offset, boolean batch) {
        if (retired) return "error";
        boolean complete = done;
        long length = available;
        if (offset < 0 || offset > length || offset % 2 != 0) return "error";
        int size = (int)Math.min(length - offset, RATE * 2 * (batch && complete ? 8 : 1));
        if (!complete && size != RATE * 2) return ready ? "wait" : "starting";
        if (size == 0) {
            readToEnd = true;
            return failed ? "interrupted" : "end";
        }
        byte[] bytes = new byte[size];
        try {
            if (reader == null) {
                RandomAccessFile opened = new RandomAccessFile(file, "r");
                try {
                    if (!sameFile(Os.fstat(opened.getFD()))) return "error";
                    reader = opened;
                } catch (ErrnoException failure) { return "error"; }
                finally { if (reader == null) opened.close(); }
            }
            if (manual != null) manual.read(reader, offset, bytes);
            else if (cipher != null) cipher.read(reader, offset, bytes);
            else {
                reader.seek(offset);
                reader.readFully(bytes);
            }
            return Base64.encodeToString(bytes, Base64.NO_WRAP);
        } catch (IOException failure) {
            return cipher == null ? "error" : "unreadable";
        } finally { java.util.Arrays.fill(bytes, (byte)0); }
    }

    void pause(boolean value) {
        paused = value;
        synchronized (pauseMonitor) { pauseMonitor.notifyAll(); }
    }

    void stop() {
        // The audio thread owns all JNI calls. A read covers at most one block.
        ending = true;
        synchronized (pauseMonitor) { pauseMonitor.notifyAll(); }
    }

    void retire() {
        retired = true;
        // Do not wait for a large decrypt/read on Android's main thread.
        CompletableFuture.runAsync(this::closeReader);
    }

    synchronized void closeReader() {
        retired = true;
        try { if (reader != null) reader.close(); } catch (IOException ignored) {}
        reader = null;
    }

    synchronized boolean releaseMeeting(long bytes) {
        if (owner == null || !done || !readToEnd || retired || bytes != available || bytes != (MeetingCipher.length(file) & ~1L)) return false;
        return release();
    }

    synchronized boolean releaseManual(long bytes) {
        if (owner != null || !done || !readToEnd || bytes != available || retired) return false;
        if (manual != null ? !manual.matches(bytes, file) : (file.length() & ~1L) != bytes) return false;
        return release();
    }

    // A late receipt must never unlink a different recording, even if its
    // name and byte count match and the old descriptor still reads to EOF.
    private boolean sameFile(StructStat current) {
        return identity != null && OsConstants.S_ISREG(current.st_mode)
            && identity.st_dev == current.st_dev && identity.st_ino == current.st_ino;
    }

    private boolean samePath() {
        try { return sameFile(Os.lstat(file.getPath())); }
        catch (ErrnoException failure) { return false; }
    }

    synchronized boolean release() {
        if (!done) return false;
        if (!ownsFile) return Files.notExists(file.toPath());
        // Android permits unlinking an open file. If cleanup fails the user
        // must still be able to reattach and read it in this process.
        synchronized (NativeMicrophone.class) {
            if (!Files.notExists(file.toPath()) && (!samePath() || !file.delete())) return false;
        }
        closeReader();
        return true;
    }
}
