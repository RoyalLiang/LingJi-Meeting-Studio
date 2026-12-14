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
    private static volatile NativeMicrophone capture;
    private static volatile String rejected, denied;
    private boolean foreground;
    private NativeMicrophone owned;
    private String session;
    private static String authorized, requestedId;
    private static boolean started, attached;

    // The bridge commands remain compatible. A page must own the start or
    // explicitly reattach to the same recording to control this service.
    static synchronized String reserve(String id) {
        if (authorized != null || releasing || capture != null && !capture.done) return null;
        requestedId = id;
        started = false;
        attached = true;
        return authorized = java.util.UUID.randomUUID().toString();
    }

    static synchronized String sessionFor(String id) {
        return id != null && id.equals(requestedId) ? authorized : null;
    }

    static synchronized String reattach(String id) {
        String ticket = sessionFor(id);
        if (ticket != null) attached = true;
        return ticket;
    }

    static synchronized boolean owns(String ticket) {
        return ticket != null && ticket.equals(authorized);
    }

    static synchronized boolean revoke(String ticket, boolean pendingOnly) {
        if (!owns(ticket) || pendingOnly && started) return false;
        authorized = requestedId = null;
        return true;
    }

    static synchronized boolean detach(String ticket) {
        if (!owns(ticket)) return false;
        attached = false;
        // An active microphone can outlive its page. A queued start or
        // already sealed file must not strand a foreground service.
        return !started || requestedId == null || capture == null || capture.ending || capture.done;
    }

    private static boolean releasing;

    static NativeMicrophone.MeetingWriter openMeeting(NativeMicrophone next) throws java.io.IOException {
        NativeMicrophone previous;
        synchronized (RecordingService.class) {
            if (authorized != null || releasing || capture != null && !capture.done) throw new java.io.IOException("Recording busy");
            previous = capture;
            capture = next; // Reserve the slot before any file publication.
        }
        NativeMicrophone.MeetingWriter writer;
        try {
            writer = next.new MeetingWriter();
        } catch (java.io.IOException | RuntimeException failure) {
            synchronized (RecordingService.class) { if (capture == next) capture = previous; }
            throw failure;
        }
        if (previous != null) previous.retire();
        return writer;
    }

    static boolean releaseMeeting(android.content.Context context, String owner, String id, long bytes) {
        return release(context, owner, id, bytes);
    }

    static boolean releaseManual(android.content.Context context, String id, long bytes) {
        return release(context, null, id, bytes);
    }

    private static boolean release(android.content.Context context, String owner, String id, long bytes) {
        NativeMicrophone target;
        synchronized (RecordingService.class) {
            if (releasing) return false;
            target = capture;
            if (target == null || !target.id.equals(id) || !java.util.Objects.equals(target.owner, owner)) {
                target = null;
            } else {
                if (!target.done) return false;
                releasing = true;
            }
        }
        if (target == null) {
            // Lost receipt. A failed stat must not be confused with absence.
            if (context == null) return false;
            java.io.File path = owner == null ? NativeMicrophone.manualFile(context, id) : NativeMicrophone.meetingFile(context, owner, id);
            return java.nio.file.Files.notExists(path.toPath());
        }
        boolean removed = false;
        try {
            removed = context == null ? target.release()
                : owner == null ? target.releaseManual(bytes) : target.releaseMeeting(bytes);
            return removed;
        } finally {
            synchronized (RecordingService.class) {
                if (removed && capture == target) capture = null;
                releasing = false;
            }
        }
    }

    static String attach(android.content.Context context, String id) {
        return attach(context, id, null);
    }

    static String attach(android.content.Context context, String id, String owner) {
        NativeMicrophone previous;
        synchronized (RecordingService.class) {
            if (releasing) return "error";
            if (!started && owner == null && sessionFor(id) != null) return "status:starting";
            previous = capture;
            if (previous != null && (previous.id.equals(id) || !previous.done)) {
                return previous.id.equals(id) && java.util.Objects.equals(previous.owner, owner) ? previous.status() : "error";
            }
        }
        // Keystore IPC and file validation must not hold the membership lock.
        NativeMicrophone saved = new NativeMicrophone(context, id, owner);
        String result = saved.restore();
        if (!saved.done) return result;
        synchronized (RecordingService.class) {
            if (releasing || capture != previous) return "error";
            capture = saved;
        }
        if (previous != null) previous.retire();
        return saved.status();
    }

    static synchronized boolean finishingMeeting() {
        return capture != null && capture.owner != null && !capture.done && capture.ending;
    }

    static void release(String id) {
        release(null, null, id, 0);
    }

    static String read(String id, long offset) {
        return read(id, offset, null);
    }

    static String read(String id, long offset, String owner) {
        return read(id, offset, owner, false);
    }

    static String read(String id, long offset, String owner, boolean batch) {
        NativeMicrophone active;
        synchronized (RecordingService.class) {
            active = capture;
            if (active == null || !active.id.equals(id)) {
                return id.equals(denied) ? "permission" : id.equals(rejected) ? "error" : "starting";
            }
        }
        if (!java.util.Objects.equals(active.owner, owner)) return "error";
        return active.read(offset, batch);
    }

    static String status(String id) { return status(id, null); }

    static String status(String id, String owner) {
        NativeMicrophone active = capture;
        if (active != null && active.id.equals(id) && java.util.Objects.equals(active.owner, owner)) return active.status();
        return id.equals(denied) ? "permission" : id.equals(rejected) ? "error" : "status:starting";
    }

    static void finish(String id) { finish(id, null); }

    static void finish(String id, String owner) {
        NativeMicrophone active = capture;
        if (active != null && active.id.equals(id) && java.util.Objects.equals(active.owner, owner)) active.stop();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String ticket = intent == null ? null : intent.getStringExtra("recordingSession");
        if (!owns(ticket)) {
            if (!foreground) stopSelf(startId);
            return START_NOT_STICKY;
        }
        if (intent.getBooleanExtra("endManual", false)) {
            if (ticket.equals(session) && owned != null) {
                owned.stop();
                // A live WebView still needs foreground time to drain and
                // confirm the save. A detached one can recover from disk.
                if (!attached) {
                    revoke(ticket, false);
                    stopSelf(startId);
                }
            }
            return START_NOT_STICKY;
        }
        if (intent != null && intent.hasExtra("paused")) {
            boolean paused = intent.getBooleanExtra("paused", false);
            if (!foreground) {
                stopSelf(startId);
                return START_NOT_STICKY;
            }
            if (!ticket.equals(session)) return START_NOT_STICKY;
            NativeMicrophone current = owned;
            if (current != null && current.owner == null && !current.done) current.pause(paused);
            updateNotification(this, 1, paused, intent.getIntExtra("elapsed", 0), null);
            return START_NOT_STICKY;
        }
        String id = intent.getStringExtra("capture");
        synchronized (RecordingService.class) {
            if (started || !java.util.Objects.equals(requestedId, id)) return START_NOT_STICKY;
            started = true;
            session = ticket;
        }
        if (!foreground) {
            try {
                Notification notice = notification(this, false, 0, null);
                if (Build.VERSION.SDK_INT >= 30) startForeground(1, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
                else startForeground(1, notice);
                foreground = true;
            } catch (RuntimeException failure) {
                denied = id;
                revoke(ticket, false);
                stopSelf(startId);
                return START_NOT_STICKY;
            }
        }
        if (id == null) return START_NOT_STICKY;
        NativeMicrophone next;
        try { next = new NativeMicrophone(this, id); }
        catch (RuntimeException failure) {
            rejected = id;
            revoke(ticket, false);
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        NativeMicrophone previous;
        synchronized (RecordingService.class) {
            if (releasing || capture != null && (capture.id.equals(id) || !capture.done)) {
                // A different session still owns the mic. Return a terminal result to the new caller.
                rejected = id;
                revoke(ticket, false);
                stopSelf(startId);
                return START_NOT_STICKY;
            }
            rejected = denied = null;
            previous = capture;
            capture = owned = next;
        }
        try {
            next.start(getApplicationContext());
            if (previous != null) previous.retire();
        } catch (RuntimeException failure) {
            synchronized (RecordingService.class) { if (capture == next) capture = previous; }
            rejected = id;
            revoke(ticket, false);
            stopSelf(startId);
        }
        return START_NOT_STICKY;
    }

    @Override public void onDestroy() {
        synchronized (RecordingService.class) {
            revoke(session, false);
            if (foreground && owned != null && capture == owned) owned.stop();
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
        Intent stop = null;
        if (service instanceof MeetingCaptureService) stop = ((MeetingCaptureService) service).stopIntent();
        else if (service instanceof RecordingService) {
            String ticket = ((RecordingService) service).session;
            if (owns(ticket) && requestedId != null) stop = new Intent(service, RecordingService.class)
                .setAction("com.rookiehouse.lingji.STOP_MANUAL." + ticket)
                .putExtra("recordingSession", ticket).putExtra("endManual", true);
        }
        if (stop != null) notification.addAction(new Notification.Action.Builder(
                android.graphics.drawable.Icon.createWithResource(service, android.R.drawable.ic_media_pause),
                "结束录音", PendingIntent.getService(service, 2, stop, PendingIntent.FLAG_IMMUTABLE)).build());
        if (Build.VERSION.SDK_INT >= 31) {
            notification.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return notification.build();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
