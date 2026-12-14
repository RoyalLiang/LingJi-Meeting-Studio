package com.rookiehouse.lingji.preview;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

public final class RecordingService extends Service {
    private static final String CHANNEL = "recording-status";
    // All membership changes share one monitor. Disk reads run outside it.
    private static NativeMicrophone capture;
    private static String rejected, denied;
    private boolean foreground;

    private static void replace(NativeMicrophone next) {
        if (capture != null) capture.closeReader();
        capture = next;
    }

    static synchronized NativeMicrophone.MeetingWriter openMeeting(NativeMicrophone next) throws java.io.IOException {
        if (capture != null && !capture.done) throw new java.io.IOException("Recording busy");
        NativeMicrophone.MeetingWriter writer = next.new MeetingWriter();
        replace(next);
        return writer;
    }

    static synchronized boolean releaseMeeting(android.content.Context context, String owner, String id, long bytes) {
        if (capture == null || !capture.id.equals(id) || !owner.equals(capture.owner)) {
            // Retrying a lost delete receipt after the file has gone is safe.
            return !NativeMicrophone.meetingFile(context, owner, id).exists();
        }
        if (!capture.releaseMeeting(bytes)) return false;
        capture = null;
        return true;
    }

    static synchronized String attach(android.content.Context context, String id) {
        return attach(context, id, null);
    }

    static synchronized String attach(android.content.Context context, String id, String owner) {
        if (capture == null || !capture.id.equals(id) && capture.done) {
            NativeMicrophone saved = new NativeMicrophone(context, id, owner);
            String result = saved.restore();
            if (!saved.done) return result;
            replace(saved);
        }
        return capture.id.equals(id) && java.util.Objects.equals(capture.owner, owner) ? capture.status() : "error";
    }

    static synchronized void release(String id) {
        if (capture != null && capture.owner == null && capture.id.equals(id) && capture.release()) capture = null;
    }

    static String read(String id, long offset) {
        return read(id, offset, null);
    }

    static String read(String id, long offset, String owner) {
        NativeMicrophone active;
        synchronized (RecordingService.class) {
            active = capture;
            if (active == null || !active.id.equals(id)) {
                return id.equals(denied) ? "permission" : id.equals(rejected) ? "error" : "starting";
            }
        }
        if (!java.util.Objects.equals(active.owner, owner)) return "error";
        return active.read(offset);
    }

    static synchronized String status(String id) { return status(id, null); }

    static synchronized String status(String id, String owner) {
        if (capture != null && capture.id.equals(id) && java.util.Objects.equals(capture.owner, owner)) return capture.status();
        return id.equals(denied) ? "permission" : id.equals(rejected) ? "error" : "status:starting";
    }

    static synchronized void finish(String id) { finish(id, null); }

    static synchronized void finish(String id, String owner) {
        if (capture != null && capture.id.equals(id) && java.util.Objects.equals(capture.owner, owner)) capture.stop();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        synchronized (RecordingService.class) {
            if (intent != null && intent.hasExtra("paused")) {
                boolean paused = intent.getBooleanExtra("paused", false);
                if (!foreground) {
                    stopSelf(startId);
                    return START_NOT_STICKY;
                }
                if (capture != null && !capture.done) capture.pause(paused);
                updateNotification(this, 1, paused, intent.getIntExtra("elapsed", 0), null);
                return START_NOT_STICKY;
            }
            String id = intent == null ? null : intent.getStringExtra("capture");
            if (!foreground) {
                try {
                    Notification notice = notification(this, false, 0, null);
                    if (Build.VERSION.SDK_INT >= 30) startForeground(1, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
                    else startForeground(1, notice);
                    foreground = true;
                } catch (RuntimeException failure) {
                    denied = id;
                    stopSelf(startId);
                    return START_NOT_STICKY;
                }
            }
            if (id == null || capture != null && capture.id.equals(id)) return START_NOT_STICKY;
            if (capture != null && !capture.done) {
                // A different session still owns the mic. Return a terminal result to the new caller.
                rejected = id;
                return START_NOT_STICKY;
            }
            rejected = denied = null;
            try {
                NativeMicrophone next = new NativeMicrophone(this, id);
                next.start(getApplicationContext());
                replace(next);
            } catch (RuntimeException failure) {
                rejected = id;
                stopSelf(startId);
            }
        }
        return START_NOT_STICKY;
    }

    @Override public void onDestroy() {
        synchronized (RecordingService.class) {
            if (foreground && capture != null) capture.stop();
            foreground = false;
            // Keep the stopped spool available until the page confirms its durable save.
        }
        super.onDestroy();
    }

    static void updateNotification(Service service, int id, boolean paused, int elapsed, String waiting) {
        try {
            service.getSystemService(NotificationManager.class).notify(id, notification(service, paused, elapsed, waiting));
        } catch (RuntimeException ignored) {
            // Notification permissions can change independently of an active recording.
        }
    }

    static Notification notification(Service service, boolean paused, int elapsed, String waiting) {
        NotificationManager manager = service.getSystemService(NotificationManager.class);
        NotificationChannel previous = manager.getNotificationChannel("recording");
        String channelId = previous != null && previous.getImportance() == NotificationManager.IMPORTANCE_NONE
            ? previous.getId() : CHANNEL;
        NotificationChannel channel = new NotificationChannel(channelId, "录音状态", NotificationManager.IMPORTANCE_DEFAULT);
        channel.setSound(null, null);
        channel.setShowBadge(false);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(channel);
        Intent open = new Intent(service, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent launch = PendingIntent.getActivity(service, 0, open,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder notification = new Notification.Builder(service, channelId)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle(waiting != null ? "聆记自动记录待命" : paused ? "聆记录音已暂停" : "聆记正在录音")
            .setContentText(waiting != null ? waiting : paused ? android.text.format.DateUtils.formatElapsedTime(elapsed) : "点此返回录音")
            .setContentIntent(launch)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(waiting == null && !paused)
            .setWhen(System.currentTimeMillis() - 1000L * elapsed)
            .setUsesChronometer(waiting == null && !paused);
        if (Build.VERSION.SDK_INT >= 31) {
            notification.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return notification.build();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
