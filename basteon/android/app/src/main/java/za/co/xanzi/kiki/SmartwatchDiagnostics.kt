package za.co.xanzi.kiki

import android.Manifest
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanResult
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.location.LocationManager
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.util.ArrayDeque
import java.util.Locale
import za.co.xanzi.kiki.gesture.GestureProfiles

object SmartwatchDiagnostics {
    private const val MAX_LOG_LINES = 500
    private const val SCAN_TIMEOUT_MS = 15_000L
    private const val CCCD_UUID = "00002902-0000-1000-8000-00805f9b34fb"
    private val lock = Any()
    private val handler = Handler(Looper.getMainLooper())
    private val logBuffer = ArrayDeque<JSONObject>()
    private val scanResults = LinkedHashMap<String, JSONObject>()
    private val operations = ArrayDeque<GattOperation>()
    @Volatile var eventListener: ((JSONObject) -> Unit)? = null
    @Volatile private var appContext: Context? = null
    @Volatile private var gatt: BluetoothGatt? = null
    @Volatile private var connectedAddress: String? = null
    @Volatile private var gattConnected = false
    @Volatile private var connectionState = "disconnected"
    @Volatile private var connectionError: String? = null
    private var scanCallback: ScanCallback? = null
    private val scanTimeout = Runnable { stopScan() }
    private val serviceDiscoveryTimeout = Runnable {
        if (connectionState == "discovering") {
            connectionState = "failed"
            connectionError = "Connected to the watch, but its controls did not finish loading. Tap Connect to retry."
            record("BLE_GATT", connectionError ?: "Service discovery timed out.", connectedAddress)
        }
    }
    private var receiverRegistered = false
    private var operationActive = false
    private var reconnectAddress: String? = null
    private var reconnectDelayMs = 1_000L
    private val connectionTimeout = Runnable {
        val address = connectedAddress
        if (address != null && !gattConnected) {
            record("BLE_GATT", "Connection timed out.", address)
            connectionState = "reconnecting"
            connectionError = "The watch did not respond to the BLE connection request."
            val timedOutGatt = gatt
            gatt = null
            connectedAddress = null
            timedOutGatt?.runCatching { disconnect(); close() }
            scheduleReconnect(address)
        }
    }

    private sealed class GattOperation {
        data class Read(val characteristic: BluetoothGattCharacteristic) : GattOperation()
        data class Subscribe(
            val characteristic: BluetoothGattCharacteristic,
            val descriptor: BluetoothGattDescriptor,
            val value: ByteArray
        ) : GattOperation()
        data class Write(
            val characteristic: BluetoothGattCharacteristic,
            val bytes: ByteArray,
            val writeType: Int
        ) : GattOperation()
    }
    private var activeOperation: GattOperation? = null

    private fun requestBond(address: String) {
        val context = appContext ?: return
        if (!hasBluetoothPermission(context)) return
        try {
            val device = bluetoothAdapter(context)?.getRemoteDevice(address) ?: return
            if (device.bondState == BluetoothDevice.BOND_NONE) {
                record("BLE_BOND", "GATT authentication requires bonding; requesting Android pairing.", address)
                device.createBond()
            }
        } catch (error: Exception) {
            record("BLE_BOND", "Could not request pairing (${error.javaClass.simpleName}).", address)
        }
    }

    fun start(context: Context) {
        appContext = context.applicationContext
        registerReceiver(context.applicationContext)
        reconnectAddress = savedWatchAddress(context)
        reconnectAddress?.let { address ->
            if (hasBluetoothPermission(context)) connect(context, address, autoReconnect = true, autoConnect = true)
        }
    }

    fun stop() {
        stopScan()
        handler.removeCallbacksAndMessages(null)
        unregisterReceiver()
        synchronized(lock) {
            operations.clear()
            operationActive = false
        }
        gatt?.runCatching { close() }
        gatt = null
        connectedAddress = null
        gattConnected = false
        connectionState = "disconnected"
        connectionError = null
        reconnectAddress = null
    }

    fun scan(context: Context): Boolean {
        appContext = context.applicationContext
        if (!hasBluetoothPermission(context)) {
            record("BLE_SCAN", "Scan unavailable: Bluetooth scan/connect permission is missing.")
            return false
        }
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.R && !isLocationEnabled(context)) {
            record("BLE_SCAN", "Scan unavailable: turn on Location services for Android 11 and below.")
            return false
        }
        val adapter = bluetoothAdapter(context)
        if (adapter?.isEnabled != true) {
            record("BLE_SCAN", "Scan unavailable: Bluetooth is off or this device has no Bluetooth adapter.")
            return false
        }
        val scanner = adapter.bluetoothLeScanner
        if (scanner == null) {
            record("BLE_SCAN", "Scan unavailable: Bluetooth LE scanner is unavailable.")
            return false
        }
        stopScan()
        synchronized(lock) { scanResults.clear() }
        val callback = object : ScanCallback() {
            override fun onScanResult(callbackType: Int, result: ScanResult) {
                val device = result.device
                val address = runCatching { device.address }.getOrNull() ?: return
                val name = runCatching { device.name }.getOrNull()
                    ?: result.scanRecord?.deviceName
                    ?: "Unnamed BLE device"
                val item = JSONObject()
                    .put("name", name)
                    .put("address", address)
                    .put("rssi", result.rssi)
                synchronized(lock) { scanResults[address] = item }
                record("BLE_SCAN", "Found $name ($address), RSSI ${result.rssi} dBm.", address, item)
            }

            override fun onScanFailed(errorCode: Int) {
                record("BLE_SCAN", "Scan failed with Android error $errorCode.")
                scanCallback = null
            }
        }
        scanCallback = callback
        return try {
            scanner.startScan(callback)
            record("BLE_SCAN", "BLE scan started for ${SCAN_TIMEOUT_MS / 1000} seconds.")
            handler.postDelayed(scanTimeout, SCAN_TIMEOUT_MS)
            true
        } catch (error: SecurityException) {
            record("BLE_SCAN", "Scan permission was denied by Android.")
            false
        } catch (error: Exception) {
            record("BLE_SCAN", "Could not start BLE scan (${error.javaClass.simpleName}).")
            false
        }
    }

    fun stopScan() {
        val callback = scanCallback ?: return
        val context = appContext ?: return
        scanCallback = null
        handler.removeCallbacks(scanTimeout)
        try {
            bluetoothAdapter(context)?.bluetoothLeScanner?.stopScan(callback)
        } catch (error: Exception) {
            record("BLE_SCAN", "Could not stop BLE scan (${error.javaClass.simpleName}).")
        }
        record("BLE_SCAN", "BLE scan stopped.")
    }

    fun devices(): JSONArray = JSONArray().also { result ->
        synchronized(lock) {
            scanResults.values.forEach { result.put(JSONObject(it.toString())) }
        }
    }

    fun connect(
        context: Context,
        address: String,
        autoReconnect: Boolean = false,
        autoConnect: Boolean = autoReconnect
    ): Boolean {
        if (!hasBluetoothPermission(context)) {
            connectionState = "failed"
            connectionError = "Bluetooth permissions are missing."
            record("BLE_GATT", "Connection unavailable: Bluetooth connect permission is missing.", address)
            return false
        }
        val adapter = bluetoothAdapter(context)
        if (adapter?.isEnabled != true) {
            connectionState = "failed"
            connectionError = "Turn on Bluetooth to connect to the watch."
            record("BLE_GATT", "Connection unavailable: Bluetooth is off.", address)
            return false
        }
        val device = try {
            adapter.getRemoteDevice(address)
        } catch (_: IllegalArgumentException) {
            connectionState = "failed"
            connectionError = "The watch Bluetooth address is invalid."
            record("BLE_GATT", "Invalid Bluetooth address.", address)
            return false
        }
        reconnectAddress = if (autoReconnect) address else null
        if (connectedAddress.equals(address, ignoreCase = true) &&
            gatt != null &&
            connectionState in setOf("connecting", "discovering", "connected")
        ) {
            if (gattConnected) {
                connectionState = if (gatt?.services.isNullOrEmpty()) "discovering" else "connected"
                connectionError = null
            }
            return true
        }
        gatt?.runCatching { disconnect(); close() }
        handler.removeCallbacks(connectionTimeout)
        handler.removeCallbacks(serviceDiscoveryTimeout)
        synchronized(lock) {
            operations.clear()
            operationActive = false
            activeOperation = null
        }
        gatt = null
        connectedAddress = address
        gattConnected = false
        connectionState = "connecting"
        connectionError = null
        record("BLE_GATT", "Connecting to ${runCatching { device.name }.getOrNull() ?: "BLE device"} ($address).", address)
        return try {
            val callback = gattCallback
            gatt = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                device.connectGatt(context.applicationContext, autoConnect, callback, BluetoothDevice.TRANSPORT_LE)
            } else {
                @Suppress("DEPRECATION")
                device.connectGatt(context.applicationContext, autoConnect, callback)
            }
            handler.postDelayed(connectionTimeout, 30_000L)
            true
        } catch (error: SecurityException) {
            connectionState = "failed"
            connectionError = "Android denied Bluetooth access. Check Kiki's Bluetooth permissions."
            record("BLE_GATT", "Android denied the GATT connection.", address)
            false
        } catch (error: Exception) {
            connectionState = "failed"
            connectionError = "Could not start the watch connection (${error.javaClass.simpleName})."
            record("BLE_GATT", "GATT connection failed (${error.javaClass.simpleName}).", address)
            scheduleReconnect(address)
            false
        }
    }

    fun disconnect() {
        reconnectAddress = null
        handler.removeCallbacks(connectionTimeout)
        gatt?.runCatching { disconnect() }
        record("BLE_GATT", "Disconnect requested.", connectedAddress)
    }

    fun connected(): Boolean = gattConnected && gatt != null && connectedAddress != null
    fun connectedAddress(): String? = connectedAddress.takeIf { gattConnected }
    fun connectionAddress(): String? = connectedAddress
    fun connectionState(): String = connectionState
    fun connectionError(): String? = connectionError

    fun services(): JSONArray {
        val current = gatt ?: return JSONArray()
        return JSONArray().also { result ->
            try {
                current.services.forEach { service ->
                    val characteristics = JSONArray()
                    service.characteristics.forEach { characteristic ->
                        characteristics.put(
                            JSONObject()
                                .put("uuid", characteristic.uuid.toString())
                                .put("properties", properties(characteristic.properties))
                        )
                    }
                    result.put(
                        JSONObject()
                            .put("uuid", service.uuid.toString())
                            .put("characteristics", characteristics)
                    )
                }
            } catch (error: SecurityException) {
                record("BLE_GATT", "Android denied access to discovered services.", connectedAddress)
            }
        }
    }

    fun probe(serviceUuid: String, characteristicUuid: String, payloadHex: String, withResponse: Boolean): Boolean {
        val current = gatt ?: run {
            record("BLE_PROBE", "Probe failed: connect to the watch first.", connectedAddress)
            return false
        }
        val payload = parseHex(payloadHex) ?: run {
            record("BLE_PROBE", "Probe failed: enter valid even-length hexadecimal bytes.", connectedAddress)
            return false
        }
        return try {
            val characteristic = current.getService(java.util.UUID.fromString(serviceUuid))
                ?.getCharacteristic(java.util.UUID.fromString(characteristicUuid))
            if (characteristic == null) {
                record("BLE_PROBE", "Probe failed: characteristic was not found.", connectedAddress)
                return false
            }
            val requiredProperty = if (withResponse) {
                BluetoothGattCharacteristic.PROPERTY_WRITE
            } else {
                BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE
            }
            if (characteristic.properties and requiredProperty == 0) {
                record("BLE_PROBE", "Probe failed: the characteristic does not support the selected write type.", connectedAddress)
                return false
            }
            val writeType = if (withResponse) {
                BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
            } else {
                BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
            }
            enqueueWrite(current, characteristic, payload, writeType)
            record(
                "BLE_PROBE",
                "Queued ${if (withResponse) "with-response" else "without-response"} write to $characteristicUuid: ${hex(payload)}.",
                connectedAddress
            )
            true
        } catch (error: Exception) {
            record("BLE_PROBE", "Probe failed (${error.javaClass.simpleName}).", connectedAddress)
            false
        }
    }

    fun log(): JSONArray = JSONArray().also { result ->
        synchronized(lock) { logBuffer.forEach { result.put(JSONObject(it.toString())) } }
    }

    fun clearLog() {
        synchronized(lock) { logBuffer.clear() }
        record("DIAGNOSTICS", "Log cleared.")
    }

    fun record(channel: String, message: String, address: String? = null, details: JSONObject? = null) {
        val timestamp = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSSXXX", Locale.US)
            .format(java.util.Date())
        val entry = JSONObject()
            .put("at", timestamp)
            .put("channel", channel)
            .put("message", message.take(500))
            .put("deviceAddress", address ?: JSONObject.NULL)
        if (details != null) entry.put("details", JSONObject(details.toString()))
        synchronized(lock) {
            logBuffer.addLast(entry)
            while (logBuffer.size > MAX_LOG_LINES) logBuffer.removeFirst()
        }
        eventListener?.invoke(JSONObject().put("type", "watchDiagnostic").put("entry", JSONObject(entry.toString())))
    }

    private val gattCallback = object : BluetoothGattCallback() {
        override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
            if (this@SmartwatchDiagnostics.gatt !== gatt) return
            val address = runCatching { gatt.device.address }.getOrNull()
            record(
                "BLE_GATT",
                "Connection state=${stateName(newState)}, status=$status.",
                address
            )
            if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                handler.removeCallbacks(connectionTimeout)
                gattConnected = true
                connectionState = "discovering"
                connectionError = null
                reconnectDelayMs = 1_000L
                connectedAddress = address
                KikiTriggerService.instance?.watchConnectionChanged()
                try {
                    if (!gatt.discoverServices()) {
                        handler.removeCallbacks(serviceDiscoveryTimeout)
                        connectionState = "failed"
                        connectionError = "Connected, but Android could not start loading the watch controls."
                        record("BLE_GATT", "Service discovery could not start.", address)
                    } else {
                        handler.removeCallbacks(serviceDiscoveryTimeout)
                        handler.postDelayed(serviceDiscoveryTimeout, 15_000L)
                    }
                } catch (error: Exception) {
                    handler.removeCallbacks(serviceDiscoveryTimeout)
                    connectionState = "failed"
                    connectionError = "Connected, but loading the watch controls failed (${error.javaClass.simpleName})."
                    record("BLE_GATT", "Service discovery failed (${error.javaClass.simpleName}).", address)
                }
            } else if (newState == BluetoothProfile.STATE_CONNECTING) {
                connectionState = "connecting"
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                handler.removeCallbacks(connectionTimeout)
                handler.removeCallbacks(serviceDiscoveryTimeout)
                gattConnected = false
                connectionState = if (address != null && address == reconnectAddress) "reconnecting" else "disconnected"
                connectionError = if (status == BluetoothGatt.GATT_SUCCESS) {
                    null
                } else {
                    "Bluetooth disconnected (code $status). Keep the watch awake and nearby."
                }
                connectedAddress = address.takeIf { it == reconnectAddress }
                KikiTriggerService.instance?.watchConnectionChanged()
                if (status == 5 && address != null) requestBond(address)
                synchronized(lock) {
                    operations.clear()
                    operationActive = false
                }
                record("BLE_GATT", "Disconnected from watch.", address)
                if (address != null && address == reconnectAddress) scheduleReconnect(address)
            }
        }

        override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
            if (this@SmartwatchDiagnostics.gatt !== gatt) return
            handler.removeCallbacks(serviceDiscoveryTimeout)
            if (status != BluetoothGatt.GATT_SUCCESS) {
                if (status == 5) connectedAddress?.let(::requestBond)
                connectionState = "failed"
                connectionError = "Connected to the watch, but could not read its controls (code $status)."
                record("BLE_GATT", "Service discovery failed with status $status.", connectedAddress)
                return
            }
            connectionState = "connected"
            connectionError = null
            val queue = ArrayDeque<GattOperation>()
            gatt.services.forEach { service ->
                record("BLE_GATT", "Service ${service.uuid}.", connectedAddress)
                service.characteristics.forEach { characteristic ->
                    val props = properties(characteristic.properties)
                    record(
                        "BLE_GATT",
                        "Characteristic ${characteristic.uuid}, properties=$props.",
                        connectedAddress,
                        JSONObject().put("serviceUuid", service.uuid.toString())
                            .put("characteristicUuid", characteristic.uuid.toString())
                            .put("properties", props)
                    )
                    if (characteristic.properties and BluetoothGattCharacteristic.PROPERTY_READ != 0) {
                        queue.addLast(GattOperation.Read(characteristic))
                    }
                    val canNotify = characteristic.properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY != 0
                    val canIndicate = characteristic.properties and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0
                    if (canNotify || canIndicate) {
                        val descriptor = characteristic.getDescriptor(java.util.UUID.fromString(CCCD_UUID))
                        if (descriptor != null) {
                            val value = if (canIndicate && !canNotify) {
                                BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
                            } else {
                                BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                            }
                            queue.addLast(GattOperation.Subscribe(characteristic, descriptor, value))
                        } else {
                            record("BLE_GATT", "No CCCD descriptor on ${characteristic.uuid}; subscription skipped.", connectedAddress)
                        }
                    }
                }
            }
            synchronized(lock) { operations.addAll(queue) }
            runNextOperation(gatt)
        }

        @Deprecated("Deprecated in Android 13")
        override fun onCharacteristicChanged(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic) {
            if (this@SmartwatchDiagnostics.gatt !== gatt) return
            recordCharacteristic(gatt, characteristic, characteristic.value)
        }

        override fun onCharacteristicChanged(
            gatt: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic,
            value: ByteArray
        ) {
            if (this@SmartwatchDiagnostics.gatt !== gatt) return
            recordCharacteristic(gatt, characteristic, value)
        }

        @Deprecated("Deprecated in Android 13")
        override fun onCharacteristicRead(
            gatt: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic,
            status: Int
        ) {
            if (this@SmartwatchDiagnostics.gatt !== gatt) return
            completeOperation()
            if (status == 5) connectedAddress?.let(::requestBond)
            recordCharacteristic(gatt, characteristic, characteristic.value, "BLE_READ status=$status")
            runNextOperation(gatt)
        }

        override fun onCharacteristicRead(
            gatt: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic,
            value: ByteArray,
            status: Int
        ) {
            if (this@SmartwatchDiagnostics.gatt !== gatt) return
            completeOperation()
            recordCharacteristic(gatt, characteristic, value, "BLE_READ status=$status")
            runNextOperation(gatt)
        }

        @Deprecated("Deprecated in Android 13")
        override fun onDescriptorWrite(gatt: BluetoothGatt, descriptor: BluetoothGattDescriptor, status: Int) {
            if (this@SmartwatchDiagnostics.gatt !== gatt) return
            completeOperation()
            if (status == 5) connectedAddress?.let(::requestBond)
            record("BLE_GATT", "CCCD write ${descriptor.uuid}, status=$status.", connectedAddress)
            runNextOperation(gatt)
        }

        override fun onCharacteristicWrite(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int) {
            if (this@SmartwatchDiagnostics.gatt !== gatt) return
            val write = synchronized(lock) { activeOperation as? GattOperation.Write }
            completeOperation()
            if (status == 5) connectedAddress?.let(::requestBond)
            record(
                "BLE_PROBE",
                "Write response from ${characteristic.uuid}, status=$status, payload=${write?.bytes?.let(::hex) ?: "unavailable"}.",
                connectedAddress
            )
            runNextOperation(gatt)
        }
    }

    private fun recordCharacteristic(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, value: ByteArray?, channel: String = "BLE_NOTIFY") {
        val serviceUuid = characteristic.service?.uuid?.toString() ?: "unknown"
        val payload = value?.let(::hex).orEmpty()
        val details = JSONObject()
            .put("serviceUuid", serviceUuid)
            .put("characteristicUuid", characteristic.uuid.toString())
            .put("payloadHex", payload)
        val address = runCatching { gatt.device.address }.getOrNull() ?: connectedAddress
        record(channel, "Service $serviceUuid / characteristic ${characteristic.uuid}: $payload", address, details)
        KikiTriggerService.instance?.onSmartwatchNotification(
            gatt.device.address,
            serviceUuid,
            characteristic.uuid.toString(),
            payload
        )
    }

    private fun enqueueWrite(
        gatt: BluetoothGatt,
        characteristic: BluetoothGattCharacteristic,
        bytes: ByteArray,
        writeType: Int
    ) {
        handler.post {
            synchronized(lock) {
                operations.addLast(GattOperation.Write(characteristic, bytes, writeType))
            }
            runNextOperation(gatt)
        }
    }

    private fun runNextOperation(gatt: BluetoothGatt) {
        if (this.gatt !== gatt) return
        val next = synchronized(lock) {
            if (operationActive) return
            operations.pollFirst()?.also {
                operationActive = true
                activeOperation = it
            }
        } ?: return
        val started = try {
            when (next) {
                is GattOperation.Read -> gatt.readCharacteristic(next.characteristic)
                is GattOperation.Subscribe -> {
                    if (!gatt.setCharacteristicNotification(next.characteristic, true)) {
                        record("BLE_GATT", "Could not enable local notifications for ${next.characteristic.uuid}.", connectedAddress)
                        false
                    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        gatt.writeDescriptor(next.descriptor, next.value) == BluetoothGatt.GATT_SUCCESS
                    } else {
                        @Suppress("DEPRECATION")
                        next.descriptor.value = next.value
                        @Suppress("DEPRECATION")
                        gatt.writeDescriptor(next.descriptor)
                    }
                }
                is GattOperation.Write -> {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        gatt.writeCharacteristic(next.characteristic, next.bytes, next.writeType) == BluetoothGatt.GATT_SUCCESS
                    } else {
                        @Suppress("DEPRECATION")
                        next.characteristic.writeType = next.writeType
                        @Suppress("DEPRECATION")
                        next.characteristic.value = next.bytes
                        @Suppress("DEPRECATION")
                        gatt.writeCharacteristic(next.characteristic)
                    }
                }
            }
        } catch (error: Exception) {
            record("BLE_GATT", "GATT operation failed (${error.javaClass.simpleName}).", connectedAddress)
            false
        }
        if (!started) {
            record("BLE_GATT", "Android did not queue the next GATT operation.", connectedAddress)
            completeOperation()
            handler.post { runNextOperation(gatt) }
        }
    }

    private fun completeOperation() {
        synchronized(lock) {
            operationActive = false
            activeOperation = null
        }
    }

    private fun registerReceiver(context: Context) {
        if (receiverRegistered) return
        val filter = IntentFilter().apply {
            addAction(BluetoothDevice.ACTION_ACL_CONNECTED)
            addAction(BluetoothDevice.ACTION_ACL_DISCONNECTED)
            addAction(BluetoothHeadsetActions.CONNECTION_STATE_CHANGED)
            addAction(BluetoothHeadsetActions.AUDIO_STATE_CHANGED)
            addAction(BluetoothHeadsetActions.VENDOR_SPECIFIC_EVENT)
            addAction(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED)
            addAction(BluetoothAdapter.ACTION_STATE_CHANGED)
            addAction(Intent.ACTION_VOICE_COMMAND)
            addAction(Intent.ACTION_ASSIST)
            addAction(BluetoothDevice.ACTION_BOND_STATE_CHANGED)
        }
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                val device = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
                }
                val address = runCatching { device?.address }.getOrNull()
                val name = runCatching { device?.name }.getOrNull() ?: "unknown device"
                val action = intent.action.orEmpty()
                when (action) {
                    BluetoothDevice.ACTION_ACL_CONNECTED,
                    BluetoothDevice.ACTION_ACL_DISCONNECTED ->
                        record("CLASSIC_ACL", "$action: $name (${address ?: "address unavailable"}).", address)
                    BluetoothHeadsetActions.CONNECTION_STATE_CHANGED ->
                        record("CLASSIC_HFP", "Headset connection state=${intent.getIntExtra(BluetoothProfile.EXTRA_STATE, -1)} for $name.", address)
                    BluetoothHeadsetActions.AUDIO_STATE_CHANGED ->
                        record("CLASSIC_HFP", "Headset audio state=${intent.getIntExtra(BluetoothProfile.EXTRA_STATE, -1)} for $name.", address)
                    BluetoothHeadsetActions.VENDOR_SPECIFIC_EVENT -> {
                        val command = intent.getStringExtra(BluetoothHeadsetActions.EXTRA_COMMAND)
                        val extras = intent.extras?.keySet()?.take(20)?.joinToString { key ->
                            "$key=${intent.extras?.get(key)?.toString()?.take(120)}"
                        } ?: "none"
                        record("CLASSIC_HFP_VENDOR", "Vendor command=${command ?: "unknown"} args=$extras for $name.", address)
                    }
                    AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED ->
                        record("CLASSIC_SCO", "SCO audio state=${intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, -1)}.")
                    Intent.ACTION_VOICE_COMMAND, Intent.ACTION_ASSIST ->
                        record("CLASSIC_ASSIST", "Received $action.")
                    BluetoothDevice.ACTION_BOND_STATE_CHANGED ->
                        if (intent.getIntExtra(BluetoothDevice.EXTRA_BOND_STATE, -1) == BluetoothDevice.BOND_BONDED &&
                            address != null && address == reconnectAddress
                        ) {
                            record("BLE_BOND", "Bond complete for $name; reconnecting.", address)
                            gatt?.runCatching { disconnect(); close() }
                            gatt = null
                            connectedAddress = null
                            gattConnected = false
                            handler.postDelayed({
                                if (address == reconnectAddress) {
                                    connect(context, address, autoReconnect = true, autoConnect = true)
                                }
                            }, 800L)
                        } else {
                            record("BLE_BOND", "Bond state=${intent.getIntExtra(BluetoothDevice.EXTRA_BOND_STATE, -1)} for $name.", address)
                        }
                    BluetoothAdapter.ACTION_STATE_CHANGED -> {
                        val state = intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR)
                        record("CLASSIC_BLUETOOTH", "Bluetooth adapter state=$state.")
                        val addressToReconnect = reconnectAddress
                        if (state == BluetoothAdapter.STATE_ON && addressToReconnect != null && connectedAddress == null) {
                            connect(context, addressToReconnect, autoReconnect = true, autoConnect = true)
                        }
                    }
                }
            }
        }
        try {
            ContextCompat.registerReceiver(context, receiver, filter, ContextCompat.RECEIVER_EXPORTED)
            receiverRegistered = true
            receiverRef = receiver
            record("DIAGNOSTICS", "Classic ACL/HFP/SCO/assistant and BLE bond listeners registered.")
            record("CLASSIC_CALLS", "Outgoing-call interception is not enabled: Android restricts call interception and this app does not request call-control permissions.")
        } catch (error: Exception) {
            record("DIAGNOSTICS", "Could not register Bluetooth diagnostic receivers (${error.javaClass.simpleName}).")
        }
    }

    private var receiverRef: BroadcastReceiver? = null

    private fun unregisterReceiver() {
        val context = appContext ?: return
        val receiver = receiverRef ?: return
        runCatching { context.unregisterReceiver(receiver) }
        receiverRef = null
        receiverRegistered = false
    }

    private fun scheduleReconnect(address: String) {
        if (address != reconnectAddress) return
        val delay = reconnectDelayMs
        reconnectDelayMs = (reconnectDelayMs * 2).coerceAtMost(60_000L)
        record("BLE_GATT", "Reconnect scheduled in ${delay / 1000}s.", address)
        handler.postDelayed({
            val context = appContext ?: return@postDelayed
            if (address == reconnectAddress && hasBluetoothPermission(context) && bluetoothAdapter(context)?.isEnabled == true) {
                connect(context, address, autoReconnect = true, autoConnect = true)
            }
        }, delay)
    }

    private fun savedWatchAddress(context: Context): String? {
        val profiles = GestureProfiles.all(context).filter { it.watchDeviceAddress != null }
        val selected = GestureProfiles.mode(context)
        return profiles.firstOrNull { it.id == selected }?.watchDeviceAddress
            ?: profiles.lastOrNull()?.watchDeviceAddress
    }

    private fun hasBluetoothPermission(context: Context): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED
        } else {
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        }

    private fun bluetoothAdapter(context: Context): BluetoothAdapter? =
        (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter

    @Suppress("DEPRECATION")
    private fun isLocationEnabled(context: Context): Boolean {
        val manager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return false
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                manager.isLocationEnabled
            } else {
                manager.isProviderEnabled(LocationManager.GPS_PROVIDER) ||
                    manager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun properties(value: Int): String {
        val names = mutableListOf<String>()
        if (value and BluetoothGattCharacteristic.PROPERTY_READ != 0) names += "READ"
        if (value and BluetoothGattCharacteristic.PROPERTY_WRITE != 0) names += "WRITE"
        if (value and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE != 0) names += "WRITE_NO_RESPONSE"
        if (value and BluetoothGattCharacteristic.PROPERTY_NOTIFY != 0) names += "NOTIFY"
        if (value and BluetoothGattCharacteristic.PROPERTY_INDICATE != 0) names += "INDICATE"
        return names.joinToString("|").ifBlank { "NONE" }
    }

    private fun stateName(state: Int): String = when (state) {
        BluetoothProfile.STATE_CONNECTED -> "connected"
        BluetoothProfile.STATE_CONNECTING -> "connecting"
        BluetoothProfile.STATE_DISCONNECTED -> "disconnected"
        BluetoothProfile.STATE_DISCONNECTING -> "disconnecting"
        else -> "unknown($state)"
    }

    private fun parseHex(value: String): ByteArray? {
        val normalized = value.replace(Regex("[\\s:,-]"), "")
        if (normalized.isEmpty() || normalized.length % 2 != 0 || !normalized.matches(Regex("[0-9a-fA-F]+"))) return null
        return ByteArray(normalized.length / 2) { index ->
            normalized.substring(index * 2, index * 2 + 2).toInt(16).toByte()
        }
    }

    private fun hex(bytes: ByteArray): String = bytes.joinToString(" ") { "%02X".format(it) }
}

private object BluetoothHeadsetActions {
    const val CONNECTION_STATE_CHANGED = "android.bluetooth.headset.profile.action.CONNECTION_STATE_CHANGED"
    const val AUDIO_STATE_CHANGED = "android.bluetooth.headset.profile.action.AUDIO_STATE_CHANGED"
    const val VENDOR_SPECIFIC_EVENT = "android.bluetooth.headset.action.VENDOR_SPECIFIC_HEADSET_EVENT"
    const val EXTRA_COMMAND = "android.bluetooth.headset.extra.VENDOR_SPECIFIC_HEADSET_EVENT_CMD"
}
