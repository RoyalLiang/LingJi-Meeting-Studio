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
    private static volatile NativeMicrophone capture;
    private static volatile String rejected;

    static String attach(android.content.Context context, String id) {
        if (capture == null || !capture.id.equals(id) && capture.done) {
            NativeMicrophone saved = new NativeMicrophone(context, id);
            String result = saved.restore();
            if (!saved.done) return result;
            capture = saved;
        }
        return capture.id.equals(id) ? capture.status() : "error";
    }

    static void release(String id) {
        if (capture != null && capture.id.equals(id) && capture.release()) capture = null;
    }

    static String read(String id, long offset) {
        NativeMicrophone active = capture;
        return active != null && active.id.equals(id) ? active.read(offset) : id.equals(rejected) ? "permission" : "starting";
    }

    static String status(String id) {
        NativeMicrophone active = capture;
        return active != null && active.id.equals(id) ? active.status() : "status:starting";
    }

    static void finish(String id) {
        if (capture != null && capture.id.equals(id)) capture.stop();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        boolean paused = intent != null && intent.getBooleanExtra("paused", false);
        int elapsed = intent == null ? 0 : intent.getIntExtra("elapsed", 0);
        String id = intent == null ? null : intent.getStringExtra("capture");
        Notification notice = notification(this, paused, elapsed, null);
        try {
            if (Build.VERSION.SDK_INT >= 30) startForeground(1, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            else startForeground(1, notice);
        } catch (IllegalStateException | SecurityException failure) {
            rejected = id;
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        rejected = null;
        if (capture != null && !capture.done) capture.paused = paused;
        if (id != null && (capture == null || capture.done && !capture.id.equals(id))) {
            capture = new NativeMicrophone(this, id);
            capture.start(getApplicationContext());
        }
        return START_NOT_STICKY;
    }

    @Override public void onDestroy() {
        if (capture != null) {
            capture.stop();
            // Keep the stopped spool available until the page confirms its durable save.
        }
        super.onDestroy();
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
