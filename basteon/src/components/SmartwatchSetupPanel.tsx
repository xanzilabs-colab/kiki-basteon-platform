"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bluetooth, Check, Clipboard, Download, Radio, RefreshCw, Watch, X } from "lucide-react";
import { KikiTrigger, type GestureProfile, type SmartwatchService, type SmartwatchScanResult, type WatchDiagnosticEvent, type WatchTrigger } from "@/lib/kikiTrigger";
import styles from "./SmartwatchSetupPanel.module.css";

type Action = WatchTrigger["action"];
type LearnedSignal = WatchTrigger & { count: number };

const ACTIONS: { id: Action; label: string }[] = [
  { id: "sos", label: "SOS" },
  { id: "cancel", label: "Cancel countdown" },
  { id: "medical", label: "Medical alert" },
  { id: "duress", label: "Discreet SOS" },
];

function logText(entries: WatchDiagnosticEvent[]) {
  return entries.map((entry) => {
    const item = entry.entry ?? entry;
    return `${item.at ?? "time unavailable"} [${item.channel ?? "EVENT"}] ${item.message ?? JSON.stringify(item)}`;
  }).join("\n");
}

function keyFor(serviceUuid: string, characteristicUuid: string, payloadHex: string) {
  return `${serviceUuid.toLowerCase()}|${characteristicUuid.toLowerCase()}|${payloadHex.replace(/\s+/g, "").toUpperCase()}`;
}

function signalsOverlap(left: WatchTrigger, right: WatchTrigger) {
  if (
    left.serviceUuid.toLowerCase() !== right.serviceUuid.toLowerCase() ||
    left.characteristicUuid.toLowerCase() !== right.characteristicUuid.toLowerCase()
  ) return false;
  if (left.matchMode === "any-payload-on-characteristic" || right.matchMode === "any-payload-on-characteristic") return true;
  const leftPayload = left.payloadHex.replace(/\s+/g, "").toUpperCase();
  const rightPayload = right.payloadHex.replace(/\s+/g, "").toUpperCase();
  if (left.matchMode === "prefix" && right.matchMode === "prefix") {
    return leftPayload.startsWith(rightPayload) || rightPayload.startsWith(leftPayload);
  }
  if (left.matchMode === "prefix") return rightPayload.startsWith(leftPayload);
  if (right.matchMode === "prefix") return leftPayload.startsWith(rightPayload);
  return leftPayload === rightPayload;
}

export default function SmartwatchSetupPanel({
  practice,
  status,
  profiles,
  onSave,
  onVerify,
  onDelete,
}: {
  practice: boolean;
  status: { appVersion?: string | null; androidSdk?: number };
  profiles: GestureProfile[];
  onSave: (profile: GestureProfile) => Promise<void>;
  onVerify: (id: string) => Promise<void>;
  onDelete: (profile: GestureProfile) => Promise<void>;
}) {
  const [devices, setDevices] = useState<SmartwatchScanResult[]>([]);
  const [services, setServices] = useState<SmartwatchService[]>([]);
  const [connected, setConnected] = useState(false);
  const [connectedAddress, setConnectedAddress] = useState("");
  const [entries, setEntries] = useState<WatchDiagnosticEvent[]>([]);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [profileId, setProfileId] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [pressCount, setPressCount] = useState(3);
  const [windowMs, setWindowMs] = useState(2_000);
  const [learnAction, setLearnAction] = useState<Action | null>(null);
  const [learning, setLearning] = useState(false);
  const [learned, setLearned] = useState<Partial<Record<Action, LearnedSignal>>>({});
  const [testingAction, setTestingAction] = useState<Action | null>(null);
  const [testedActions, setTestedActions] = useState<Action[]>([]);
  const [probeCharacteristic, setProbeCharacteristic] = useState("");
  const [probePayload, setProbePayload] = useState("");
  const [probeWithResponse, setProbeWithResponse] = useState(true);
  const learnEvents = useRef<WatchDiagnosticEvent[]>([]);
  const learnTimer = useRef<number | null>(null);
  const learnActionRef = useRef<Action | null>(null);
  const testingActionRef = useRef<Action | null>(null);
  const verifyTimer = useRef<number | null>(null);
  const scanTimer = useRef<number | null>(null);

  const watchProfiles = useMemo(() => profiles.filter((profile) => profile.watchDeviceAddress), [profiles]);
  const writableCharacteristics = useMemo(
    () => services.flatMap((service) => service.characteristics
      .filter((characteristic) =>
        characteristic.properties.includes("WRITE") || characteristic.properties.includes("WRITE_NO_RESPONSE")
      )
      .map((characteristic) => ({ serviceUuid: service.uuid, ...characteristic }))),
    [services],
  );
  const selectedWritable = writableCharacteristics.find((item) =>
    `${item.serviceUuid}|${item.uuid}` === probeCharacteristic
  );

  const refresh = useCallback(async () => {
    try {
      const [{ entries: latest }, { devices: scanResults }, serviceState] = await Promise.all([
        KikiTrigger.getSmartwatchLog(),
        KikiTrigger.getSmartwatchDevices(),
        KikiTrigger.getSmartwatchServices(),
      ]);
      setEntries(latest);
      setDevices(scanResults);
      setConnected(serviceState.connected);
      setConnectedAddress(serviceState.address ?? "");
      setServices(serviceState.services);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not read smartwatch diagnostics.");
    }
  }, []);

  useEffect(() => {
    if (!connectedAddress) return;
    const saved = watchProfiles.find((profile) =>
      profile.watchDeviceAddress?.toUpperCase() === connectedAddress.toUpperCase()
    );
    setProfileId(saved?.id ?? "");
    setDeviceName(saved?.watchDeviceName ?? "");
    setPressCount(saved?.watchPressCount ?? 3);
    setWindowMs(saved?.watchWindowMs ?? 2_000);
    setLearned(Object.fromEntries((saved?.watchTriggers ?? []).map((trigger) => [
      trigger.action,
      {
        action: trigger.action,
        serviceUuid: trigger.serviceUuid,
        characteristicUuid: trigger.characteristicUuid,
        payloadHex: trigger.payloadHex,
        count: saved?.watchPressCount ?? 3,
      },
    ])));
    setTestedActions([]);
  }, [connectedAddress, watchProfiles]);

  useEffect(() => {
    if (!practice) return;
    let active = true;
    void KikiTrigger.startWatchDiagnostics()
      .then(({ log }) => { if (active) setEntries(log); })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "Could not start smartwatch diagnostics."));
    void refresh();
    const subscription = KikiTrigger.addListener("watchDiagnostic", (event) => {
      const item = event.entry ?? event;
      if (!active) return;
      setEntries((previous) => [...previous, item].slice(-500));
      if (!learnActionRef.current || item.channel !== "BLE_NOTIFY" || !item.details) return;
      const serviceUuid = String(item.details.serviceUuid ?? "");
      const characteristicUuid = String(item.details.characteristicUuid ?? "");
      const payloadHex = String(item.details.payloadHex ?? "");
      if (!serviceUuid || !characteristicUuid || !payloadHex) return;
      learnEvents.current.push({
        ...item,
        details: { serviceUuid, characteristicUuid, payloadHex },
      });
    });
    const triggerSubscription = KikiTrigger.addListener("event", (event) => {
      if (event.type !== "watchDetected" || !event.action) return;
      const action = ACTIONS.find(({ id }) => id === event.action)?.id;
      if (!action) return;
      if (testingActionRef.current !== action) return;
      testingActionRef.current = null;
      if (verifyTimer.current !== null) window.clearTimeout(verifyTimer.current);
      verifyTimer.current = null;
      setTestingAction(null);
      setTestedActions((previous) => previous.includes(action) ? previous : [...previous, action]);
      setMessage(`Practice check passed for ${ACTIONS.find((item) => item.id === action)?.label}. No alert was sent.`);
    });
    const timer = window.setInterval(() => { void refresh(); }, 1_000);
    return () => {
      active = false;
      window.clearInterval(timer);
      if (learnTimer.current !== null) window.clearTimeout(learnTimer.current);
      if (verifyTimer.current !== null) window.clearTimeout(verifyTimer.current);
      if (scanTimer.current !== null) window.clearTimeout(scanTimer.current);
      setScanning(false);
      learnActionRef.current = null;
      testingActionRef.current = null;
      void subscription.then((handle) => handle.remove());
      void triggerSubscription.then((handle) => handle.remove());
      void KikiTrigger.stopWatchDiagnostics();
    };
  }, [practice, refresh]);

  async function scan() {
    setError("");
    setMessage("");
    setScanning(true);
    try {
      const permission = await KikiTrigger.requestBluetooth();
      if (!permission.granted) throw new Error("Bluetooth permission is needed to scan. Enable it in Android app settings and try again.");
      await KikiTrigger.scanSmartwatches();
      setMessage("Scanning for BLE watches for 15 seconds. Keep the watch awake and HryFine disconnected.");
      if (scanTimer.current !== null) window.clearTimeout(scanTimer.current);
      scanTimer.current = window.setTimeout(() => {
        scanTimer.current = null;
        setScanning(false);
      }, 15_000);
    } catch (cause) {
      setScanning(false);
      setError(cause instanceof Error ? cause.message : "Could not scan for smartwatches.");
    }
  }

  async function connect(device: SmartwatchScanResult) {
    setError("");
    setMessage("");
    try {
      await KikiTrigger.connectSmartwatch({ address: device.address });
      setDeviceName(device.name);
      setConnectedAddress(device.address);
      setMessage(`Connecting to ${device.name}. Service discovery can take a few seconds.`);
      window.setTimeout(() => { void refresh(); }, 1_500);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not connect to that watch.");
    }
  }

  async function startLearning(action: Action) {
    if (!practice) {
      setError("Start Practice first. Learning never sends a real alert.");
      return;
    }
    if (!connected || !connectedAddress) {
      setError("Connect to the watch before learning a signal.");
      return;
    }
    setError("");
    setMessage(`Now tap the watch feature for ${ACTIONS.find((item) => item.id === action)?.label} repeatedly for 10 seconds.`);
    learnEvents.current = [];
    learnActionRef.current = action;
    setLearnAction(action);
    setLearning(true);
    if (learnTimer.current !== null) window.clearTimeout(learnTimer.current);
    learnTimer.current = window.setTimeout(() => {
      learnTimer.current = null;
      learnActionRef.current = null;
      setLearning(false);
      const counts = new Map<string, { serviceUuid: string; characteristicUuid: string; payloadHex: string; count: number }>();
      learnEvents.current.forEach((event) => {
        const details = event.details ?? {};
        const serviceUuid = String(details.serviceUuid ?? "");
        const characteristicUuid = String(details.characteristicUuid ?? "");
        const payloadHex = String(details.payloadHex ?? "");
        const key = keyFor(serviceUuid, characteristicUuid, payloadHex);
        const existing = counts.get(key);
        if (existing) existing.count += 1;
        else counts.set(key, { serviceUuid, characteristicUuid, payloadHex, count: 1 });
      });
      const best = [...counts.values()].sort((a, b) => b.count - a.count)[0];
      const actionToSave = learnAction;
      setLearnAction(null);
      if (!best || !actionToSave) {
        setMessage("No BLE notification was captured. Try another watch screen or check the log for other channels.");
        return;
      }
      if (best.count < pressCount) {
        setError(`Captured this BLE value ${best.count} time(s), fewer than the configured ${pressCount}. Repeat the watch action ${pressCount} times, then learn it again.`);
        return;
      }
      setLearned((previous) => ({
        ...previous,
        [actionToSave]: { ...best, action: actionToSave, matchMode: "exact" },
      }));
      setTestedActions([]);
      setMessage(`Learned ${ACTIONS.find((item) => item.id === actionToSave)?.label}: repeated ${best.count} times on characteristic ${best.characteristicUuid}.`);
    }, 10_000);
  }

  async function saveProfile() {
    const address = connectedAddress || watchProfiles.find((profile) => profile.id === profileId)?.watchDeviceAddress || "";
    if (!address) {
      setError("Connect to a watch before saving its profile.");
      return;
    }
    const existing = profiles.find((profile) => profile.id === profileId);
    const triggers = Object.values(learned).filter((value): value is LearnedSignal => Boolean(value));
    if (triggers.length === 0) {
      setError("Learn at least one watch signal before saving.");
      return;
    }
    const ambiguousSignals = triggers.some((trigger, index) =>
      triggers.slice(index + 1).some((other) => signalsOverlap(trigger, other))
    );
    if (ambiguousSignals) {
      setError("SOS and Cancel must use different watch signals.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const idToSave = profileId || existing?.id || globalThis.crypto?.randomUUID?.() || `watch-${Date.now()}`;
      setProfileId(idToSave);
      await onSave({
        id: idToSave,
        name: deviceName.trim() || existing?.watchDeviceName || "Smartwatch",
        kind: "watch",
        deviceRef: existing?.deviceRef ?? null,
        gapMs: 650,
        settleMs: 900,
        mapping: {},
        library: [],
        verifiedAt: null,
        appVersion: status.appVersion ?? null,
        androidSdk: status.androidSdk ?? null,
        watchDeviceAddress: address,
        watchDeviceName: deviceName.trim() || existing?.watchDeviceName || "Smartwatch",
        watchTriggers: triggers.map(({ action, serviceUuid, characteristicUuid, payloadHex, matchMode }) => ({
          action,
          serviceUuid,
          characteristicUuid,
          payloadHex,
          matchMode,
        })),
        watchPressCount: pressCount,
        watchWindowMs: windowMs,
      });
      setTestedActions([]);
      setMessage("Saved on this phone. Run both SOS and Cancel checks in Practice before live alerts can use this profile.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the smartwatch profile.");
    } finally {
      setBusy(false);
    }
  }

  function startVerification(action: Action) {
    if (!practice || !profileId || !learned[action]) {
      setError("Save the learned watch signals first, then verify each action in Practice.");
      return;
    }
    if (verifyTimer.current !== null) window.clearTimeout(verifyTimer.current);
    testingActionRef.current = action;
    setTestingAction(action);
    setError("");
    setMessage(`Now trigger ${ACTIONS.find((item) => item.id === action)?.label} ${pressCount} times within ${windowMs / 1000}s. Practice cannot send an alert.`);
    verifyTimer.current = window.setTimeout(() => {
      verifyTimer.current = null;
      testingActionRef.current = null;
      setTestingAction(null);
      setError(`No complete ${action} pattern arrived. Try again while the watch is connected.`);
    }, 10_000);
  }

  async function finalizeWatchVerification() {
    const required: Action[] = ["sos", "cancel"];
    if (!required.every((action) => testedActions.includes(action)) || !profileId) return;
    setBusy(true);
    try {
      await onVerify(profileId);
      setMessage("Smartwatch SOS and Cancel patterns verified on this phone.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The watch checks passed, but verification could not be saved.");
    } finally {
      setBusy(false);
    }
  }

  async function copyLog() {
    try {
      await navigator.clipboard.writeText(logText(entries));
      setMessage("Smartwatch diagnostics copied to clipboard.");
    } catch {
      setError("Clipboard access was denied. Use Share / Export instead.");
    }
  }

  async function shareLog() {
    const text = logText(entries);
    if (navigator.share) {
      try {
        await navigator.share({ title: "Smartwatch diagnostics", text });
        return;
      } catch (cause) {
        if (cause instanceof DOMException && cause.name === "AbortError") return;
      }
    }
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `smartwatch-diagnostics-${new Date().toISOString().replaceAll(":", "-")}.txt`;
    link.click();
    URL.revokeObjectURL(url);
  }

  async function probe() {
    if (!selectedWritable) return;
    setError("");
    try {
      await KikiTrigger.probeSmartwatch({
        serviceUuid: selectedWritable.serviceUuid,
        characteristicUuid: selectedWritable.uuid,
        payloadHex: probePayload,
        withResponse: probeWithResponse,
      });
      setMessage("Probe write queued. Watch for a write response or notification in the log.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Probe could not be queued.");
    }
  }

  async function clearLog() {
    try {
      await KikiTrigger.clearSmartwatchLog();
      setEntries([]);
      setMessage("Diagnostic log cleared.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not clear smartwatch diagnostics.");
    }
  }

  async function disconnect() {
    try {
      await KikiTrigger.disconnectSmartwatch();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not disconnect from the smartwatch.");
    }
  }

  async function requestBackgroundConnection() {
    try {
      await KikiTrigger.requestBatteryExemption();
      setMessage("Battery optimization settings opened. Allow Kiki to run unrestricted in the background.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open battery optimization settings.");
    }
  }

  async function openAppSettings() {
    try {
      await KikiTrigger.openAppSettings();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open Android app settings.");
    }
  }

  async function openBluetoothSettings() {
    try {
      await KikiTrigger.openBluetoothSettings();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open Bluetooth settings.");
    }
  }

  return (
    <section className={styles.panel} aria-labelledby="smartwatch-heading">
      <header className={styles.header}>
        <div className={styles.icon}><Watch size={19} /></div>
        <div><h2 id="smartwatch-heading">Smartwatch setup & diagnostics</h2><p>Classic button signals and BLE watch features, observed separately.</p></div>
      </header>
      <div className={styles.channelGrid}>
        <div className={styles.channel}>
          <div><Bluetooth size={16} /><b>Classic · music / voice / calls</b></div>
          <span>{practice ? "Listening in Practice" : "Start Practice to listen"}</span>
          <small>Media keys, headset/SCO, assistant and ACL events are recorded when Android delivers them. Use the existing gesture calibration for media keys; Android may not expose their source MAC. Calls are not intercepted, and HFP/SCO events are diagnostic only.</small>
        </div>
        <div className={styles.channel}>
          <div><Radio size={16} /><b>BLE · Find Phone / Camera</b></div>
          <span>{connected ? `Connected · ${connectedAddress}` : "Not connected"}</span>
          <small>Scanning and GATT learning require Bluetooth permissions. Keep HryFine disconnected while scanning.</small>
        </div>
      </div>

      <div className={styles.actions}>
        <button type="button" disabled={!practice || scanning} onClick={() => void scan()}><RefreshCw size={15} />{scanning ? "Scanning…" : "Scan for BLE watches"}</button>
        {connected && <button type="button" onClick={() => void disconnect()}><X size={15} />Disconnect</button>}
        <button type="button" onClick={() => void requestBackgroundConnection()}>Allow background connection</button>
      </div>
      <p className={styles.note}>For auto-reconnect while the app is closed, allow unrestricted battery use. You can also use Android app settings to restore Bluetooth permissions if scanning is denied.</p>
      <button type="button" onClick={() => void openBluetoothSettings()}>Open Bluetooth settings</button>
      <button type="button" onClick={() => void openAppSettings()}>Open Android app settings</button>
      {devices.length > 0 && <div className={styles.deviceList} aria-label="BLE scan results">
        {devices.map((device) => <div className={styles.deviceRow} key={device.address}>
          <span><b>{device.name}</b><small>{device.address} · RSSI {device.rssi} dBm</small></span>
          <button type="button" disabled={!practice || connected} onClick={() => void connect(device)}>{connectedAddress === device.address && connected ? "Connected" : "Connect"}</button>
        </div>)}
      </div>}

      {connected && <div className={styles.learn}>
        <h3>Learn watch actions</h3>
        <p>For each action, tap the corresponding watch feature at least {pressCount} times within {windowMs / 1000}s. Only captured, repeatable notifications are offered as a mapping.</p>
        <label className={styles.field}>Trigger pattern
          <span className={styles.pattern}>
            <select value={pressCount} onChange={(event) => setPressCount(Number(event.target.value))}>
              {[1, 2, 3, 4, 5, 6].map((count) => <option key={count} value={count}>{count} signals</option>)}
            </select>
            <select value={windowMs} onChange={(event) => setWindowMs(Number(event.target.value))}>
              {[1000, 1500, 2000, 3000, 5000, 10000].map((duration) => <option key={duration} value={duration}>{duration / 1000}s window</option>)}
            </select>
          </span>
        </label>
        <div className={styles.actions}>
          {ACTIONS.map(({ id: action, label }) => <button key={action} type="button" disabled={!practice || learning} onClick={() => void startLearning(action)}>
            {learned[action] ? <Check size={15} /> : <Radio size={15} />}{learning && learnAction === action ? "Listening 10s…" : learned[action] ? `${label} learned (${learned[action]?.count})` : `Learn ${label}`}
          </button>)}
        </div>
        {Object.values(learned).map((signal) => signal && <div className={styles.learnedRow} key={signal.action}>
          <p className={styles.learned}>{ACTIONS.find(({ id }) => id === signal.action)?.label}: {signal.serviceUuid} / {signal.characteristicUuid} · {signal.payloadHex || "(any payload)"}</p>
          <label className={styles.field}>Match mode
            <select value={signal.matchMode} onChange={(event) => {
              const matchMode = event.target.value as WatchTrigger["matchMode"];
              setLearned((previous) => ({
                ...previous,
                [signal.action]: { ...signal, matchMode },
              }));
            }}>
              <option value="exact">Exact payload</option>
              <option value="prefix">Payload prefix</option>
              <option value="any-payload-on-characteristic">Any payload on this characteristic</option>
            </select>
          </label>
        </div>)}
        <button className={styles.save} type="button" disabled={!practice || busy || Object.keys(learned).length === 0} onClick={() => void saveProfile()}>{busy ? "Saving…" : "Save smartwatch profile"}</button>
        {profileId && learned.sos && learned.cancel && <div className={styles.verify}>
          <h3>Safety check · Practice only</h3>
          <p>Verify each pattern before this profile can enable live alerts. No alert is sent in Practice.</p>
          <div className={styles.actions}>
            {(["sos", "cancel"] as const).map((action) => <button key={action} type="button" disabled={!practice || busy || learning} onClick={() => startVerification(action)}>
              {testedActions.includes(action) ? <Check size={15} /> : <Radio size={15} />}
              {testingAction === action ? "Waiting 10s…" : testedActions.includes(action) ? `${action} passed` : `Test ${action}`}
            </button>)}
          </div>
          {testedActions.includes("sos") && testedActions.includes("cancel") &&
            <button className={styles.save} type="button" disabled={busy} onClick={() => void finalizeWatchVerification()}>{busy ? "Verifying…" : "Save safety verification"}</button>}
        </div>}
      </div>}
      {watchProfiles.map((profile) => <div className={styles.saved} key={profile.id}>
        <span><b>{profile.watchDeviceName || profile.name}</b><small>{profile.watchDeviceAddress} · {profile.watchTriggers?.map((trigger) => trigger.action).join(", ")}</small></span>
        <button type="button" onClick={() => void onDelete(profile)}>Reset</button>
      </div>)}

      {connected && <details className={styles.services}>
        <summary>Discovered GATT services and characteristics ({services.length})</summary>
        {services.map((service) => <div className={styles.service} key={service.uuid}>
          <b>{service.uuid}</b>
          {service.characteristics.map((characteristic) => <small key={characteristic.uuid}>{characteristic.uuid} · {characteristic.properties}</small>)}
        </div>)}
        {writableCharacteristics.length > 0 && <div className={styles.probe}>
          <h3>Manual probe · advanced</h3>
          <p>Only write a payload supplied by your watch vendor or one you are deliberately testing. No vendor command is assumed.</p>
          <label className={styles.field}>Writable characteristic
            <select value={probeCharacteristic} onChange={(event) => setProbeCharacteristic(event.target.value)}>
              <option value="">Choose characteristic</option>
              {writableCharacteristics.map((item) => <option key={`${item.serviceUuid}|${item.uuid}`} value={`${item.serviceUuid}|${item.uuid}`}>{item.serviceUuid} / {item.uuid} · {item.properties}</option>)}
            </select>
          </label>
          <label className={styles.field}>Payload hex
            <input value={probePayload} onChange={(event) => setProbePayload(event.target.value)} placeholder="e.g. 01 02 FF" />
          </label>
          <label className={styles.check}><input type="checkbox" checked={probeWithResponse} onChange={(event) => setProbeWithResponse(event.target.checked)} />Write with response</label>
          <button type="button" disabled={!practice || !selectedWritable || !probePayload.trim()} onClick={() => void probe()}>Write probe</button>
        </div>}
      </details>}

      {(message || error) && <p className={error ? styles.error : styles.message} role={error ? "alert" : "status"}>{error || message}</p>}
      <div className={styles.logHeading}>
        <div><h3>Live event log</h3><span>{entries.length} events · most recent at bottom</span></div>
        <div className={styles.logButtons}>
          <button type="button" onClick={() => void copyLog()}><Clipboard size={14} />Copy</button>
          <button type="button" onClick={() => void shareLog()}><Download size={14} />Share / Export</button>
          <button type="button" onClick={() => void clearLog()}>Clear</button>
        </div>
      </div>
      <div className={styles.log} role="log" aria-live="polite" aria-label="Smartwatch diagnostic events">
        {entries.length === 0 ? <p>No events yet. Start Practice, then run a scan or try a watch feature.</p> : entries.map((entry, index) => {
          const item = entry.entry ?? entry;
          return <div className={styles.logEntry} key={`${item.at}-${index}`}>
            <time>{item.at}</time><b>{item.channel ?? "EVENT"}</b><span>{item.message ?? JSON.stringify(item)}</span>
          </div>;
        })}
      </div>
    </section>
  );
}
