package com.rookiehouse.lingji.preview;

import android.app.Notification;
import android.os.Build;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

public final class MeetingCallListener extends NotificationListenerService {
    private static final Set<String> APPS = new HashSet<>(Arrays.asList(
        "com.ss.android.lark", "com.larksuite.suite", "com.microsoft.teams", "us.zoom.videomeetings", "com.tencent.wemeet.app"
    ));
    private static final Set<String> calls = ConcurrentHashMap.newKeySet();
    private static volatile boolean watching;
    // Never reuse a binding, even if Android reconnects the same service
    // object between two 250 ms polls of the recorder.
    private static volatile Object binding;
    private static MeetingCallListener listener;

    static void watch(boolean enabled) {
        watching = enabled;
        binding = null;
        calls.clear();
        if (enabled && listener != null) listener.refresh();
    }

    static Object binding() { return binding; }
    static boolean connected() { return binding != null; }
    static boolean connected(Object expected) { return expected != null && binding == expected; }
    static boolean inMeeting() { return !calls.isEmpty(); }

    static boolean accessGranted(android.content.Context context) {
        try {
            return context.getSystemService(android.app.NotificationManager.class)
                .isNotificationListenerAccessGranted(new android.content.ComponentName(context, MeetingCallListener.class));
        } catch (RuntimeException failure) { return false; }
    }

    static void reconnect(android.content.Context context) {
        if (connected() || !accessGranted(context)) return;
        try { requestRebind(new android.content.ComponentName(context, MeetingCallListener.class)); }
        catch (RuntimeException ignored) { /* Only onListenerConnected can confirm the binding. */ }
    }

    @Override public void onListenerConnected() {
        listener = this;
        binding = null;
        if (watching) refresh();
    }

    private void refresh() {
        binding = null;
        calls.clear();
        if (!accessGranted(this)) return;
        StatusBarNotification[] active;
        try { active = getActiveNotifications(); }
        catch (RuntimeException unavailable) { return; }
        publishSnapshot(active);
    }

    void publishSnapshot(StatusBarNotification[] active) {
        if (listener != this || !watching) return;
        binding = null;
        calls.clear();
        if (active == null) return;
        for (StatusBarNotification notification : active) onNotificationPosted(notification);
        binding = new Object();
    }

    private void disconnected() {
        if (listener != this) return;
        binding = null;
        listener = null;
        calls.clear();
    }

    @Override public void onListenerDisconnected() { disconnected(); }

    @Override public void onDestroy() {
        disconnected();
        super.onDestroy();
    }

    @Override public void onNotificationPosted(StatusBarNotification entry) {
        if (listener != this || !watching || entry == null || entry.getKey() == null || !APPS.contains(entry.getPackageName())) return;
        Notification notification = entry.getNotification();
        if (notification == null) { calls.remove(entry.getKey()); return; }
        int type = Build.VERSION.SDK_INT >= 34 && notification.extras != null
            ? notification.extras.getInt(Notification.EXTRA_CALL_TYPE) : 0;
        if (entry.isOngoing() && Notification.CATEGORY_CALL.equals(notification.category)
                && (type == 0 || type == Notification.CallStyle.CALL_TYPE_ONGOING)) calls.add(entry.getKey());
        else calls.remove(entry.getKey());
    }

    @Override public void onNotificationRemoved(StatusBarNotification entry) { if (listener == this && watching && entry != null && entry.getKey() != null) calls.remove(entry.getKey()); }
}
