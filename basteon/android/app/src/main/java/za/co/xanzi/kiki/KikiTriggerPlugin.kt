package za.co.xanzi.kiki

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import org.json.JSONObject
import java.net.URI
import java.util.UUID
import za.co.xanzi.kiki.gesture.GestureProfiles

@CapacitorPlugin(
    name = "KikiTrigger",
    permissions = [
        Permission(strings = [Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.BLUETOOTH_SCAN], alias = "bluetooth"),
        Permission(strings = [Manifest.permission.ACCESS_FINE_LOCATION], alias = "location")
    ]
)
class KikiTriggerPlugin : Plugin() {
    override fun load() {
        DeviceTracker.start(context)
        KikiTriggerService.listener = { event ->
            notifyListeners("event", JSObject(event.toString()))
        }
        SmartwatchDiagnostics.eventListener = { event ->
            notifyListeners("watchDiagnostic", JSObject(event.toString()))
        }
        DeviceTracker.onChange = { event ->
            notifyListeners("devices", JSObject(event.toString()))
        }
    }

    override fun handleOnDestroy() {
        KikiTriggerService.captureEnabled = false
        KikiTriggerService.captureVerificationEnabled = false
        KikiTriggerService.captureProfileId = null
        KikiTriggerService.listener = null
        SmartwatchDiagnostics.eventListener = null
        DeviceTracker.onChange = null
    }

    @PluginMethod
    fun arm(call: PluginCall) {
        val prefs = Store.prefs(context)
        val base = call.getString("baseUrl") ?: prefs.getString("base", null)
        val token = call.getString("token") ?: prefs.getString("token", null)
        val tokenId = call.getString("tokenId") ?: prefs.getString("tokenId", null)
        if (base.isNullOrBlank() || token.isNullOrBlank()) {
            call.reject("A trigger token and app URL are required.")
            return
        }
        if (!TOKEN_PATTERN.matches(token)) {
            call.reject("The trigger token has an invalid format.")
            return
        }
        val origin = try {
            val uri = URI(base)
            val permittedScheme = uri.scheme == "https" ||
                (BuildConfig.DEBUG && uri.scheme == "http")
            if (!permittedScheme || uri.host.isNullOrBlank() || uri.userInfo != null) {
                call.reject("The app URL must be HTTPS (HTTP is available only in debug builds).")
                return
            }
            "${uri.scheme}://${uri.rawAuthority}"
        } catch (_: Exception) {
            call.reject("The app URL is invalid.")
            return
        }
        if (origin != BuildConfig.TRIGGER_APP_ORIGIN) {
            call.reject("This app can only connect to the Kiki server it was built for.")
            return
        }
        val testMode = call.getBoolean("test", true) ?: true
        if (!testMode) {
            KikiTriggerService.countdownNotificationBlockReason(context)?.let { reason ->
                call.reject(reason)
                return
            }
            GestureProfiles.liveBlockReason(context)?.let { reason ->
                call.reject(reason)
                return
            }
        }
        prefs.edit()
            .putString("base", origin)
            .putString("token", token)
            .putString("tokenId", tokenId)
            .putBoolean("test", testMode)
            .putBoolean("practiceMode", false)
            .remove("practiceExpiresAt")
            .putBoolean("wantArmed", true)
            .apply()
        KikiTriggerService.practice = false
        KikiTriggerService.instance?.schedulePracticeExpiry(0L)
        try {
            ContextCompat.startForegroundService(context, Intent(context, KikiTriggerService::class.java))
            call.resolve()
        } catch (error: Exception) {
            prefs.edit().putBoolean("wantArmed", false).apply()
            call.reject("Android could not start the trigger service.", error)
        }
    }

    @PluginMethod
    fun disarm(call: PluginCall) {
        Store.prefs(context).edit()
            .putBoolean("wantArmed", false)
            .putBoolean("practiceMode", false)
            .remove("practiceExpiresAt")
            .apply()
        KikiTriggerService.practice = false
        KikiTriggerService.instance?.schedulePracticeExpiry(0L)
        context.stopService(Intent(context, KikiTriggerService::class.java))
        call.resolve()
    }

    @PluginMethod
    fun forgetToken(call: PluginCall) {
        val prefs = Store.prefs(context)
        val tokenId = prefs.getString("tokenId", null)
        prefs.edit()
            .remove("token")
            .remove("tokenId")
            .putBoolean("practiceMode", false)
            .remove("practiceExpiresAt")
            .putBoolean("wantArmed", false)
            .apply()
        KikiTriggerService.practice = false
        KikiTriggerService.instance?.schedulePracticeExpiry(0L)
        context.stopService(Intent(context, KikiTriggerService::class.java))
        call.resolve(JSObject().put("tokenId", tokenId))
    }

    @PluginMethod
    fun status(call: PluginCall) {
        val prefs = Store.prefs(context)
        val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        fun granted(permission: String) =
            ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED
        val notificationBlockReason = KikiTriggerService.countdownNotificationBlockReason(context)

        call.resolve(
            JSObject()
                .put("armed", KikiTriggerService.running && !KikiTriggerService.practice)
                .put("practice", KikiTriggerService.practice)
                .put("practiceExpiresAt", prefs.getLong("practiceExpiresAt", 0L))
                .put("wantArmed", prefs.getBoolean("wantArmed", false))
                .put("hasToken", !prefs.getString("token", null).isNullOrEmpty())
                .put("tokenId", prefs.getString("tokenId", null))
                .put("test", prefs.getBoolean("test", true))
                .put("batteryUnrestricted", power.isIgnoringBatteryOptimizations(context.packageName))
                .put("fineLocation", granted(Manifest.permission.ACCESS_FINE_LOCATION))
                .put("bgLocation", Build.VERSION.SDK_INT < 29 || granted(Manifest.permission.ACCESS_BACKGROUND_LOCATION))
                .put("notifications", androidx.core.app.NotificationManagerCompat.from(context).areNotificationsEnabled())
                .put("countdownNotifications", notificationBlockReason == null)
                .put("liveAlertBlockReason", notificationBlockReason)
                .put("bluetooth", DeviceTracker.hasBluetoothPermission(context))
                .put("notifyDrop", prefs.getBoolean("notifyDrop", true))
                .put("liveGestureReady", GestureProfiles.hasLiveReadyProfile(context))
                .put("liveGestureBlockReason", GestureProfiles.liveBlockReason(context))
                .put("androidSdk", Build.VERSION.SDK_INT)
                .put("appVersion", runCatching {
                    context.packageManager.getPackageInfo(context.packageName, 0).versionName
                }.getOrNull())
        )
    }

    @PluginMethod
    fun startCapture(call: PluginCall) {
        if (!KikiTriggerService.practice) {
            call.reject("Start Practice before capturing accessory gestures.")
            return
        }
        val gapMs = call.getInt("gapMs")?.toLong() ?: KikiTriggerService.GAP_MS
        val settleMs = call.getInt("settleMs")?.toLong() ?: KikiTriggerService.SETTLE_MS
        if (gapMs !in 200..1500 || settleMs !in 300..2500) {
            call.reject("Capture timing must use a 200–1500 ms gap and 300–2500 ms settle window.")
            return
        }
        val verification = call.getBoolean("verification", false) ?: false
        val profileId = call.getString("profileId")?.trim()
        if (verification && (profileId == null || !Regex("[A-Za-z0-9_-]{8,40}").matches(profileId))) {
            call.reject("Choose a saved profile before checking its gesture.")
            return
        }
        KikiTriggerService.captureGapMs = gapMs
        KikiTriggerService.captureSettleMs = settleMs
        KikiTriggerService.captureProfileId = profileId.takeIf { verification }
        KikiTriggerService.captureVerificationEnabled = verification
        KikiTriggerService.captureEnabled = true
        call.resolve(JSObject().put("capturing", true))
    }

    @PluginMethod
    fun stopCapture(call: PluginCall) {
        KikiTriggerService.captureEnabled = false
        KikiTriggerService.captureVerificationEnabled = false
        KikiTriggerService.captureProfileId = null
        KikiTriggerService.captureGapMs = KikiTriggerService.GAP_MS
        KikiTriggerService.captureSettleMs = KikiTriggerService.SETTLE_MS
        call.resolve(JSObject().put("capturing", false))
    }

    @PluginMethod
    fun getProfiles(call: PluginCall) {
        val profiles = JSArray()
        GestureProfiles.all(context).forEach { profiles.put(GestureProfiles.toJson(it)) }
        call.resolve(JSObject().put("profiles", profiles).put("mode", GestureProfiles.mode(context)))
    }

    @PluginMethod
    fun saveProfile(call: PluginCall) {
        if (!KikiTriggerService.practice) {
            call.reject("Start Practice before changing gesture profiles.")
            return
        }
        try {
            val value = call.data.optJSONObject("profile")
                ?: throw IllegalArgumentException("A gesture profile is required.")
            val profile = GestureProfiles.fromJson(value)
            GestureProfiles.save(context, profile)
            val savedProfile = GestureProfiles.all(context).first { it.id == profile.id }
            savedProfile.watchDeviceAddress?.let {
                SmartwatchDiagnostics.connect(context, it, autoReconnect = true, autoConnect = false)
            }
            call.resolve(JSObject().put("profile", GestureProfiles.toJson(savedProfile)))
        } catch (error: Exception) {
            call.reject(error.message ?: "Could not save the gesture profile.", error)
        }
    }

    @PluginMethod
    fun deleteProfile(call: PluginCall) {
        if (!KikiTriggerService.practice) {
            call.reject("Start Practice before changing gesture profiles.")
            return
        }
        val id = call.getString("id")
        if (id.isNullOrBlank()) {
            call.reject("Choose a gesture profile to delete.")
            return
        }
        val removedProfile = GestureProfiles.all(context).firstOrNull { it.id == id }
        GestureProfiles.delete(context, id)
        val removedAddress = removedProfile?.watchDeviceAddress
        if (removedAddress != null &&
            SmartwatchDiagnostics.connectedAddress().equals(removedAddress, ignoreCase = true) &&
            GestureProfiles.all(context).none { it.watchDeviceAddress.equals(removedAddress, ignoreCase = true) }
        ) {
            SmartwatchDiagnostics.disconnect()
        }
        call.resolve()
    }

    @PluginMethod
    fun verifyWatchProfile(call: PluginCall) {
        val id = call.getString("id")?.trim()
        if (id.isNullOrBlank()) {
            call.reject("Choose a smartwatch profile to verify.")
            return
        }
        try {
            GestureProfiles.markWatchVerified(context, id)
            call.resolve(JSObject().put("profile", GestureProfiles.toJson(
                GestureProfiles.all(context).first { it.id == id }
            )))
        } catch (error: Exception) {
            call.reject(error.message ?: "Could not verify the smartwatch profile.", error)
        }
    }

    @PluginMethod
    fun setActiveMode(call: PluginCall) {
        if (KikiTriggerService.running && !KikiTriggerService.practice) {
            call.reject("Start Practice or disarm the trigger before changing the active gesture profile.")
            return
        }
        val mode = call.getString("mode")
        if (mode.isNullOrBlank()) {
            call.reject("Choose Auto or a saved profile.")
            return
        }
        try {
            GestureProfiles.setMode(context, mode)
            call.resolve()
        } catch (error: IllegalArgumentException) {
            call.reject(error.message ?: "Could not select that gesture profile.", error)
        }
    }

    @PluginMethod
    fun importProfiles(call: PluginCall) {
        if (!KikiTriggerService.practice) {
            call.reject("Start Practice before importing gesture profiles.")
            return
        }
        val payload = call.getString("json")
        try {
            val array = org.json.JSONArray(payload ?: throw IllegalArgumentException("Choose a profile export file."))
            val profiles = (0 until array.length()).map { index ->
                GestureProfiles.fromJson(array.getJSONObject(index)).copy(verifiedAt = null)
            }
            GestureProfiles.replaceAll(context, profiles)
            val selectedWatch = profiles.firstOrNull {
                it.id == GestureProfiles.mode(context) && it.watchDeviceAddress != null
            } ?: profiles.lastOrNull { it.watchDeviceAddress != null }
            if (selectedWatch?.watchDeviceAddress != null) {
                SmartwatchDiagnostics.connect(context, selectedWatch.watchDeviceAddress, autoReconnect = true)
            } else if (SmartwatchDiagnostics.connected()) {
                SmartwatchDiagnostics.disconnect()
            }
            getProfiles(call)
        } catch (error: Exception) {
            call.reject(error.message ?: "The profile export is invalid.", error)
        }
    }

    @PluginMethod
    fun exportProfiles(call: PluginCall) {
        val profiles = org.json.JSONArray()
        GestureProfiles.all(context).forEach { profiles.put(GestureProfiles.toJson(it)) }
        call.resolve(JSObject().put("json", profiles.toString()))
    }

    @PluginMethod
    fun getTrace(call: PluginCall) {
        val lines = JSArray()
        KikiTriggerService.traceEntries().forEach { lines.put(JSObject(it.toString())) }
        call.resolve(JSObject().put("entries", lines).put("export", org.json.JSONArray(KikiTriggerService.traceEntries()).toString()))
    }

    @PluginMethod
    fun connectedAccessories(call: PluginCall) {
        val devices = JSArray()
        val snapshot = DeviceTracker.snapshot(context)
        val seenRefs = mutableSetOf<String>()
        val seenNames = mutableSetOf<String>()
        var connectedWiredDevice = false
        for (index in 0 until snapshot.length()) {
            val item = snapshot.optJSONObject(index) ?: continue
            if (item.optString("status") != "connected") continue
            seenNames.add(item.optString("name").trim())
            seenNames.add(item.optString("btName").trim())
            if (item.optString("kind") == "wired") connectedWiredDevice = true
            val profileRef = (item.opt("profileRef") as? String)?.takeIf(String::isNotBlank)
                ?: (item.opt("ref") as? String)?.takeIf(String::isNotBlank)
            if (profileRef != null) seenRefs.add(profileRef)
            devices.put(
                JSObject()
                    .put("ref", profileRef ?: JSONObject.NULL)
                    .put("label", item.optString("name"))
                    .put("kind", item.optString("kind"))
            )
        }
        val outputs = DeviceTracker.audioOutputs(context)
        for (index in 0 until outputs.length()) {
            val output = outputs.optJSONObject(index) ?: continue
            val name = output.optString("name").trim()
            val profileRef = (output.opt("profileRef") as? String)?.takeIf(String::isNotBlank)
            if (name.isBlank() ||
                (profileRef != null && profileRef in seenRefs) ||
                (profileRef == null && name in seenNames) ||
                (profileRef?.startsWith("wired:") == true && connectedWiredDevice)
            ) continue
            if (profileRef != null) seenRefs.add(profileRef)
            seenNames.add(name)
            devices.put(JSObject().put("ref", profileRef ?: JSONObject.NULL).put("label", name.take(80)).put("kind", "other"))
        }
        call.resolve(JSObject().put("devices", devices))
    }

    @PluginMethod
    fun getTriggerConfig(call: PluginCall) {
        val prefs = Store.prefs(context)
        val config = JSONObject()
            .put("enabled", prefs.getBoolean("universalTriggerEnabled", false))
        listOf("sos", "medical", "duress", "cancel").forEach { action ->
            val clicks = prefs.getInt("universalTrigger_${action}Clicks", 0)
            config.put(action, if (clicks in 1..20) clicks else JSONObject.NULL)
        }
        call.resolve(JSObject(config.toString()))
    }

    @PluginMethod
    fun setTriggerConfig(call: PluginCall) {
        val prefs = Store.prefs(context)
        val actions = listOf("sos", "medical", "duress", "cancel")
        val counts = try {
            actions.associateWith { action -> universalClickCount(call, action) }
        } catch (error: IllegalArgumentException) {
            call.reject(error.message ?: "The custom trigger configuration is invalid.", error)
            return
        }
        val assigned = counts.values.filterNotNull()
        if (assigned.distinct().size != assigned.size) {
            call.reject("Each action needs a different click count.")
            return
        }
        val enabled = call.getBoolean("enabled", false) ?: false
        if (enabled && assigned.isEmpty()) {
            call.reject("Capture at least one action before enabling custom click counts.")
            return
        }
        val changesMappings = actions.any { action ->
            val current = prefs.getInt("universalTrigger_${action}Clicks", 0).takeIf { it in 1..20 }
            current != counts[action]
        }
        if ((enabled || changesMappings) && !KikiTriggerService.practice) {
            call.reject("Start Practice mode before enabling or changing custom click mappings.")
            return
        }
        val edit = prefs.edit().putBoolean("universalTriggerEnabled", enabled)
        counts.forEach { (action, clicks) ->
            edit.putInt("universalTrigger_${action}Clicks", clicks ?: 0)
        }
        edit.apply()
        call.resolve()
    }

    private fun universalClickCount(call: PluginCall, action: String): Int? {
        val raw = call.data.opt(action)
        if (raw == null || raw == JSONObject.NULL) return null
        val number = raw as? Number ?: throw IllegalArgumentException("The $action click count must be a number.")
        val clicks = number.toInt()
        if (number.toDouble() != clicks.toDouble() || clicks !in 1..20) {
            throw IllegalArgumentException("The $action click count must be between 1 and 20.")
        }
        return clicks
    }

    @PluginMethod
    fun setPractice(call: PluginCall) {
        val on = call.getBoolean("on", false) ?: false
        if (!on) {
            KikiTriggerService.captureEnabled = false
            KikiTriggerService.captureVerificationEnabled = false
            KikiTriggerService.captureProfileId = null
        }
        val prefs = Store.prefs(context)
        val wasArmed = prefs.getBoolean("wantArmed", false)
        val expiresAt = if (on) System.currentTimeMillis() + PRACTICE_WINDOW_MS else 0L
        val edit = prefs.edit().putBoolean("practiceMode", on)
        if (on) edit.putLong("practiceExpiresAt", expiresAt) else edit.remove("practiceExpiresAt")
        edit.apply()
        KikiTriggerService.practice = on
        KikiTriggerService.instance?.schedulePracticeExpiry(expiresAt)
        if (on) {
            try {
                ContextCompat.startForegroundService(context, Intent(context, KikiTriggerService::class.java))
            } catch (error: Exception) {
                KikiTriggerService.practice = false
                prefs.edit()
                    .putBoolean("practiceMode", false)
                    .putBoolean("wantArmed", wasArmed)
                    .remove("practiceExpiresAt")
                    .apply()
                call.reject("Android could not start practice mode.", error)
                return
            }
        } else if (!Store.prefs(context).getBoolean("wantArmed", false)) {
            context.stopService(Intent(context, KikiTriggerService::class.java))
        }
        call.resolve()
    }

    @PluginMethod
    fun getLog(call: PluginCall) {
        val lines = JSArray()
        KikiTriggerService.logLines().forEach(lines::put)
        call.resolve(JSObject().put("lines", lines))
    }

    @PluginMethod
    fun startWatchDiagnostics(call: PluginCall) {
        if (!KikiTriggerService.practice) {
            call.reject("Start Practice before opening smartwatch diagnostics. No real alerts can be sent in Practice.")
            return
        }
        SmartwatchDiagnostics.start(context)
        call.resolve(JSObject().put("log", SmartwatchDiagnostics.log()))
    }

    @PluginMethod
    fun stopWatchDiagnostics(call: PluginCall) {
        SmartwatchDiagnostics.stopScan()
        call.resolve()
    }

    @PluginMethod
    fun scanSmartwatches(call: PluginCall) {
        if (!KikiTriggerService.practice) {
            call.reject("Start Practice before scanning for a smartwatch.")
            return
        }
        val started = SmartwatchDiagnostics.scan(context)
        if (started) call.resolve(JSObject().put("scanning", true))
        else call.reject("Could not start the smartwatch scan. Check Bluetooth and the requested permissions.")
    }

    @PluginMethod
    fun getSmartwatchDevices(call: PluginCall) {
        call.resolve(JSObject().put("devices", SmartwatchDiagnostics.devices()))
    }

    @PluginMethod
    fun connectSmartwatch(call: PluginCall) {
        if (!KikiTriggerService.practice) {
            call.reject("Start Practice before connecting a smartwatch for diagnostics.")
            return
        }
        val address = call.getString("address")?.trim()
        if (address.isNullOrBlank()) {
            call.reject("Choose a smartwatch from the scan results.")
            return
        }
        if (SmartwatchDiagnostics.connect(context, address, autoReconnect = true, autoConnect = false)) call.resolve()
        else call.reject("Could not connect to that smartwatch. Check Bluetooth permissions and try again.")
    }

    @PluginMethod
    fun disconnectSmartwatch(call: PluginCall) {
        SmartwatchDiagnostics.disconnect()
        call.resolve()
    }

    @PluginMethod
    fun getSmartwatchServices(call: PluginCall) {
        call.resolve(
            JSObject()
                .put("connected", SmartwatchDiagnostics.connected())
                .put("address", SmartwatchDiagnostics.connectionAddress())
                .put("connectionState", SmartwatchDiagnostics.connectionState())
                .put("connectionError", SmartwatchDiagnostics.connectionError())
                .put("services", SmartwatchDiagnostics.services())
        )
    }

    @PluginMethod
    fun getSmartwatchLog(call: PluginCall) {
        call.resolve(JSObject().put("entries", SmartwatchDiagnostics.log()))
    }

    @PluginMethod
    fun clearSmartwatchLog(call: PluginCall) {
        SmartwatchDiagnostics.clearLog()
        call.resolve()
    }

    @PluginMethod
    fun probeSmartwatch(call: PluginCall) {
        if (!KikiTriggerService.practice) {
            call.reject("Start Practice before probing a smartwatch characteristic.")
            return
        }
        val serviceUuid = call.getString("serviceUuid")?.trim().orEmpty()
        val characteristicUuid = call.getString("characteristicUuid")?.trim().orEmpty()
        val payloadHex = call.getString("payloadHex")?.trim().orEmpty()
        val withResponse = call.getBoolean("withResponse", true) ?: true
        if (serviceUuid.isBlank() || characteristicUuid.isBlank()) {
            call.reject("Choose a writable smartwatch characteristic.")
            return
        }
        if (SmartwatchDiagnostics.probe(serviceUuid, characteristicUuid, payloadHex, withResponse)) call.resolve()
        else call.reject("The smartwatch probe could not be queued. Check the characteristic and hex payload.")
    }

    @PluginMethod
    fun requestBluetooth(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= 31 && getPermissionState("bluetooth") != PermissionState.GRANTED) {
            requestPermissionForAlias("bluetooth", call, "bluetoothPermissionResult")
            return
        }
        if (Build.VERSION.SDK_INT in 23..30 &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissionForAlias("location", call, "locationPermissionResult")
            return
        }
        if (Build.VERSION.SDK_INT < 23 || getPermissionState("bluetooth") == PermissionState.GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        ) {
            DeviceTracker.refresh()
            call.resolve(JSObject().put("granted", true))
            return
        }
        call.resolve(JSObject().put("granted", false))
    }

    @PermissionCallback
    private fun bluetoothPermissionResult(call: PluginCall) {
        DeviceTracker.refresh()
        call.resolve(JSObject().put("granted", getPermissionState("bluetooth") == PermissionState.GRANTED))
    }

    @PermissionCallback
    private fun locationPermissionResult(call: PluginCall) {
        DeviceTracker.refresh()
        call.resolve(
            JSObject().put(
                "granted",
                ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
            )
        )
    }

    @PluginMethod
    fun audioDevices(call: PluginCall) {
        call.resolve(JSObject().put("devices", JSArray(DeviceTracker.audioOutputs(context).toString())))
    }

    @PluginMethod
    fun pairedDevices(call: PluginCall) {
        call.resolve(JSObject().put("devices", JSArray(DeviceTracker.paired(context).toString())))
    }

    @PluginMethod
    fun devices(call: PluginCall) {
        call.resolve(JSObject().put("devices", JSArray(DeviceTracker.snapshot(context).toString())))
    }

    @PluginMethod
    fun registerDevice(call: PluginCall) {
        val ref = call.getString("ref")
        val kind = call.getString("kind")
        val name = call.getString("name")?.trim()
        val address = call.getString("address") ?: ""
        val bluetoothName = call.getString("btName") ?: ""
        if (ref.isNullOrBlank() || kind !in DEVICE_KINDS || name.isNullOrBlank() || name.length > 40) {
            call.reject("Enter a device name and choose a valid device type.")
            return
        }
        if (address.isNotEmpty() && !ADDRESS_PATTERN.matches(address)) {
            call.reject("The selected Bluetooth device is invalid.")
            return
        }
        val device = JSONObject()
            .put("ref", ref)
            .put("kind", kind)
            .put("name", name)
            .put("address", address)
            .put("btName", bluetoothName.take(80))
            .put("addedAt", isoNow())
        if (!DeviceTracker.register(context, device)) {
            call.reject("You can register up to 10 everyday devices.")
            return
        }
        KikiTriggerService.sendHealthSync()
        call.resolve()
    }

    @PluginMethod
    fun removeDevice(call: PluginCall) {
        call.getString("ref")?.let { DeviceTracker.remove(context, it) }
        KikiTriggerService.sendHealthSync()
        call.resolve()
    }

    @PluginMethod
    fun renameDevice(call: PluginCall) {
        val ref = call.getString("ref")
        val name = call.getString("name")?.trim()
        if (ref.isNullOrBlank() || name.isNullOrBlank() || name.length > 40) {
            call.reject("Enter a device name of 1 to 40 characters.")
            return
        }
        if (!DeviceTracker.rename(context, ref, name)) {
            call.reject("That everyday device could not be found.")
            return
        }
        KikiTriggerService.sendHealthSync()
        call.resolve()
    }

    @PluginMethod
    fun markVerified(call: PluginCall) {
        call.getString("ref")?.let { DeviceTracker.markVerified(context, it) }
        KikiTriggerService.sendHealthSync()
        call.resolve()
    }

    @PluginMethod
    fun setNotifyDrop(call: PluginCall) {
        Store.prefs(context).edit().putBoolean("notifyDrop", call.getBoolean("on", true) ?: true).apply()
        call.resolve()
    }

    @PluginMethod
    fun openBluetoothSettings(call: PluginCall) {
        context.startActivity(
            Intent(Settings.ACTION_BLUETOOTH_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
        call.resolve()
    }

    @PluginMethod
    fun requestBatteryExemption(call: PluginCall) {
        context.startActivity(
            Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
        call.resolve()
    }

    @PluginMethod
    fun openAppSettings(call: PluginCall) {
        context.startActivity(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
        call.resolve()
    }

    companion object {
        private const val PRACTICE_WINDOW_MS = 10 * 60 * 1000L
        private val TOKEN_PATTERN = Regex("^ktk_[0-9a-f]{64}$")
        private val ADDRESS_PATTERN = Regex("^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$")
        private val DEVICE_KINDS = setOf(
            "earbuds", "wired", "car", "speaker", "helmet", "glasses", "ring", "pedal", "keyboard", "watch"
        )

        private fun isoNow(): String =
            java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", java.util.Locale.US)
                .apply { timeZone = java.util.TimeZone.getTimeZone("UTC") }
                .format(java.util.Date())
    }
}
