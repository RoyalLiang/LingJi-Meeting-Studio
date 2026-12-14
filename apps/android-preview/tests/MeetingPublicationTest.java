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
        String owner = UUID.randomUUID().toString().replace("-", "");
        owner += owner;
        for (int size : new int[]{0, 1, 59, 60}) {
            String id = UUID.randomUUID().toString();
            File file = NativeMicrophone.meetingFile(context, owner, id);
            check(file.createNewFile(), "isolated fragment");
            try {
                Files.write(file.toPath(), new byte[size]);
                String state = new NativeMicrophone(context, id, owner).restore();
                check((size < 60 ? "missing" : "locked").equals(state), "header length " + size);
                check((NativeMicrophone.findMeeting(context, owner) == null) == (size < 60), "discovery " + size);
                check(file.isFile() && file.length() == size, "preserve fragment");
            } finally { Files.delete(file.toPath()); }
        }

        String id = UUID.randomUUID().toString();
        File file = NativeMicrophone.meetingFile(context, owner, id);
        NativeMicrophone first = new NativeMicrophone(context, id, owner);
        NativeMicrophone second = new NativeMicrophone(context, id, owner);
        first.prepareMeeting();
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
        NativeMicrophone recovered = new NativeMicrophone(context, id, owner);
        check(recovered.restore().startsWith("status:8000:"), "valid winner");
        check(android.util.Base64.decode(recovered.read(0), 0).length == MeetingCipher.FRAME, "decrypt winner");
        check("end".equals(recovered.read(MeetingCipher.FRAME)) && recovered.releaseMeeting(MeetingCipher.FRAME), "release");
    }
}
