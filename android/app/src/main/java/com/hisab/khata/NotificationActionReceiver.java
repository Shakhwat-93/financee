package com.hisab.khata;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import androidx.core.app.NotificationManagerCompat;

public class NotificationActionReceiver extends BroadcastReceiver {

    public static final String ACTION_DISMISS_TX = "com.hisab.khata.ACTION_DISMISS_TX";
    public static final String EXTRA_EVENT_ID = "event_id";
    public static final String EXTRA_NOTIF_ID = "notif_id";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        if (ACTION_DISMISS_TX.equals(intent.getAction())) {
            String eventId = intent.getStringExtra(EXTRA_EVENT_ID);
            int notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1);
            if (notifId > 0) {
                try {
                    NotificationManagerCompat.from(context).cancel(notifId);
                } catch (Exception ignored) {
                }
            }
            if (eventId != null && !eventId.isEmpty()) {
                PaymentNotificationListener.removeFromQueue(context, eventId);
            }
        }
    }
}
