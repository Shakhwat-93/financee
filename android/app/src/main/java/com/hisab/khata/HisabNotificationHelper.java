package com.hisab.khata;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import java.text.DecimalFormat;
import org.json.JSONObject;

public class HisabNotificationHelper {

    public static final String CHANNEL_ID = "hisab_tx_alerts";
    private static final String CHANNEL_NAME = "লেনদেন অ্যালার্ট (Transaction Alerts)";
    private static final String CHANNEL_DESC = "bKash, Nagad, Rocket ও ব্যাংক লেনদেনের লাইভ প্রিমিয়াম নোটিফিকেশন";

    public static boolean hasPostPermission(Context ctx) {
        if (ctx == null) return false;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true;
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED;
    }

    public static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || ctx == null) return;
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return;

        NotificationChannel ch = new NotificationChannel(
            CHANNEL_ID,
            CHANNEL_NAME,
            NotificationManager.IMPORTANCE_HIGH
        );
        ch.setDescription(CHANNEL_DESC);
        ch.enableLights(true);
        ch.setLightColor(Color.parseColor("#3DDC84"));
        ch.enableVibration(true);
        ch.setVibrationPattern(new long[]{0, 110, 70, 140});
        ch.setShowBadge(true);
        nm.createNotificationChannel(ch);
    }

    private static String formatAmount(double amount) {
        DecimalFormat df = (amount == Math.floor(amount))
            ? new DecimalFormat("#,##0")
            : new DecimalFormat("#,##0.00");
        return df.format(amount);
    }

    public static void showTransactionAlert(Context ctx, JSONObject parsed) {
        if (ctx == null || parsed == null) return;
        SharedPreferences prefs = ctx.getSharedPreferences(PaymentNotificationListener.PREFS_NAME, Context.MODE_PRIVATE);
        if (!prefs.getBoolean(PaymentNotificationListener.KEY_SHOW_NOTIF, true)) return;
        if (!hasPostPermission(ctx)) return;

        ensureChannel(ctx);

        String eventId = parsed.optString("id", "ac_" + System.currentTimeMillis());
        boolean isIncome = !"expense".equals(parsed.optString("type", "income"));
        double amount = parsed.optDouble("amount", 0);
        String source = parsed.optString("source", "Auto-Catch");
        String actionLabel = parsed.optString("actionLabel", isIncome ? "Cash In" : "Cash Out");
        String rawText = parsed.optString("rawText", "");
        boolean autoPost = prefs.getBoolean(PaymentNotificationListener.KEY_AUTO_POST, true);

        String sign = isIncome ? "+" : "−";
        String amtStr = sign + "৳" + formatAmount(amount);
        String title = (isIncome ? "⚡ ক্যাশ ইন · " : "⚡ ক্যাশ আউট · ") + amtStr + " (" + source + ")";
        String shortBody = actionLabel + " · " + (autoPost ? "হিসাব খাতায় অটো-সেভ হয়েছে ✓" : "হিসাব খাতায় রিভিউয়ের জন্য তৈরি");
        String bigBody = shortBody + (rawText.isEmpty() ? "" : ("\n" + rawText));

        int notifId = (int) (Math.abs(eventId.hashCode()) % 100000) + 2000;
        int accentColor = Color.parseColor(isIncome ? "#18A957" : "#FF6B4A");

        // Open app intent
        Intent openIntent = new Intent(ctx, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(
            ctx,
            notifId,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        // Dismiss / Ignore action intent
        Intent dismissIntent = new Intent(ctx, NotificationActionReceiver.class);
        dismissIntent.setAction(NotificationActionReceiver.ACTION_DISMISS_TX);
        dismissIntent.putExtra(NotificationActionReceiver.EXTRA_EVENT_ID, eventId);
        dismissIntent.putExtra(NotificationActionReceiver.EXTRA_NOTIF_ID, notifId);
        PendingIntent dismissPi = PendingIntent.getBroadcast(
            ctx,
            notifId + 1,
            dismissIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Bitmap largeIcon = null;
        try {
            largeIcon = BitmapFactory.decodeResource(ctx.getResources(), R.mipmap.ic_launcher);
        } catch (Exception ignored) {
        }

        NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setColor(accentColor)
            .setColorized(true)
            .setSubText("হিসাব খাতা · Auto-Catch")
            .setContentTitle(title)
            .setContentText(shortBody)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(bigBody))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setDefaults(NotificationCompat.DEFAULT_SOUND | NotificationCompat.DEFAULT_VIBRATE)
            .setAutoCancel(true)
            .setContentIntent(openPi)
            .addAction(0, "খাতা খুলুন", openPi)
            .addAction(0, "বাদ দিন", dismissPi);

        if (largeIcon != null) {
            builder.setLargeIcon(largeIcon);
        }

        try {
            NotificationManagerCompat.from(ctx).notify(notifId, builder.build());
        } catch (SecurityException ignored) {
        }
    }
}
