package com.rookiehouse.lingji.preview;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.util.ArrayList;
import java.util.Arrays;

/**
 * .lgm2 uses the same per-file wrapped key as .lgm1. Microphone callbacks
 * can be short, including before a pause. Store a two-byte length followed
 * by each independently authenticated record, never padding the PCM.
 * Split on whole seconds so random reads only scan one second of headers.
 */
final class ManualSpool {
    static final String EXTENSION = ".lgm2";
    private static final long MAX_FILE = 0x1_0000_0000L + 128L * 1024 * 1024;
    private static final int SECOND = 32000, MAX = 2000, TAG = 16;
    private final MeetingCipher cipher;
    private final ArrayList<Long> positions = new ArrayList<>();
    private long logical, physical = MeetingCipher.HEADER, restoredLength;
    boolean partial;

    boolean matches(long bytes, File file) {
        return logical == bytes && (partial ? file.length() == restoredLength : file.length() == physical);
    }

    ManualSpool(MeetingCipher cipher) { this.cipher = cipher; }

    private void advance(int count) throws IOException {
        if (logical + count > 0xffffffdaL) throw new IOException("Recording too large");
        if (logical % SECOND == 0) synchronized (positions) { positions.add(physical); }
        logical += count;
        physical += count + TAG + 2;
    }

    void append(FileOutputStream output, byte[] pcm, int count) throws IOException {
        if (count <= 0 || count > MAX || count > pcm.length || count % 2 != 0) throw new IOException("Invalid PCM block");
        if (physical + count + 2 * (TAG + 2) > MAX_FILE) throw new IOException("Recording too large");
        for (int at = 0; at < count;) {
            int length = Math.min(count - at, SECOND - (int)(logical % SECOND));
            byte[] sealed = cipher.manualBlock(true, logical, pcm, at, length);
            byte[] record = new byte[length + TAG + 2];
            record[0] = (byte)(length >>> 8);
            record[1] = (byte)length;
            System.arraycopy(sealed, 0, record, 2, sealed.length);
            output.write(record);
            advance(length);
            at += length;
        }
    }

    private static int count(RandomAccessFile input, long offset) throws IOException {
        int n = input.readUnsignedShort();
        if (n <= 0 || n > MAX || n % 2 != 0 || n > SECOND - offset % SECOND) throw new IOException("Invalid PCM range");
        return n;
    }

    long restore(File file) throws IOException {
        try (RandomAccessFile input = new RandomAccessFile(file, "r")) {
            long end = input.length();
            restoredLength = end;
            if (end > MAX_FILE) throw new IOException("Recording too large");
            while (physical + 2 <= end) {
                input.seek(physical);
                int length = count(input, logical);
                if (physical + 2 + length + TAG > end) break;
                advance(length);
            }
            partial = physical != end;
            return logical;
        }
    }

    void read(RandomAccessFile input, long offset, byte[] result) throws IOException {
        int second = (int)(offset / SECOND);
        long cursor = (long)second * SECOND;
        long start;
        synchronized (positions) {
            if (second >= positions.size()) throw new IOException("Missing recording range");
            start = positions.get(second);
        }
        input.seek(start);
        byte[] sealed = new byte[MAX + TAG];
        int written = 0;
        while (written < result.length) {
            int length = count(input, cursor);
            input.readFully(sealed, 0, length + TAG);
            byte[] plain = cipher.manualBlock(false, cursor, sealed, 0, length + TAG);
            try {
                int skip = (int)Math.max(0, offset - cursor);
                if (skip < length) {
                    int take = Math.min(length - skip, result.length - written);
                    System.arraycopy(plain, skip, result, written, take);
                    written += take;
                }
            } finally { Arrays.fill(plain, (byte)0); }
            cursor += length;
        }
    }
}
