package com.vibesquad.desktop

// Native Android push + Wear OS bridging (unit-and-native-push U3).
// Copied into the generated Android project by server/build-android.mjs alongside VsTrust.kt.
//
// Security model (NATIVE_PUSH_PLAN_V2.md §1, §2; BUILD_CONTRACT.md):
// - Off by default: registers with UnifiedPush ONLY when GET /__vibesquad/push/native/config returns {enabled: true, ntfyBase}.
// - Addendum A: UnifiedPush provides the endpoint via NEW_ENDPOINT; we POST {endpoint} to /__vibesquad/push/native/endpoint
//   over VsTrust.openPinnedConnection (and on each successful config sync if stored), and DELETE it on UNREGISTERED / forget.
// - Content-free ping only: ntfy/UnifiedPush payload must be strictly {"v":1,"type":"ping"} (int 1, string "ping", no other keys).
// - Fetches cards over VsTrust.openPinnedConnection (pinned CA + WebView vs_device cookie, WebView-init checked) with X-VS-Push: 1.
// - Protected cards (allowQuickApprove == false && allowReply == false) render Open only.
// - setAuthenticationRequired(true) on Approve ONLY (L-b: POST happens only after unlock succeeds; nonce stays live on cancel).
// - FLAG_IMMUTABLE for Approve/Not now/Open; FLAG_MUTABLE for Reply RemoteInput with explicit component and exported=false receiver.
// - Action intents carry the originating host (L2) so VsActionReceiver never posts to a different activeHost.
// - VISIBILITY_PRIVATE + public version "VibeSquad · Needs you".
// - Never calls setLocalOnly(true), never uses BridgingConfig or WearableExtender.setBridgeTag (normal Wear OS bridging, no watch app).
// - Never logs tokens, topics, endpoints, nonces, or cookies.

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.URL
import java.security.MessageDigest
import java.security.SecureRandom

data class PendingCard(
    val cardId: String,
    val revision: Int,
    val nonce: String,
    val kind: String,
    val title: String,
    val body: String,
    val allowQuickApprove: Boolean,
    val allowReply: Boolean,
)

object VsPush {
    private const val PREFS = "vs_push"
    private const val PREF_ENABLED = "enabled"
    private const val PREF_HOST = "host"
    private const val PREF_UP_TOKEN = "up_token"
    private const val PREF_DISTRIBUTOR = "up_distributor"
    private const val PREF_ENDPOINT = "up_endpoint"
    private const val PREF_NTFY_BASE = "ntfy_base"

    const val CHANNEL_ID = "vs_needs_you"
    private const val CHANNEL_NAME = "Needs you"
    private const val OFFLINE_NOTIF_ID = 0x56530001
    private const val MAX_RESPONSE_BYTES = 64 * 1024
    private const val MAX_ENDPOINT_LEN = 256
    private val UP_TOPIC_SEGMENT_REGEX = Regex("^/up[A-Za-z0-9_-]{1,126}$")
    private val DISALLOWED_ENDPOINT_CHARS_REGEX = Regex("[\\s\\u0000-\\u001f\\u007f\\\\#%]")
    private val AUTHORITY_USERINFO_REGEX = Regex("^https://[^/]*@", RegexOption.IGNORE_CASE)
    private val STRICT_PING_REGEX = Regex("""^\{\s*(?:"v"\s*:\s*1\s*,\s*"type"\s*:\s*"ping"|"type"\s*:\s*"ping"\s*,\s*"v"\s*:\s*1)\s*\}$""")

    // UnifiedPush connector & distributor intent actions (zero-dependency pure Intent protocol).
    const val UP_ACTION_REGISTER = "org.unifiedpush.android.distributor.REGISTER"
    const val UP_ACTION_UNREGISTER = "org.unifiedpush.android.distributor.UNREGISTER"
    const val UP_EVENT_MESSAGE = "org.unifiedpush.android.connector.MESSAGE"
    const val UP_EVENT_NEW_ENDPOINT = "org.unifiedpush.android.connector.NEW_ENDPOINT"
    const val UP_EVENT_REGISTRATION_FAILED = "org.unifiedpush.android.connector.REGISTRATION_FAILED"
    const val UP_EVENT_UNREGISTERED = "org.unifiedpush.android.connector.UNREGISTERED"
    const val UP_EVENT_TEMP_UNAVAILABLE = "org.unifiedpush.android.connector.TEMP_UNAVAILABLE"
    private const val NTFY_PACKAGE = "io.heckel.ntfy"

    // Local notification action intents (explicit component -> non-exported VsActionReceiver).
    const val ACTION_APPROVE = "com.vibesquad.desktop.PUSH_APPROVE"
    const val ACTION_NOT_NOW = "com.vibesquad.desktop.PUSH_NOT_NOW"
    const val ACTION_REPLY = "com.vibesquad.desktop.PUSH_REPLY"
    const val KEY_REPLY_TEXT = "vs_reply_text"

    const val EXTRA_CARD_ID = "cardId"
    const val EXTRA_REVISION = "revision"
    const val EXTRA_NONCE = "nonce"
    const val EXTRA_NOTIF_ID = "notifId"
    const val EXTRA_TITLE = "title"
    const val EXTRA_HOST = "host"

    private const val CONFIG_PATH = "/__vibesquad/push/native/config"
    const val ENDPOINT_PATH = "/__vibesquad/push/native/endpoint"
    private const val PENDING_PATH = "/__vibesquad/push/pending"
    const val ACT_PATH = "/__vibesquad/push/act"
    const val PUSH_HEADER_NAME = "X-VS-Push"
    const val PUSH_HEADER_VALUE = "1"

    private fun prefs(c: Context) = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun isEnabled(c: Context): Boolean = prefs(c).getBoolean(PREF_ENABLED, false)

    fun storedToken(c: Context): String? = prefs(c).getString(PREF_UP_TOKEN, null)?.takeIf { it.isNotBlank() }

    private fun newToken(): String {
        val bytes = ByteArray(16)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    /**
     * Strict content-free ping check: accepts ONLY {"v":1,"type":"ping"} (int 1, string "ping", no other keys).
     * Per BUILD_CONTRACT.md, STRICT_PING_REGEX runs before org.json.JSONObject because Android's org.json silently
     * overwrites duplicate keys (e.g. {"v":1,"type":"secret","type":"ping"}) and stops at the first '}' on trailing
     * tokens (e.g. {"v":1,"type":"ping"}{"x":"secret"}).
     */
    fun parsePing(raw: String): Boolean {
        return try {
            val trimmed = raw.trim()
            if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false
            if (!STRICT_PING_REGEX.matches(trimmed)) return false
            val obj = JSONObject(trimmed)
            val v = obj.opt("v")
            val type = obj.opt("type")
            obj.length() == 2 &&
                (v is Int && v == 1) &&
                (type is String && type == "ping")
        } catch (_: Exception) {
            false
        }
    }

    /** Parses the authenticated GET /__vibesquad/push/pending response. */
    fun parsePendingItems(raw: String): List<PendingCard> {
        val obj = JSONObject(raw)
        val arr = obj.optJSONArray("items") ?: return emptyList()
        val out = ArrayList<PendingCard>(arr.length())
        for (i in 0 until arr.length()) {
            val it = arr.optJSONObject(i) ?: continue
            val cardId = it.optString("cardId", "").trim()
            val nonce = it.optString("nonce", "").trim()
            val revision = it.optInt("revision", -1)
            if (cardId.isEmpty() || nonce.isEmpty() || revision < 0) continue
            val kind = it.optString("kind", "").trim()
            val title = it.optString("title", "").trim().ifEmpty { "VibeSquad · Needs you" }
            val body = it.optString("body", "").trim().ifEmpty { "Open to view" }
            val allowQuickApprove = it.optBoolean("allowQuickApprove", false)
            val allowReply = it.optBoolean("allowReply", false)
            out.add(PendingCard(cardId, revision, nonce, kind, title, body, allowQuickApprove, allowReply))
        }
        return out
    }

    private fun isPrintableAscii(raw: String): Boolean =
        raw.isNotEmpty() && raw.all { it.code in 0x21..0x7e }

    private fun parseHttpsOrigin(raw: String): String? {
        // Refuse any non-ASCII / whitespace / control char before URL parsing (IDNA2003 vs UTS46 mismatch).
        if (!isPrintableAscii(raw)) return null
        return try {
            val u = URL(raw)
            if (u.protocol != "https" || u.host.isNullOrBlank()) return null
            if (!u.userInfo.isNullOrEmpty() || u.query != null || u.ref != null) return null
            val port = if (u.port == -1 || u.port == 443) 443 else u.port
            "https://${u.host.lowercase()}:$port"
        } catch (_: Exception) {
            null
        }
    }

    private fun isValidNtfyBase(raw: String): Boolean = parseHttpsOrigin(raw) != null

    /**
     * Addendum B defense-in-depth: https:, printable ASCII only (refused before URL parsing), ASCII host matching
     * configured ntfyBase origin, single `up*` topic segment (^/up[A-Za-z0-9_-]{1,126}$), no query or exact query
     * `up=1`, no userinfo/fragment/percent-encoding/whitespace/control chars/backslash, raw string strictly equals
     * canonical form (incl. `?up=1`), length cap.
     */
    internal fun isValidEndpoint(raw: String, ntfyBase: String?): Boolean {
        if (raw.isEmpty() || raw.length > MAX_ENDPOINT_LEN) return false
        if (!isPrintableAscii(raw)) return false
        if (DISALLOWED_ENDPOINT_CHARS_REGEX.containsMatchIn(raw)) return false
        if (AUTHORITY_USERINFO_REGEX.containsMatchIn(raw)) return false
        val expectedOrigin = ntfyBase?.let { parseHttpsOrigin(it) } ?: return false
        val u = try {
            URL(raw)
        } catch (_: Exception) {
            return false
        }
        if (u.protocol != "https" || u.host.isNullOrBlank()) return false
        if (!isPrintableAscii(u.host)) return false
        if (!u.userInfo.isNullOrEmpty() || u.ref != null) return false
        val query = u.query
        if (query != null && query != "up=1") return false
        val port = if (u.port == -1 || u.port == 443) 443 else u.port
        val hostLower = u.host.lowercase()
        val endpointOrigin = "https://$hostLower:$port"
        if (endpointOrigin != expectedOrigin) return false
        val path = u.path
        if (!UP_TOPIC_SEGMENT_REGEX.matches(path)) return false
        val canonicalOrigin = if (port == 443) "https://$hostLower" else "https://$hostLower:$port"
        val search = if (query == "up=1") "?up=1" else ""
        val canonical = "$canonicalOrigin$path$search"
        return raw == canonical && canonical.length <= MAX_ENDPOINT_LEN
    }

    private fun postEndpoint(app: Context, host: String, endpoint: String): Int {
        val payload = JSONObject().put("endpoint", endpoint).toString().toByteArray(Charsets.UTF_8)
        val conn = VsTrust.openPinnedConnection(app, host, ENDPOINT_PATH, "POST")
        return try {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            conn.setFixedLengthStreamingMode(payload.size)
            conn.outputStream.use { it.write(payload) }
            conn.responseCode
        } finally {
            conn.disconnect()
        }
    }

    private fun deleteEndpoint(app: Context, host: String, connectTimeoutMs: Int = 2500, readTimeoutMs: Int = 2500) {
        try {
            val conn = VsTrust.openPinnedConnection(
                app,
                host,
                ENDPOINT_PATH,
                "DELETE",
                connectTimeoutMs = connectTimeoutMs,
                readTimeoutMs = readTimeoutMs,
            )
            try {
                conn.responseCode
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            // Best-effort clear; never throw or log endpoints.
        }
    }

    internal fun readBounded(stream: java.io.InputStream, maxBytes: Int = MAX_RESPONSE_BYTES): String {
        val buf = ByteArrayOutputStream()
        val chunk = ByteArray(4096)
        stream.use { ins ->
            while (true) {
                val n = ins.read(chunk)
                if (n < 0) break
                if (buf.size() + n > maxBytes) throw IllegalStateException("response too large")
                buf.write(chunk, 0, n)
            }
        }
        return buf.toString(Charsets.UTF_8.name())
    }

    // ---- UnifiedPush registration (gated on GET /__vibesquad/push/native/config enabled == true) ----

    private fun pickDistributor(c: Context): String? {
        val intent = Intent(UP_ACTION_REGISTER)
        val matches = c.packageManager.queryBroadcastReceivers(intent, 0)
        val packages = matches.mapNotNull { it.activityInfo?.packageName }.distinct()
        if (packages.isEmpty()) return null
        return if (packages.contains(NTFY_PACKAGE)) NTFY_PACKAGE else packages.first()
    }

    private fun sendRegisterBroadcast(c: Context, distributor: String, token: String) {
        val intent = Intent(UP_ACTION_REGISTER).apply {
            setPackage(distributor)
            putExtra("token", token)
            putExtra("application", c.packageName)
            putExtra("messageForDistributor", "VibeSquad")
        }
        c.sendBroadcast(intent)
    }

    private fun sendUnregisterBroadcast(c: Context, distributor: String?, token: String?) {
        if (token.isNullOrBlank() || distributor.isNullOrBlank()) return
        runCatching {
            c.sendBroadcast(Intent(UP_ACTION_UNREGISTER).apply {
                setPackage(distributor)
                putExtra("token", token)
                putExtra("application", c.packageName)
            })
        }
    }

    /**
     * Checks GET /__vibesquad/push/native/config over pinned TLS + vs_device cookie.
     * Registers with UnifiedPush ONLY when the server explicitly responds 200 with {enabled: true, ntfyBase}.
     * Addendum A: when a stored endpoint exists for this host+distributor, re-POSTs it to /__vibesquad/push/native/endpoint.
     * L1: when host or distributor changes, unregisters the old token and DELETEs the endpoint on the old host.
     * L3: unregisters only on 404/403/disabled config; keeps existing registration on transient 5xx/network errors.
     */
    fun syncRegistration(context: Context, authority: String? = null): Boolean {
        val app = context.applicationContext
        val host = (authority?.takeIf { it.isNotBlank() } ?: VsTrust.activeHost(app))?.let { VsTrust.key(it) }
        if (host == null) {
            unregister(app)
            return false
        }
        return try {
            val conn = VsTrust.openPinnedConnection(app, host, CONFIG_PATH, "GET")
            val code: Int
            val body: String
            try {
                code = conn.responseCode
                body = if (code == 200) readBounded(conn.inputStream) else ""
            } finally {
                conn.disconnect()
            }
            if (code == 404 || code == 403) {
                unregister(app, host)
                return false
            }
            if (code != 200 || body.isEmpty()) {
                // L3: keep existing registration on transient 5xx/non-200/empty responses.
                return false
            }
            val cfg = JSONObject(body)
            val enabled = cfg.opt("enabled") == true
            val ntfyBase = cfg.optString("ntfyBase", "").trim()
            if (!enabled || !isValidNtfyBase(ntfyBase)) {
                unregister(app, host)
                return false
            }
            val distributor = pickDistributor(app) ?: run {
                // No UnifiedPush distributor installed yet; keep disabled until present.
                unregister(app, host)
                return false
            }
            val p = prefs(app)
            val prevHost = p.getString(PREF_HOST, null)?.let { VsTrust.key(it) }
            val prevDistributor = p.getString(PREF_DISTRIBUTOR, null)
            val prevToken = storedToken(app)
            val prevHadEndpoint = !p.getString(PREF_ENDPOINT, null).isNullOrBlank()
            val prevWasEnabled = p.getBoolean(PREF_ENABLED, false)
            val sameBinding = prevHost == host && prevDistributor == distributor
            if (!sameBinding && (prevHost != null || prevDistributor != null || prevToken != null)) {
                // L1: unregister old distributor token and DELETE old host's stored endpoint before rebinding.
                sendUnregisterBroadcast(app, prevDistributor, prevToken)
                if (prevHost != null && (prevHadEndpoint || prevWasEnabled)) {
                    deleteEndpoint(app, prevHost)
                }
            }
            val existingEndpoint = if (sameBinding) p.getString(PREF_ENDPOINT, null) else null
            val token = (if (sameBinding) prevToken else null) ?: newToken()

            val editor = p.edit()
                .putBoolean(PREF_ENABLED, true)
                .putString(PREF_HOST, host)
                .putString(PREF_UP_TOKEN, token)
                .putString(PREF_DISTRIBUTOR, distributor)
                .putString(PREF_NTFY_BASE, ntfyBase)
            val validExisting = existingEndpoint?.takeIf { isValidEndpoint(it, ntfyBase) }
            if (validExisting == null) editor.remove(PREF_ENDPOINT)
            editor.apply()

            if (validExisting != null) {
                val postCode = try {
                    postEndpoint(app, host, validExisting)
                } catch (_: Exception) {
                    -1
                }
                if (postCode == 404 || postCode == 403) {
                    unregister(app, host)
                    return false
                }
            }
            sendRegisterBroadcast(app, distributor, token)
            true
        } catch (_: Exception) {
            // L3: keep existing registration untouched on transient network errors; never crash or log secrets.
            false
        }
    }

    /** Stores a validated UnifiedPush endpoint and POSTs {endpoint} to /__vibesquad/push/native/endpoint over pinned TLS. */
    fun handleNewEndpoint(context: Context, rawEndpoint: String) {
        val app = context.applicationContext
        if (!isEnabled(app)) return
        val p = prefs(app)
        val host = p.getString(PREF_HOST, null)?.let { VsTrust.key(it) } ?: VsTrust.activeHost(app) ?: return
        val ntfyBase = p.getString(PREF_NTFY_BASE, null)
        if (!isValidEndpoint(rawEndpoint, ntfyBase)) return
        p.edit().putString(PREF_ENDPOINT, rawEndpoint).apply()
        val code = try {
            postEndpoint(app, host, rawEndpoint)
        } catch (_: Exception) {
            return
        }
        if (code == 404 || code == 403) {
            unregister(app, host)
        }
    }

    fun syncRegistrationAsync(context: Context, authority: String? = null) {
        val app = context.applicationContext
        Thread { syncRegistration(app, authority) }.start()
    }

    /**
     * Clears native push state and notifies the UnifiedPush distributor (if registered).
     * When [deleteRemote] is true (e.g. forget / explicit unregister), sends DELETE /__vibesquad/push/native/endpoint
     * over the pinned connection before returning so callers like VsTrust.forget can drop CA/cookie afterwards.
     */
    fun unregister(context: Context, onlyHost: String? = null, deleteRemote: Boolean = false) {
        val app = context.applicationContext
        val p = prefs(app)
        val savedHost = p.getString(PREF_HOST, null)?.let { VsTrust.key(it) }
        if (onlyHost != null && savedHost != null && VsTrust.key(onlyHost) != savedHost) return
        val targetHost = onlyHost?.let { VsTrust.key(it) } ?: savedHost
        val token = p.getString(PREF_UP_TOKEN, null)
        val distributor = p.getString(PREF_DISTRIBUTOR, null)
        val hadEndpoint = !p.getString(PREF_ENDPOINT, null).isNullOrBlank()
        val wasEnabled = p.getBoolean(PREF_ENABLED, false)
        sendUnregisterBroadcast(app, distributor, token)
        p.edit()
            .putBoolean(PREF_ENABLED, false)
            .remove(PREF_HOST)
            .remove(PREF_UP_TOKEN)
            .remove(PREF_DISTRIBUTOR)
            .remove(PREF_ENDPOINT)
            .remove(PREF_NTFY_BASE)
            .apply()
        if (deleteRemote && targetHost != null && (hadEndpoint || wasEnabled)) {
            deleteEndpoint(app, targetHost)
        }
    }

    /** Handles UnifiedPush UNREGISTERED / REGISTRATION_FAILED: clears local state and DELETEs the remote endpoint. */
    fun handleUnregistered(context: Context) {
        val app = context.applicationContext
        val p = prefs(app)
        val savedHost = p.getString(PREF_HOST, null)?.let { VsTrust.key(it) } ?: VsTrust.activeHost(app)
        val hadState = !p.getString(PREF_ENDPOINT, null).isNullOrBlank() || p.getBoolean(PREF_ENABLED, false)
        markUnregistered(app)
        if (savedHost != null && hadState) {
            deleteEndpoint(app, savedHost)
        }
    }

    internal fun markUnregistered(context: Context) {
        val app = context.applicationContext
        prefs(app).edit()
            .putBoolean(PREF_ENABLED, false)
            .remove(PREF_HOST)
            .remove(PREF_UP_TOKEN)
            .remove(PREF_DISTRIBUTOR)
            .remove(PREF_ENDPOINT)
            .remove(PREF_NTFY_BASE)
            .apply()
    }

    // ---- Fetch pending cards on content-free ping ----

    fun handlePing(context: Context) {
        val app = context.applicationContext
        if (!isEnabled(app)) return
        val authority = prefs(app).getString(PREF_HOST, null)?.let { VsTrust.key(it) } ?: VsTrust.activeHost(app) ?: return
        try {
            val conn = VsTrust.openPinnedConnection(app, authority, PENDING_PATH, "GET")
            conn.setRequestProperty(PUSH_HEADER_NAME, PUSH_HEADER_VALUE)
            val code: Int
            val body: String
            try {
                code = conn.responseCode
                body = if (code == 200) readBounded(conn.inputStream) else ""
            } finally {
                conn.disconnect()
            }
            when (code) {
                200 -> {
                    val items = parsePendingItems(body)
                    for (card in items) showCardNotification(app, card, authority)
                }
                404, 403 -> {
                    // Server turned native push off (NATIVE_PUSH_OFF) or revoked access.
                    unregister(app, authority)
                }
                else -> showOfflineAlert(app)
            }
        } catch (_: Exception) {
            showOfflineAlert(app)
        }
    }

    // ---- Notifications (Wear OS normal bridging; no watch app, no BridgingConfig, never setLocalOnly) ----

    private fun canPostNotifications(context: Context): Boolean =
        Build.VERSION.SDK_INT < 33 ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun smallIconRes(context: Context): Int {
        val appIcon = context.applicationInfo.icon
        return if (appIcon != 0) appIcon else android.R.drawable.ic_dialog_info
    }

    fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        val ch = NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_HIGH).apply {
            description = "VibeSquad alerts waiting for your answer"
            enableVibration(true)
            enableLights(true)
            lockscreenVisibility = Notification.VISIBILITY_PRIVATE
        }
        nm.createNotificationChannel(ch)
    }

    private fun hashInt(input: String): Int {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
        val raw = ((digest[0].toInt() and 0x7F) shl 24) or
            ((digest[1].toInt() and 0xFF) shl 16) or
            ((digest[2].toInt() and 0xFF) shl 8) or
            (digest[3].toInt() and 0xFF)
        return if (raw == 0) 1 else raw
    }

    fun notifIdFor(cardId: String): Int {
        val id = hashInt("notif:$cardId")
        return if (id == OFFLINE_NOTIF_ID) id + 1 else id
    }

    private fun requestCode(action: String, cardId: String, revision: Int): Int =
        hashInt("$action:$cardId:$revision")

    private fun openPendingIntent(context: Context, cardId: String?, notifId: Int): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (!cardId.isNullOrEmpty()) putExtra(EXTRA_CARD_ID, cardId)
        }
        return PendingIntent.getActivity(
            context,
            requestCode("open", cardId ?: "offline", notifId),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun actionIntent(context: Context, action: String, card: PendingCard, notifId: Int, host: String): Intent =
        Intent(action).apply {
            component = ComponentName(context, VsActionReceiver::class.java)
            putExtra(EXTRA_CARD_ID, card.cardId)
            putExtra(EXTRA_REVISION, card.revision)
            putExtra(EXTRA_NONCE, card.nonce)
            putExtra(EXTRA_NOTIF_ID, notifId)
            putExtra(EXTRA_TITLE, card.title)
            putExtra(EXTRA_HOST, host)
        }

    private fun buildPublicNotification(context: Context): Notification =
        NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(smallIconRes(context))
            .setContentTitle("VibeSquad · Needs you")
            .setContentText("Open to view")
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setAutoCancel(true)
            .build()

    fun showCardNotification(context: Context, card: PendingCard, host: String) {
        if (!canPostNotifications(context)) return
        ensureChannel(context)
        val notifId = notifIdFor(card.cardId)
        val openPi = openPendingIntent(context, card.cardId, notifId)

        // L-a: setDismissalId watch mirroring is UNVERIFIED on hardware.
        // Normal Wear OS bridging only: do NOT call setBridgeTag or use BridgingConfig, and NEVER call setLocalOnly(true).
        val wearableExtender = NotificationCompat.WearableExtender()
            .setDismissalId("vs-card:${card.cardId}:${card.revision}")

        val builder = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(smallIconRes(context))
            .setContentTitle(card.title)
            .setContentText(card.body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(card.body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(buildPublicNotification(context))
            .setAutoCancel(true)
            .setContentIntent(openPi)
            .extend(wearableExtender)

        // Render buttons strictly per server policy. Protected cards (allowQuickApprove=false, allowReply=false) get Open only.
        if (card.allowQuickApprove) {
            val approvePi = PendingIntent.getBroadcast(
                context,
                requestCode("approve", card.cardId, card.revision),
                actionIntent(context, ACTION_APPROVE, card, notifId, host),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            // L-b: setAuthenticationRequired(true) on Approve ONLY; Android waits for unlock before firing PendingIntent so nonce stays live on cancel.
            val approveAction = NotificationCompat.Action.Builder(0, "Approve", approvePi)
                .setAuthenticationRequired(true)
                .build()
            builder.addAction(approveAction)
        }

        if (card.allowQuickApprove || card.allowReply) {
            val notNowPi = PendingIntent.getBroadcast(
                context,
                requestCode("not_now", card.cardId, card.revision),
                actionIntent(context, ACTION_NOT_NOW, card, notifId, host),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            builder.addAction(NotificationCompat.Action.Builder(0, "Not now", notNowPi).build())
        }

        if (card.allowReply) {
            val remoteInput = RemoteInput.Builder(KEY_REPLY_TEXT)
                .setLabel("Reply")
                .build()
            // FLAG_MUTABLE is required for RemoteInput; safe because the intent uses an explicit component to non-exported VsActionReceiver.
            val replyPi = PendingIntent.getBroadcast(
                context,
                requestCode("reply", card.cardId, card.revision),
                actionIntent(context, ACTION_REPLY, card, notifId, host),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
            )
            val replyAction = NotificationCompat.Action.Builder(0, "Reply", replyPi)
                .addRemoteInput(remoteInput)
                .build()
            builder.addAction(replyAction)
        }

        builder.addAction(NotificationCompat.Action.Builder(0, "Open", openPi).build())

        try {
            NotificationManagerCompat.from(context).notify(notifId, builder.build())
        } catch (_: SecurityException) {
            // Notification permission revoked between check and notify.
        }
    }

    /** Generic Open-only alert when the PC is offline/unreachable (never leaks private text). */
    fun showOfflineAlert(context: Context) {
        showStatusNotification(
            context,
            OFFLINE_NOTIF_ID,
            null,
            "VibeSquad · Needs you",
            "VibeSquad needs you — Open to view",
        )
    }

    /** Replaces or posts a simple Open-only status notification (e.g., "Open phone to retry"). */
    fun showStatusNotification(context: Context, notifId: Int, cardId: String?, title: String, body: String) {
        if (!canPostNotifications(context)) return
        ensureChannel(context)
        val openPi = openPendingIntent(context, cardId, notifId)
        val builder = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(smallIconRes(context))
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(buildPublicNotification(context))
            .setAutoCancel(true)
            .setContentIntent(openPi)
            .addAction(NotificationCompat.Action.Builder(0, "Open", openPi).build())
        try {
            NotificationManagerCompat.from(context).notify(notifId, builder.build())
        } catch (_: SecurityException) {
            // Notification permission revoked between check and notify.
        }
    }

    fun cancelNotification(context: Context, notifId: Int) {
        NotificationManagerCompat.from(context).cancel(notifId)
    }
}

/**
 * UnifiedPush receiver declared in AndroidManifest.xml. Only treats MESSAGE intents matching our stored token and strict
 * {"v":1,"type":"ping"} schema as a wake-up signal to fetch /__vibesquad/push/pending over VsTrust's pinned TLS link.
 */
class VsPushReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        val app = context.applicationContext
        val expectedToken = VsPush.storedToken(app) ?: return
        val incomingToken = intent.getStringExtra("token") ?: return
        if (incomingToken != expectedToken) return

        when (action) {
            VsPush.UP_EVENT_MESSAGE -> {
                val raw = intent.getByteArrayExtra("bytesMessage")?.toString(Charsets.UTF_8)
                    ?: intent.getStringExtra("message")
                    ?: return
                if (!VsPush.parsePing(raw)) return
                val pending = goAsync()
                Thread {
                    try {
                        VsPush.handlePing(app)
                    } finally {
                        pending.finish()
                    }
                }.start()
            }
            VsPush.UP_EVENT_NEW_ENDPOINT -> {
                // Addenda A & B: validate raw canonical UnifiedPush endpoint and POST it over pinned TLS; never log it.
                val endpoint = intent.getStringExtra("endpoint").orEmpty()
                if (endpoint.isEmpty()) return
                val pending = goAsync()
                Thread {
                    try {
                        VsPush.handleNewEndpoint(app, endpoint)
                    } finally {
                        pending.finish()
                    }
                }.start()
            }
            VsPush.UP_EVENT_REGISTRATION_FAILED,
            VsPush.UP_EVENT_UNREGISTERED -> {
                val pending = goAsync()
                Thread {
                    try {
                        VsPush.handleUnregistered(app)
                    } finally {
                        pending.finish()
                    }
                }.start()
            }
            VsPush.UP_EVENT_TEMP_UNAVAILABLE -> {
                // Transient distributor outage; keep registration state.
            }
        }
    }
}
