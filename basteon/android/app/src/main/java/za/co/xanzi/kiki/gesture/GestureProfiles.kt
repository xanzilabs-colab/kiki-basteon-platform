package za.co.xanzi.kiki.gesture

import android.content.Context
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import za.co.xanzi.kiki.DeviceTracker
import za.co.xanzi.kiki.KikiTriggerService
import za.co.xanzi.kiki.SmartwatchDiagnostics
import za.co.xanzi.kiki.Store

internal fun isVerificationComplete(requiredActions: Set<String>, progress: Map<String, Int>): Boolean =
    requiredActions.isNotEmpty() && requiredActions.all { (progress[it] ?: 0) >= 1 }

object GestureProfiles {
    private const val PREFS_KEY = "gestureProfiles"
    private const val ACTIVE_MODE_KEY = "gestureProfileMode"
    private val actions = setOf("sos", "medical", "duress", "cancel")
    private val kinds = setOf("earbuds", "wired", "car", "speaker", "watch", "ring", "other")
    private const val MAX_VERIFICATION_AGE_MS = 90L * 24 * 60 * 60 * 1000

    fun all(context: Context): List<Profile> {
        val values = try {
            JSONArray(Store.prefs(context).getString(PREFS_KEY, "[]"))
        } catch (error: Exception) {
            KikiTriggerService.log("gesture profiles were unreadable (${error.javaClass.simpleName})")
            return emptyList()
        }
        return (0 until values.length()).mapNotNull { index ->
            val item = values.optJSONObject(index) ?: return@mapNotNull null
            try {
                item.toProfile()
            } catch (error: Exception) {
                KikiTriggerService.log("skipped invalid local gesture profile at index $index (${error.javaClass.simpleName})")
                null
            }
        }
    }

    fun save(context: Context, profile: Profile) {
        val normalizedProfile = profile.copy(name = profile.name.trim())
        validate(normalizedProfile)
        val saved = all(context)
        val previous = saved.firstOrNull { it.id == normalizedProfile.id }
        val sameConfiguration = previous != null &&
            previous.kind == normalizedProfile.kind &&
            previous.deviceRef == normalizedProfile.deviceRef &&
            previous.gapMs == normalizedProfile.gapMs &&
            previous.settleMs == normalizedProfile.settleMs &&
            previous.mapping == normalizedProfile.mapping &&
            previous.appVersion == normalizedProfile.appVersion &&
            previous.androidSdk == normalizedProfile.androidSdk &&
            previous.watchDeviceAddress == normalizedProfile.watchDeviceAddress &&
            previous.watchTriggers == normalizedProfile.watchTriggers &&
            previous.watchPressCount == normalizedProfile.watchPressCount &&
            previous.watchWindowMs == normalizedProfile.watchWindowMs
        val effectiveProfile = normalizedProfile.copy(verifiedAt = previous?.verifiedAt.takeIf { sameConfiguration })
        val profiles = saved.filterNot { it.id == normalizedProfile.id }.toMutableList()
        require(profiles.size < 20) { "You can save up to 20 gesture profiles." }
        profiles.add(effectiveProfile)
        write(context, profiles)
        if (!sameConfiguration) clearWatchVerificationProgress(context, normalizedProfile.id)
    }

    fun delete(context: Context, id: String) {
        write(context, all(context).filterNot { it.id == id })
        val prefs = Store.prefs(context)
        if (prefs.getString(ACTIVE_MODE_KEY, "auto") == id) {
            prefs.edit().putString(ACTIVE_MODE_KEY, "auto").apply()
        }
        clearWatchVerificationProgress(context, id)
    }

    fun markWatchVerified(context: Context, id: String) {
        require(KikiTriggerService.practice) { "Start Practice before verifying a smartwatch profile." }
        val profiles = all(context)
        val profile = profiles.firstOrNull { it.id == id }
            ?: throw IllegalArgumentException("The smartwatch profile was not found.")
        require(profile.watchDeviceAddress.equals(SmartwatchDiagnostics.connectedAddress(), ignoreCase = true)) {
            "Reconnect the smartwatch saved for this profile."
        }
        require(profile.watchTriggers.map(WatchTrigger::action).toSet().containsAll(listOf("sos", "cancel"))) {
            "Learn both SOS and Cancel signals before verification."
        }
        val progress = try {
            JSONObject(Store.prefs(context).getString("watchVerificationProgress", "{}"))
        } catch (_: Exception) {
            JSONObject()
        }
        val completed = progress.optJSONArray(id)?.let { actions ->
            (0 until actions.length()).map(actions::optString).toSet()
        }.orEmpty()
        require(completed.containsAll(listOf("sos", "cancel"))) {
            "Run both smartwatch safety patterns in Practice before saving verification."
        }
        val now = System.currentTimeMillis()
        write(
            context,
            profiles.map { item ->
                if (item.id == id) item.copy(
                    verifiedAt = now,
                    appVersion = currentVersion(context),
                    androidSdk = Build.VERSION.SDK_INT
                ) else item
            }
        )
        clearWatchVerificationProgress(context, id)
    }

    fun recordWatchPracticeAction(context: Context, profileId: String, action: String) {
        if (action !in setOf("sos", "cancel")) return
        val prefs = Store.prefs(context)
        val progress = try {
            JSONObject(prefs.getString("watchVerificationProgress", "{}"))
        } catch (_: Exception) {
            JSONObject()
        }
        val actions = progress.optJSONArray(profileId) ?: JSONArray()
        if ((0 until actions.length()).none { actions.optString(it) == action }) actions.put(action)
        progress.put(profileId, actions)
        prefs.edit().putString("watchVerificationProgress", progress.toString()).apply()
    }

    private fun clearWatchVerificationProgress(context: Context, profileId: String) {
        val prefs = Store.prefs(context)
        val progress = try {
            JSONObject(prefs.getString("watchVerificationProgress", "{}"))
        } catch (_: Exception) {
            JSONObject()
        }
        progress.remove(profileId)
        prefs.edit().putString("watchVerificationProgress", progress.toString()).apply()
    }

    fun replaceAll(context: Context, profiles: List<Profile>) {
        require(profiles.size <= 20) { "You can import up to 20 gesture profiles." }
        profiles.forEach(::validate)
        require(profiles.map(Profile::id).distinct().size == profiles.size) { "Profile IDs must be unique." }
        write(context, profiles)
        Store.prefs(context).edit().remove("watchVerificationProgress").apply()
    }

    fun recordPracticeResult(context: Context, result: MatchResult) {
        val profiles = all(context)
        val progress = try {
            JSONObject(Store.prefs(context).getString("gestureVerificationProgress", "{}"))
        } catch (error: Exception) {
            KikiTriggerService.log("gesture verification progress was unreadable (${error.javaClass.simpleName})")
            JSONObject()
        }
        val hit = result as? MatchResult.Hit
        if (hit == null) {
            profiles.forEach { progress.remove(it.id) }
        } else {
            val profile = profiles.firstOrNull { it.id == hit.profileId } ?: return
            val actionProgress = progress.optJSONObject(profile.id) ?: JSONObject()
            val count = (actionProgress.optInt(hit.action, 0) + 1).coerceAtMost(1)
            actionProgress.put(hit.action, count)
            progress.put(profile.id, actionProgress)
            val requiredActions = profile.mapping.values.toSet()
            if (isVerificationComplete(requiredActions, requiredActions.associateWith { actionProgress.optInt(it, 0) })) {
                write(
                    context,
                    profiles.map { item ->
                        if (item.id == profile.id) item.copy(
                            verifiedAt = System.currentTimeMillis(),
                            appVersion = currentVersion(context),
                            androidSdk = Build.VERSION.SDK_INT
                        ) else item
                    }
                )
                progress.remove(profile.id)
                KikiTriggerService.log("gesture profile verification complete (${profile.id.take(8)})")
            }
        }
        Store.prefs(context).edit().putString("gestureVerificationProgress", progress.toString()).apply()
    }

    fun setMode(context: Context, mode: String) {
        require(mode == "auto" || all(context).any { it.id == mode }) { "Choose an existing profile or Auto." }
        Store.prefs(context).edit().putString(ACTIVE_MODE_KEY, mode).apply()
    }

    fun mode(context: Context): String = Store.prefs(context).getString(ACTIVE_MODE_KEY, "auto") ?: "auto"

    fun connectedCandidates(context: Context): List<Profile> {
        val profiles = all(context)
        val connectedRefs = DeviceTracker.connectedRefs(context)
        return connectedProfiles(profiles, mode(context), connectedRefs)
    }

    fun verificationCandidates(context: Context, profileId: String): List<Profile> {
        val connectedRefs = DeviceTracker.connectedRefs(context)
        val hasConnectedAudio = connectedRefs.isNotEmpty() || DeviceTracker.audioOutputs(context).length() > 0
        return verificationProfiles(all(context), profileId, connectedRefs, hasConnectedAudio)
    }

    fun liveBlockReason(context: Context): String? {
        val savedProfiles = all(context)
        val activeMode = mode(context)
        val selectedProfiles = if (activeMode == "auto") savedProfiles else savedProfiles.filter { it.id == activeMode }
        val smartwatchProfiles = selectedProfiles.filter { it.watchTriggers.isNotEmpty() }
        val connectedWatchProfile = smartwatchProfiles.firstOrNull {
            it.watchDeviceAddress.equals(SmartwatchDiagnostics.connectedAddress(), ignoreCase = true)
        }
        if (activeMode != "auto" && smartwatchProfiles.isNotEmpty()) {
            val selectedWatchProfile = smartwatchProfiles.first()
            if (connectedWatchProfile == null) return "Connect the smartwatch saved for this trigger profile."
            return watchProfileBlockReason(context, selectedWatchProfile)
        }
        if (connectedWatchProfile != null && watchProfileBlockReason(context, connectedWatchProfile) == null) return null

        val connectedRefs = DeviceTracker.connectedRefs(context)
        val hasConnectedAudio = connectedRefs.isNotEmpty() || DeviceTracker.audioOutputs(context).length() > 0
        if (!hasConnectedAudio) {
            return connectedWatchProfile?.let { watchProfileBlockReason(context, it) }
                ?: "Connect the accessory you want to use before enabling live alerts."
        }

        val profiles = all(context)
        if (profiles.isEmpty()) return "No gesture profile is saved. Open Trigger Lab and calibrate one in Practice."
        val candidates = connectedCandidates(context)
        if (candidates.isEmpty()) {
            return connectedWatchProfile?.let { watchProfileBlockReason(context, it) } ?: if (activeMode == "auto") {
                "No saved profile matches the connected accessory. Select or create its profile in Trigger Lab."
            } else {
                "The selected profile's accessory is not connected. Connect it or select Auto in Trigger Lab."
            }
        }

        val connectedProfiles = candidates.filter { profile ->
            profile.deviceRef?.let { it in connectedRefs } ?: hasConnectedAudio
        }
        if (connectedProfiles.isEmpty()) {
            return connectedWatchProfile?.let { watchProfileBlockReason(context, it) }
                ?: "Connect the accessory assigned to this gesture profile."
        }
        val profilesWithRequiredActions = connectedProfiles.filter {
            it.mapping.values.containsAll(listOf("sos", "cancel"))
        }
        if (profilesWithRequiredActions.isEmpty()) {
            return connectedWatchProfile?.let { watchProfileBlockReason(context, it) }
                ?: "This profile needs distinct SOS and Cancel gestures. Re-check it in Trigger Lab."
        }

        val now = System.currentTimeMillis()
        if (profilesWithRequiredActions.any {
                it.androidSdk == Build.VERSION.SDK_INT &&
                    it.appVersion == currentVersion(context) &&
                    it.verifiedAt?.let { verifiedAt ->
                        verifiedAt <= now && now - verifiedAt <= MAX_VERIFICATION_AGE_MS
                    } == true
            }) return null

        connectedWatchProfile?.let { watchProfileBlockReason(context, it) }?.let { return it }

        if (profilesWithRequiredActions.any { it.androidSdk != null && it.androidSdk != Build.VERSION.SDK_INT }) {
            return "Android changed since this profile was verified. Re-check SOS and Cancel in Trigger Lab."
        }
        if (profilesWithRequiredActions.any { it.appVersion != null && it.appVersion != currentVersion(context) }) {
            return "The Kiki app was updated since this profile was verified. Re-check SOS and Cancel in Trigger Lab."
        }
        if (profilesWithRequiredActions.any { it.verifiedAt == null }) {
            return "This profile is not verified on this phone yet. Re-check SOS and Cancel in Trigger Lab."
        }
        if (profilesWithRequiredActions.any {
                it.verifiedAt?.let { verifiedAt -> verifiedAt > now || now - verifiedAt > MAX_VERIFICATION_AGE_MS } == true
            }) {
            return "This profile's verification is older than 90 days. Re-check SOS and Cancel in Trigger Lab."
        }
        return "Re-check SOS and Cancel for the connected accessory in Trigger Lab before enabling live alerts."
    }

    private fun watchProfileBlockReason(context: Context, profile: Profile): String? {
        if (!profile.watchTriggers.map { it.action }.toSet().containsAll(listOf("sos", "cancel"))) {
            return "This smartwatch profile needs both SOS and Cancel signals before live alerts can be enabled."
        }
        val verifiedAt = profile.verifiedAt
        if (verifiedAt == null ||
            profile.androidSdk != Build.VERSION.SDK_INT ||
            profile.appVersion != currentVersion(context) ||
            verifiedAt > System.currentTimeMillis() ||
            System.currentTimeMillis() - verifiedAt > MAX_VERIFICATION_AGE_MS
        ) {
            return "Verify the smartwatch SOS and Cancel signals on this phone before enabling live alerts."
        }
        return null
    }

    fun hasLiveReadyProfile(context: Context): Boolean = liveBlockReason(context) == null

    private fun currentVersion(context: Context): String? =
        runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull()

    fun toJson(profile: Profile): JSONObject = JSONObject()
        .put("id", profile.id)
        .put("name", profile.name)
        .put("kind", profile.kind)
        .put("deviceRef", profile.deviceRef ?: JSONObject.NULL)
        .put("gapMs", profile.gapMs)
        .put("settleMs", profile.settleMs)
        .put("mapping", JSONObject().also { mapping ->
            profile.mapping.forEach { (signature, action) -> mapping.put(signature, action) }
        })
        .put("library", JSONArray().also { library ->
            profile.library.forEach { sample ->
                library.put(
                    JSONObject()
                        .put("prompted", sample.prompted)
                        .put("sig", sample.signature)
                        .put("presses", sample.presses)
                        .put("gaps", JSONArray(sample.gapsMs))
                )
            }
        })
        .put("appVersion", profile.appVersion ?: JSONObject.NULL)
        .put("androidSdk", profile.androidSdk ?: JSONObject.NULL)
        .put("verifiedAt", profile.verifiedAt ?: JSONObject.NULL)
        .put("watchDeviceAddress", profile.watchDeviceAddress ?: JSONObject.NULL)
        .put("watchDeviceName", profile.watchDeviceName ?: JSONObject.NULL)
        .put("watchTriggers", JSONArray().also { triggers ->
            profile.watchTriggers.forEach { trigger ->
                triggers.put(
                    JSONObject()
                        .put("serviceUuid", trigger.serviceUuid)
                        .put("characteristicUuid", trigger.characteristicUuid)
                        .put("payloadHex", trigger.payloadHex)
                        .put("matchMode", trigger.matchMode)
                        .put("action", trigger.action)
                )
            }
        })
        .put("watchPressCount", profile.watchPressCount)
        .put("watchWindowMs", profile.watchWindowMs)

    fun fromJson(value: JSONObject): Profile {
        val mappingJson = value.optJSONObject("mapping") ?: JSONObject()
        val mapping = mappingJson.keys().asSequence().associateWith { mappingJson.optString(it) }
        val libraryJson = value.optJSONArray("library") ?: JSONArray()
        val library = (0 until libraryJson.length()).map { index ->
            val sample = libraryJson.getJSONObject(index)
            val gaps = sample.optJSONArray("gaps") ?: JSONArray()
            GestureSample(
                prompted = sample.optInt("prompted"),
                signature = sample.optString("sig"),
                presses = sample.optInt("presses"),
                gapsMs = (0 until gaps.length()).map(gaps::getLong)
            )
        }
        val watchTriggersJson = value.optJSONArray("watchTriggers") ?: JSONArray()
        val watchTriggers = (0 until watchTriggersJson.length()).map { index ->
            val trigger = watchTriggersJson.getJSONObject(index)
            WatchTrigger(
                serviceUuid = trigger.optString("serviceUuid"),
                characteristicUuid = trigger.optString("characteristicUuid"),
                payloadHex = trigger.optString("payloadHex"),
                matchMode = trigger.optString("matchMode", "exact"),
                action = trigger.optString("action")
            )
        }
        return Profile(
            id = value.optString("id"),
            name = value.optString("name").trim(),
            kind = value.optString("kind"),
            deviceRef = value.optString("deviceRef").takeIf { it.isNotBlank() && it != "null" },
            gapMs = value.optLong("gapMs", 650L),
            settleMs = value.optLong("settleMs", 900L),
            mapping = mapping,
            verifiedAt = value.optLong("verifiedAt", 0L).takeIf { it > 0L },
            library = library,
            appVersion = value.optString("appVersion").takeIf { it.isNotBlank() && it != "null" },
            androidSdk = value.optInt("androidSdk", -1).takeIf { it > 0 },
            watchDeviceAddress = value.optString("watchDeviceAddress").takeIf { it.isNotBlank() && it != "null" },
            watchDeviceName = value.optString("watchDeviceName").takeIf { it.isNotBlank() && it != "null" },
            watchTriggers = watchTriggers,
            watchPressCount = value.optInt("watchPressCount", 3),
            watchWindowMs = value.optLong("watchWindowMs", 2_000L)
        ).also(::validate)
    }

    private fun write(context: Context, profiles: List<Profile>) {
        val json = JSONArray()
        profiles.forEach { json.put(toJson(it)) }
        Store.prefs(context).edit().putString(PREFS_KEY, json.toString()).apply()
    }

    private fun JSONObject.toProfile(): Profile = fromJson(this)

    private fun validate(profile: Profile) {
        require(profile.id.length in 8..40) { "Profile ID must be between 8 and 40 characters." }
        require(profile.name.trim().length in 1..40) { "Profile name must be between 1 and 40 characters." }
        require(profile.kind in kinds) { "Choose a supported accessory kind." }
        require(profile.deviceRef == null || profile.deviceRef.length <= 64) { "Accessory reference is too long." }
        require(profile.gapMs in 200..1500) { "Gesture gap must be between 200 and 1500 ms." }
        require(profile.settleMs in 300..2500) { "Gesture settle time must be between 300 and 2500 ms." }
        require(profile.mapping.size <= 20) { "A profile can contain up to 20 gestures." }
        require(profile.mapping.all { (signature, action) ->
            signature.length in 1..20 && signature.all { character -> Tok.entries.any { it.code == character } } &&
                action in actions
        }) { "Profile gestures or action assignments are invalid." }
        require(profile.mapping.values.distinct().size == profile.mapping.values.size) {
            "Each action may only have one assigned gesture."
        }
        require(profile.library.size <= 30 && profile.library.all { sample ->
            sample.prompted in 1..6 && sample.signature.length <= 20 && sample.presses in 0..40 &&
                sample.gapsMs.size <= 39 && sample.gapsMs.all { it in 0..30_000 }
        }) { "The calibration sample library is invalid." }
        require(profile.watchDeviceAddress == null || Regex("(?i)^[0-9A-F]{2}(:[0-9A-F]{2}){5}$").matches(profile.watchDeviceAddress)) {
            "The smartwatch address is invalid."
        }
        require(profile.watchDeviceName == null || profile.watchDeviceName.length <= 80) { "The smartwatch name is too long." }
        require(profile.watchTriggers.size <= 8) { "A smartwatch profile can contain up to 8 signal mappings." }
        require(profile.watchTriggers.all { trigger ->
            runCatching { java.util.UUID.fromString(trigger.serviceUuid); java.util.UUID.fromString(trigger.characteristicUuid) }.isSuccess &&
                trigger.payloadHex.length <= 200 &&
                trigger.payloadHex.matches(Regex("(?i)^(?:[0-9a-f]{2}(?:\\s*))*$")) &&
                trigger.matchMode in setOf("exact", "prefix", "any-payload-on-characteristic") &&
                (trigger.matchMode == "any-payload-on-characteristic" || trigger.payloadHex.isNotEmpty()) &&
                trigger.action in actions
        }) { "The smartwatch signal mapping is invalid." }
        for (firstIndex in profile.watchTriggers.indices) {
            for (secondIndex in firstIndex + 1 until profile.watchTriggers.size) {
                require(!watchSignalsOverlap(profile.watchTriggers[firstIndex], profile.watchTriggers[secondIndex])) {
                    "Each smartwatch signal must map to only one action."
                }
            }
        }
        require(profile.watchPressCount in 1..6) { "Smartwatch trigger count must be between 1 and 6." }
        require(profile.watchWindowMs in 500L..10_000L) { "Smartwatch trigger window must be between 500 and 10,000 ms." }
    }

    private fun watchSignalsOverlap(first: WatchTrigger, second: WatchTrigger): Boolean {
        if (!first.serviceUuid.equals(second.serviceUuid, ignoreCase = true) ||
            !first.characteristicUuid.equals(second.characteristicUuid, ignoreCase = true)
        ) return false
        if (first.matchMode == "any-payload-on-characteristic" || second.matchMode == "any-payload-on-characteristic") return true
        val firstPayload = first.payloadHex.replace(Regex("\\s+"), "").uppercase(java.util.Locale.ROOT)
        val secondPayload = second.payloadHex.replace(Regex("\\s+"), "").uppercase(java.util.Locale.ROOT)
        return when {
            first.matchMode == "prefix" && second.matchMode == "prefix" ->
                firstPayload.startsWith(secondPayload) || secondPayload.startsWith(firstPayload)
            first.matchMode == "prefix" -> secondPayload.startsWith(firstPayload)
            second.matchMode == "prefix" -> firstPayload.startsWith(secondPayload)
            else -> firstPayload == secondPayload
        }
    }
}
