package com.vibesquad.desktop

// Non-exported BroadcastReceiver for notification action buttons (Approve / Not now / Reply RemoteInput).
// Declared android:exported="false" in AndroidManifest.xml by server/build-android.mjs.
//
// Security notes (BUILD_CONTRACT.md, NATIVE_PUSH_PLAN_V2.md §2):
// - L-b: the nonce lock is taken only on POST /__vibesquad/push/act. Approve requires unlock at PendingIntent level
//   (setAuthenticationRequired(true)) AND checks KeyguardManager.isKeyguardLocked here as defense-in-depth so a declined
//   or bypassed unlock never sends a POST and leaves the server nonce live.
// - All requests go over VsTrust.openPinnedConnection (pinned CA + WebView vs_device cookie, WebView-init checked).
// - Never logs tokens, nonces, cookies, or reply text.

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.RemoteInput
import org.json.JSONObject

class VsActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        val wireAction = when (action) {
            VsPush.ACTION_APPROVE -> "approve"
            VsPush.ACTION_NOT_NOW -> "not_now"
            VsPush.ACTION_REPLY -> "reply"
            else -> return
        }

        val cardId = intent.getStringExtra(VsPush.EXTRA_CARD_ID)?.trim().orEmpty()
        val nonce = intent.getStringExtra(VsPush.EXTRA_NONCE)?.trim().orEmpty()
        val revision = intent.getIntExtra(VsPush.EXTRA_REVISION, -1)
        val notifId = intent.getIntExtra(VsPush.EXTRA_NOTIF_ID, -1)
        val title = intent.getStringExtra(VsPush.EXTRA_TITLE)?.trim().orEmpty().ifEmpty { "VibeSquad · Needs you" }
        val authority = intent.getStringExtra(VsPush.EXTRA_HOST)?.let { VsTrust.key(it) }
        if (cardId.isEmpty() || nonce.isEmpty() || revision < 0 || notifId <= 0) return

        val app = context.applicationContext
        // L2: POST strictly to the host encoded in the action intent, never activeHost.
        if (authority == null) {
            VsPush.showStatusNotification(app, notifId, cardId, title, "Open phone to retry")
            return
        }

        // L-b defense-in-depth: never POST an Approve while the device is locked (leaves server nonce live).
        if (wireAction == "approve") {
            val km = app.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            if (km?.isKeyguardLocked == true) {
                VsPush.showStatusNotification(app, notifId, cardId, title, "Unlock phone to approve")
                return
            }
        }

        val replyText = if (wireAction == "reply") {
            RemoteInput.getResultsFromIntent(intent)?.getCharSequence(VsPush.KEY_REPLY_TEXT)?.toString()?.trim().orEmpty()
        } else {
            ""
        }
        if (wireAction == "reply" && replyText.isEmpty()) {
            VsPush.showStatusNotification(app, notifId, cardId, title, "Open phone to retry")
            return
        }

        val pending = goAsync()
        Thread {
            try {
                val payload = JSONObject().apply {
                    put("cardId", cardId)
                    put("revision", revision)
                    put("nonce", nonce)
                    put("action", wireAction)
                    if (wireAction == "reply") put("text", replyText)
                }.toString().toByteArray(Charsets.UTF_8)

                val conn = VsTrust.openPinnedConnection(app, authority, VsPush.ACT_PATH, "POST")
                val code: Int
                try {
                    conn.doOutput = true
                    conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    conn.setFixedLengthStreamingMode(payload.size)
                    conn.outputStream.use { it.write(payload) }
                    code = conn.responseCode
                } finally {
                    conn.disconnect()
                }

                when (code) {
                    200, 409 -> {
                        // 200 answered, 409 stale/already answered/expired: clear notification on phone and watch.
                        VsPush.cancelNotification(app, notifId)
                    }
                    403 -> {
                        VsPush.showStatusNotification(app, notifId, cardId, title, "Protected — Open phone to handle")
                    }
                    else -> {
                        VsPush.showStatusNotification(app, notifId, cardId, title, "Open phone to retry")
                    }
                }
            } catch (_: Exception) {
                VsPush.showStatusNotification(app, notifId, cardId, title, "Open phone to retry")
            } finally {
                pending.finish()
            }
        }.start()
    }
}
