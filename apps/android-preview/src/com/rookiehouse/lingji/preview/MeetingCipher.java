package com.rookiehouse.lingji.preview;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * .lgm1 = 12-byte Keystore IV + wrapped 32-byte session key + 16-byte tag,
 * followed by independently authenticated 250 ms PCM blocks. Files are
 * create-only. Never resume a writer or reuse a session key after a restart.
 */
final class MeetingCipher {
    static final String EXTENSION = ".lgm1";
    static final int FRAME = 8000;
    static final int HEADER = 60, RECORD = FRAME + 16;
    private static final String ALIAS = "lingji.meeting.wrap.v1";
    private static final String MODE = "AES/GCM/NoPadding";
    private final SecretKey session;
    // One capture writer and one serialized reader. Never share mutable
    // Cipher state between the two, even when reading an active capture.
    private Cipher encryptor, decryptor;
    static final class InvalidHeader extends IOException {
        InvalidHeader(Throwable cause) { super("Meeting header authentication failed", cause); }
    }
    final byte[] header;

    private MeetingCipher(byte[] key, byte[] header) {
        session = new SecretKeySpec(key, "AES");
        this.header = header;
    }

    private static synchronized SecretKey master(boolean create) throws GeneralSecurityException, IOException {
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        if (keys.containsAlias(ALIAS)) return (SecretKey)keys.getKey(ALIAS, null);
        if (!create) throw new java.security.UnrecoverableKeyException("Meeting key unavailable");
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }

    static MeetingCipher create(File file) throws IOException {
        byte[] key = new byte[32];
        try {
            new SecureRandom().nextBytes(key);
            Cipher cipher = Cipher.getInstance(MODE);
            cipher.init(Cipher.ENCRYPT_MODE, master(true));
            cipher.updateAAD(file.getName().getBytes(StandardCharsets.US_ASCII));
            byte[] wrapped = cipher.doFinal(key);
            if (cipher.getIV().length != 12 || wrapped.length != 48) throw new IOException("Unexpected meeting header");
            return new MeetingCipher(key, ByteBuffer.allocate(HEADER).put(cipher.getIV()).put(wrapped).array());
        } catch (GeneralSecurityException | RuntimeException failure) {
            throw new IOException("Cannot protect meeting data", failure);
        } finally { Arrays.fill(key, (byte)0); }
    }

    static MeetingCipher restore(File file) throws IOException {
        byte[] header = new byte[HEADER];
        try (RandomAccessFile source = new RandomAccessFile(file, "r")) {
            source.readFully(header);
            Cipher cipher = Cipher.getInstance(MODE);
            cipher.init(Cipher.DECRYPT_MODE, master(false), new GCMParameterSpec(128, header, 0, 12));
            cipher.updateAAD(file.getName().getBytes(StandardCharsets.US_ASCII));
            byte[] key = cipher.doFinal(header, 12, 48);
            try { return new MeetingCipher(key, header); }
            finally { Arrays.fill(key, (byte)0); }
        } catch (javax.crypto.AEADBadTagException | java.security.UnrecoverableKeyException
                 | android.security.keystore.KeyPermanentlyInvalidatedException failure) {
            throw new InvalidHeader(failure);
        } catch (GeneralSecurityException | RuntimeException failure) {
            throw new IOException("Cannot unlock meeting data", failure);
        }
    }

    // Old builds could be killed between creating the final path and writing
    // its header. Such files cannot contain a single complete PCM record.
    // Do not hide a valid recording if stat failed. Never delete the fragment.
    static boolean incompleteHeader(File file) {
        if (!file.getName().endsWith(EXTENSION) && !file.getName().endsWith(ManualSpool.EXTENSION)) return false;
        try { return java.nio.file.Files.size(file.toPath()) < HEADER; }
        catch (IOException failure) { return false; }
    }

    static long length(File file) {
        if (!file.getName().endsWith(EXTENSION)) return file.length();
        return Math.max(0, file.length() - HEADER) / RECORD * FRAME;
    }

    static boolean partial(File file) {
        return file.length() < HEADER || (file.length() - HEADER) % RECORD != 0;
    }

    // Per-session key + zero-based record index makes each nonce unique.
    private Cipher block(int mode, long index) throws GeneralSecurityException {
        if (mode == Cipher.ENCRYPT_MODE && encryptor == null) encryptor = Cipher.getInstance(MODE);
        if (mode == Cipher.DECRYPT_MODE && decryptor == null) decryptor = Cipher.getInstance(MODE);
        Cipher cipher = mode == Cipher.ENCRYPT_MODE ? encryptor : decryptor;
        byte[] nonce = ByteBuffer.allocate(12).putInt(0).putLong(index).array();
        cipher.init(mode, session, new GCMParameterSpec(128, nonce));
        return cipher;
    }

    // Manual records have variable callback lengths. Their per-file key
    // is distinct and their nonce is the logical PCM byte offset.
    byte[] manualBlock(boolean writing, long offset, byte[] bytes, int at, int length) throws IOException {
        try { return block(writing ? Cipher.ENCRYPT_MODE : Cipher.DECRYPT_MODE, offset).doFinal(bytes, at, length); }
        catch (GeneralSecurityException | RuntimeException failure) { throw new IOException("Manual audio authentication failed", failure); }
    }

    byte[] seal(byte[] pcm, long offset) throws IOException {
        if (pcm.length != FRAME || offset % FRAME != 0) throw new IOException("Invalid meeting frame");
        try { return block(Cipher.ENCRYPT_MODE, offset / FRAME).doFinal(pcm); }
        catch (GeneralSecurityException | RuntimeException failure) { throw new IOException("Cannot encrypt meeting frame", failure); }
    }

    void read(RandomAccessFile input, long offset, byte[] result) throws IOException {
        if (offset % FRAME != 0 || result.length % FRAME != 0) throw new IOException("Invalid meeting range");
        long index = offset / FRAME;
        input.seek(HEADER + index * RECORD);
        byte[] sealed = new byte[RECORD];
        try {
            for (int at = 0; at < result.length; at += FRAME) {
                input.readFully(sealed);
                block(Cipher.DECRYPT_MODE, index++).doFinal(sealed, 0, RECORD, result, at);
            }
        } catch (GeneralSecurityException | RuntimeException failure) {
            throw new IOException("Meeting frame authentication failed", failure);
        }
    }
}
