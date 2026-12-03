"use client";

import Link from "next/link";
import Image from "next/image";
import { usePathname, useRouter } from "next/navigation";
import { BookOpen, Flower2, Gamepad2, HeartPulse, House, Info, MapPinned, PhoneCall, PhoneOff, RefreshCw, Route, ShieldAlert, ShieldCheck, Siren, Smartphone, UserRound, Users, Volume2, X } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useLocationEligibility } from "@/hooks/useLocationEligibility";
import { getCurrentLocation } from "@/lib/platform/location";
import { CachedProfileImage } from "@/components/CachedProfileImage";
import { KikiMark } from "@/components/KikiMark";
import { NotificationBell } from "@/components/NotificationBell";
import { SafetyIntelWatcher } from "@/components/SafetyIntelWatcher";
import { primeRingtone, startRingtone } from "@/lib/ringtone";
import { SosActionButton } from "./sos/SosActionButton";
import { SosResponseScreen } from "./SosResponseScreen";
import { alertSetType } from "@/lib/sos/client";
import type { SosType } from "@/lib/sos/sosGesture";
import { enqueueSos, flushSosOutbox, removeQueuedSos, type SosRequest } from "@/lib/sos/outbox";

const links = [
  { href: "/account", label: "Home", icon: House },
  { href: "/account/devices", label: "Devices", icon: Smartphone },
  { href: "/account/profile", label: "Account", icon: UserRound },
];
const SOS_COUNTDOWN_SECONDS = 8;

const AccountMenuFeatureContext = createContext({ stoepEnabled: false, calmEnabled: false });

export function useAccountMenuFeatures() {
  return useContext(AccountMenuFeatureContext);
}

export function AccountShell({ name, children, initialDarkTheme = false, stoepEnabled = false, calmEnabled = false }: { name: string; children: React.ReactNode; initialDarkTheme?: boolean; stoepEnabled?: boolean; calmEnabled?: boolean }) {
  const pathname = usePathname(); const router = useRouter();
  const isCommunitiesPage = pathname === "/account/communities" || pathname.startsWith("/account/communities/");
  const { allowed: liveLocationAllowed } = useLocationEligibility();
  const [darkTheme, setDarkTheme] = useState(initialDarkTheme);
  const [mapUiHidden, setMapUiHidden] = useState(false);
  const [sosOpen, setSosOpen] = useState(false);
  const [sosBusy, setSosBusy] = useState(false);
  const [sosError, setSosError] = useState("");
  const [sosDeadline, setSosDeadline] = useState<number | null>(null);
  const [sosSeconds, setSosSeconds] = useState(SOS_COUNTDOWN_SECONDS);
  const [sosType, setSosType] = useState<SosType>("sos");
  const [sosTypeSource, setSosTypeSource] = useState<"tap" | "hold_slide">("tap");
  const [sosSent, setSosSent] = useState<{ id: string; type: SosType } | null>(null);
  const [sosUpgradeBusy, setSosUpgradeBusy] = useState(false);
  const [sosSentError, setSosSentError] = useState("");
  const [sosQueued, setSosQueued] = useState(false);
  const sosSending = useRef(false);
  const sosRequestId = useRef("");
  const sosDialog = useRef<HTMLElement>(null);
  const [safetyCall, setSafetyCall] = useState<"idle" | "arming" | "incoming" | "active">("idle");
  const [callSeconds, setCallSeconds] = useState(0);
  const [ringtoneUrl, setRingtoneUrl] = useState<string | null>(null);
  const ringtoneUrlRef = useRef<string | null>(null);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const desktopLinks = [
    links[0],
    links[1],
    { href: "/account/trips", label: "Trips", icon: Route },
    { href: "/account/buddies/safe-places", label: "Safe spots & reports", icon: MapPinned },
    ...(stoepEnabled ? [{ href: "/games", label: "Stoep", icon: Gamepad2 }] : []),
    ...(calmEnabled ? [{ href: "/account/calm", label: "Calm", icon: Flower2 }] : []),
    { href: "/w", label: "Journal", icon: BookOpen },
    { href: "/account/guardians", label: "Guardians", icon: ShieldCheck },
    { href: "/account/communities", label: "Communities", icon: Users },
    links[2],
  ];
  const mobileNavLinks = [
    links[0],
    { href: "/account/trips", label: "Trips", icon: Route },
    links[1],
    links[2],
  ];

  useEffect(() => { setDarkTheme(initialDarkTheme); }, [initialDarkTheme]);
  useEffect(() => {
    const updateTheme = (event: Event) => setDarkTheme((event as CustomEvent<boolean>).detail);
    window.addEventListener("kiki-account-theme-change", updateTheme);
    return () => window.removeEventListener("kiki-account-theme-change", updateTheme);
  }, []);
  useEffect(() => {
    const updateMapUi = (event: Event) => setMapUiHidden((event as CustomEvent<boolean>).detail === true);
    const openSosFromMap = () => openSos();
    window.addEventListener("kiki-map-ui-hidden", updateMapUi);
    window.addEventListener("kiki:open-sos", openSosFromMap);
    return () => {
      window.removeEventListener("kiki-map-ui-hidden", updateMapUi);
      window.removeEventListener("kiki:open-sos", openSosFromMap);
    };
  }, []);

  function openSos(type: SosType = "sos", source: "tap" | "hold_slide" = "tap") {
    sosSending.current = false;
    sosRequestId.current = crypto.randomUUID();
    setSosQueued(false);
    setSosError("");
    setSosType(type);
    setSosTypeSource(source);
    setSosSeconds(SOS_COUNTDOWN_SECONDS);
    setSosDeadline(Date.now() + SOS_COUNTDOWN_SECONDS * 1_000);
    setSosOpen(true);
  }

  function cancelSos() {
    if (sosSending.current) return;
    if (sosRequestId.current) removeQueuedSos(sosRequestId.current);
    setSosQueued(false);
    setSosDeadline(null);
    setSosOpen(false);
  }

  useEffect(() => {
    if (!sosOpen || sosDeadline === null) return;
    const timer = window.setInterval(() => {
      const seconds = Math.max(0, Math.ceil((sosDeadline - Date.now()) / 1_000));
      setSosSeconds(seconds);
      if (seconds === 0) void triggerSos();
    }, 100);
    return () => window.clearInterval(timer);
  }, [sosOpen, sosDeadline]);

  useEffect(() => {
    const flush = () => {
      void flushSosOutbox().then((delivered) => {
        const last = delivered.at(-1);
        if (!last) return;
        setSosOpen(false);
        setSosSent({ id: last.id, type: last.type === "medical" ? "medical" : "sos" });
        setSosError("");
      });
    };
    window.addEventListener("online", flush);
    if (navigator.onLine) flush();
    const retryTimer = window.setInterval(() => { if (navigator.onLine) flush(); }, 15_000);
    return () => { window.removeEventListener("online", flush); window.clearInterval(retryTimer); };
  }, []);

  useEffect(() => {
    if (!liveLocationAllowed) return;
    let active = true;
    let publishing = false;
    const publishLocation = async () => {
      if (!active || publishing || document.visibilityState !== "visible") return;
      publishing = true;
      try {
        const accessResponse = await fetch("/api/account/buddies/locations", { cache: "no-store" });
        if (!accessResponse.ok) throw new Error("Buddy location sharing settings could not be loaded.");
        const access = await accessResponse.json() as { canShareMyLocation?: boolean };
        if (!access.canShareMyLocation) return;

        const position = await getCurrentLocation({ enableHighAccuracy: true, timeout: 8_000, maximumAge: 30_000 });
        if (!active) return;
        const response = await fetch("/api/account/buddies/locations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ lat: position.lat, lng: position.lng, accuracyM: position.accuracy }),
        });
        if (!response.ok) throw new Error("Buddy location could not be shared.");
      } catch (error) {
        if (active) console.error("Buddy location publishing failed.", error);
      } finally {
        publishing = false;
      }
    };
    const refreshVisible = () => {
      if (document.visibilityState === "visible") void publishLocation();
    };
    void publishLocation();
    const timer = window.setInterval(refreshVisible, 30_000);
    window.addEventListener("focus", refreshVisible);
    document.addEventListener("visibilitychange", refreshVisible);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshVisible);
      document.removeEventListener("visibilitychange", refreshVisible);
    };
  }, [liveLocationAllowed]);

  useEffect(() => {
    const open = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; type: SosType }>).detail;
      if (detail?.id) setSosSent({ id: detail.id, type: detail.type === "medical" ? "medical" : "sos" });
    };
    window.addEventListener("kiki:open-sos-response", open);
    return () => window.removeEventListener("kiki:open-sos-response", open);
  }, []);

  useEffect(() => {
    if (!sosOpen) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    sosDialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => previousFocus?.focus();
  }, [sosOpen]);
  async function signOut() {
    await fetch("/api/verification/device/logout", { method: "POST" });
    await createClient().auth.signOut();
    router.replace("/login");
    router.refresh();
  }

  async function loadRingtone(): Promise<string | null> {
    const supabase = createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return null;
    const { data: profile } = await supabase.from("profiles").select("ringtone_path,ringtone_id").eq("id", user.id).single();
    let storagePath = profile?.ringtone_path;
    if (!storagePath && profile?.ringtone_id) {
      const { data: ringtone } = await supabase.from("ringtones").select("storage_path").eq("id", profile.ringtone_id).maybeSingle();
      storagePath = ringtone?.storage_path;
    }
    if (!storagePath) { ringtoneUrlRef.current = null; setRingtoneUrl(null); return null; }
    const { data } = await supabase.storage.from("kiki-ringtones").createSignedUrl(storagePath, 3_600);
    const signedUrl = data?.signedUrl ?? null;
    ringtoneUrlRef.current = signedUrl;
    setRingtoneUrl(signedUrl);
    return signedUrl;
  }

  useEffect(() => {
    if (safetyCall !== "arming") return;
    const timer = window.setTimeout(() => {
      setSafetyCall("incoming");
    }, 5_000);
    return () => window.clearTimeout(timer);
  }, [safetyCall]);

  useEffect(() => {
    if (safetyCall !== "incoming") return;
    const vibrate = () => navigator.vibrate?.([350, 180, 350, 1_100]);
    vibrate();
    const timer = window.setInterval(vibrate, 1_980);
    return () => {
      window.clearInterval(timer);
      navigator.vibrate?.(0);
    };
  }, [safetyCall]);

  useEffect(() => {
    void loadRingtone();
  }, []);

  useEffect(() => {
    const updateRingtone = (event: Event) => { const signedUrl = (event as CustomEvent<string | null>).detail; ringtoneUrlRef.current = signedUrl; setRingtoneUrl(signedUrl); };
    window.addEventListener("kiki-ringtone-updated", updateRingtone);
    return () => window.removeEventListener("kiki-ringtone-updated", updateRingtone);
  }, []);

  useEffect(() => {
    let active = true;
    void fetch("/api/account/profile/avatar")
      .then((response) => response.ok ? response.json() as Promise<{ url?: string | null }> : null)
      .then((avatar) => { if (active) setAvatarUrl(avatar?.url ?? null); })
      .catch(() => { if (active) setAvatarUrl(null); });
    return () => { active = false; };
  }, [pathname]);

  useEffect(() => {
    const updateAvatar = (event: Event) => setAvatarUrl((event as CustomEvent<string | null>).detail);
    window.addEventListener("kiki-profile-avatar-updated", updateAvatar);
    return () => window.removeEventListener("kiki-profile-avatar-updated", updateAvatar);
  }, []);

  useEffect(() => {
    if (safetyCall !== "incoming") return;
    return startRingtone(ringtoneUrlRef.current);
  }, [ringtoneUrl, safetyCall]);

  useEffect(() => {
    if (safetyCall !== "active") {
      setCallSeconds(0);
      return;
    }
    const timer = window.setInterval(() => setCallSeconds((current) => current + 1), 1_000);
    return () => window.clearInterval(timer);
  }, [safetyCall]);

  function location() {
    return new Promise<{ lat: number; lng: number } | null>((resolve) => {
      if (!navigator.geolocation) return resolve(null);
      navigator.geolocation.getCurrentPosition(
        ({ coords }) => resolve({ lat: coords.latitude, lng: coords.longitude }),
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 15_000, maximumAge: 0 },
      );
    });
  }

  async function triggerSos() {
    if (sosSending.current) return;
    sosSending.current = true;
    setSosDeadline(null);
    setSosBusy(true);
    setSosError("");
    let requestPayload: SosRequest | null = null;
    try {
    const position = await location();
    if (!position) {
      setSosError("Phone location is required for an SOS. Enable precise location permission, then retry.");
      return;
    }

    requestPayload = {
      request_id: sosRequestId.current || crypto.randomUUID(),
      lat: position.lat,
      lng: position.lng,
      type_code: sosType,
      type_source: sosTypeSource,
    };
    sosRequestId.current = requestPayload.request_id;
    const response = await fetch("/api/account/sos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestPayload),
    });
    const result = await response.json().catch(() => ({}));
    if (response.ok) {
      setSosQueued(false);
      setSosOpen(false);
      setSosSent({ id: result.id, type: result.type_code === "medical" ? "medical" : "sos" });
      return;
    }
    setSosError(result.error === "no_active_device" ? "Link an active Kiki device before sending an SOS." : "SOS could not be sent. Please try again or call emergency services.");
    } catch {
      const queued = requestPayload ? await enqueueSos(requestPayload) : false;
      setSosQueued(queued);
      setSosError(queued ? "Connection lost. Your alert is queued and will send when you reconnect." : "SOS delivery could not be confirmed. Please try again or call emergency services.");
    } finally {
      setSosBusy(false);
      sosSending.current = false;
    }
  }

  async function upgradeSentSos() {
    if (!sosSent || sosUpgradeBusy) return;
    setSosUpgradeBusy(true);
    setSosSentError("");
    const nextType: SosType = sosSent.type === "sos" ? "medical" : "sos";
    const result = await alertSetType(sosSent.id, nextType);
    if (result.error) setSosSentError("Couldn't update the type. Your alert is still active.");
    else setSosSent({ ...sosSent, type: nextType });
    setSosUpgradeBusy(false);
  }

  async function startSafetyCall() {
    if (safetyCall === "idle") {
      const signedUrl = await loadRingtone();
      primeRingtone(signedUrl);
      setSafetyCall("arming");
    }
  }

  useEffect(() => {
    const start = () => { void startSafetyCall(); };
    window.addEventListener("kiki:start-safety-call", start);
    return () => window.removeEventListener("kiki:start-safety-call", start);
  }, [safetyCall]);

  const callDuration = `${String(Math.floor(callSeconds / 60)).padStart(2, "0")}:${String(callSeconds % 60).padStart(2, "0")}`;
  return (
    <div
      className="account-shell min-h-screen bg-[var(--bg)] md:grid md:h-screen md:grid-cols-[260px_1fr]"
      data-theme={darkTheme ? "dark" : "light"}
      data-map-ui-hidden={mapUiHidden}
      data-header-hidden={pathname === "/account" || pathname.startsWith("/account/trips") || pathname === "/account/buddies/safe-places"}
    >
      <aside inert={sosOpen || Boolean(sosSent)} className="sidebar hidden md:flex md:h-[106%] md:min-h-0 md:flex-col">
        <div className="sidebar-head">
          <KikiMark size={100} zoom={2} />
          <span>KIKI CONNECT</span>
        </div>
        <nav className="py-2">
          {desktopLinks.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className="sidebar-link"
              aria-current={isActiveLink(pathname, link.href) ? "page" : undefined}
            >
              <NavSigil><link.icon size={17} aria-hidden="true" /></NavSigil>{link.label}
            </Link>
          ))}
        </nav>
        <SosActionButton className="account-desktop-sos btn btn-danger mx-3 mt-auto" title="Hold 2 seconds for SOS; slide right for Medical" onSelect={openSos}>
          <KikiMark size={48} zoom={2} /> Hold for SOS
        </SosActionButton>
        <button className="account-desktop-call btn mx-3 mt-2" onClick={() => void startSafetyCall()}>
          <PhoneCall size={18} /> Safety call
        </button>
        <button className="btn btn-ghost m-3 mt-2" onClick={() => void signOut()}>
          Sign out
        </button>
      </aside>

      <div inert={sosOpen || Boolean(sosSent)} className="min-w-0 pb-[76px] md:min-h-0 md:overflow-y-auto md:pb-0">
        <header className={`appbar account-mobile-appbar px-4${isCommunitiesPage ? " communities-flush-header" : ""}`}>
          <Link className="account-user-summary" href="/account/profile" title="Open profile">
            <span className="account-user-avatar"><CachedProfileImage src={avatarUrl} alt={`${name}'s profile`} fallback={name.charAt(0).toUpperCase()} /><i /></span>
            <span className="account-user-copy"><span className="account-user-name">{name}</span></span>
          </Link>
          <div className="account-header-actions">
            <div className="md:hidden"><button type="button" className="account-header-action" title="Start safety call" aria-label="Start safety call" onClick={() => void startSafetyCall()}><Volume2 size={17} /></button></div>
            {pathname !== "/account" && <NotificationBell />}
            <SafetyIntelWatcher />
            <button type="button" className="account-header-action" title="Refresh app" aria-label="Refresh app" onClick={() => window.location.reload()}>
              <RefreshCw size={17} aria-hidden="true" />
            </button>
            {isCommunitiesPage && <details className="kiki-communities-info">
              <summary className="account-header-action kiki-community-header-info" aria-label="Community information" aria-describedby="kiki-communities-info-tooltip"><Info size={18} aria-hidden="true" /></summary>
              <div id="kiki-communities-info-tooltip" className="kiki-communities-info-tooltip" role="tooltip">Share practical ideas anonymously. There’s no following, public profile, or direct messaging.</div>
            </details>}
          </div>
        </header>
        <main
          key={pathname}
          className={
            isCommunitiesPage
              ? "account-page-transition communities-page-main w-full max-w-none p-0 m-0"
              : "account-page-transition mx-auto max-w-4xl p-5 md:p-6"
          }
          style={isCommunitiesPage ? { padding: 0, margin: 0, maxWidth: "none", width: "100%" } : undefined}
        >
          <AccountMenuFeatureContext.Provider value={{ stoepEnabled, calmEnabled }}>
            {children}
          </AccountMenuFeatureContext.Provider>
        </main>
      </div>

      <nav inert={sosOpen || Boolean(sosSent)} className="account-mobile-nav fixed inset-x-0 bottom-0 z-20 flex h-[68px] border-t border-[var(--line)] bg-[var(--chrome)] md:hidden">
        {mobileNavLinks.slice(0, 2).map((link) => (
          <Link key={link.href} href={link.href} className="nav-link flex-1 flex-col justify-center gap-1 text-[11px]" aria-current={isActiveLink(pathname, link.href) ? "page" : undefined}>
            <NavSigil className={link.href === "/account/devices" ? "nav-device-sigil" : ""}>{link.href === "/account/devices" ? <Image src="/assets/devices-icon.png" alt="" width={46} height={46} aria-hidden="true" /> : <link.icon size={22} strokeWidth={2.2} aria-hidden="true" />}</NavSigil>
            <span>{link.label}</span>
          </Link>
        ))}
        <SosActionButton className="account-mobile-sos" title="Hold 2 seconds for SOS; slide right for Medical" onSelect={openSos}>
          <KikiMark size={70} zoom={2.2} />
        </SosActionButton>
        {mobileNavLinks.slice(2).map((link) => (
          <Link key={link.href} href={link.href} className="nav-link flex-1 flex-col justify-center gap-1 text-[11px]" aria-current={isActiveLink(pathname, link.href) ? "page" : undefined}>
            <NavSigil className={link.href === "/account/devices" ? "nav-device-sigil" : ""}>{link.href === "/account/devices" ? <Image src="/assets/devices-icon.png" alt="" width={46} height={46} aria-hidden="true" /> : <link.icon size={22} strokeWidth={2.2} aria-hidden="true" />}</NavSigil>
            <span>{link.label}</span>
          </Link>
        ))}
      </nav>
      {sosOpen && (
        <div className="account-sos-scrim" role="presentation">
          <section ref={sosDialog} className="account-sos-dialog" role="dialog" aria-modal="true" aria-labelledby="sos-title" aria-describedby="sos-description" onKeyDown={(event) => {
            if (event.key === "Escape") { event.preventDefault(); cancelSos(); }
            if (event.key === "Tab") {
              const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
              const first = buttons[0]; const last = buttons.at(-1);
              if (!first) { event.preventDefault(); return; }
              if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
              else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
            }
          }}>
            <span className={`account-sos-icon ${sosType === "medical" ? "is-medical" : ""}`}>{sosType === "medical" ? <HeartPulse size={40} /> : <Siren size={40} />}</span>
            <h2 id="sos-title">Emergency alert</h2>
            <p id="sos-description">Your active Kiki device and available phone location will be shared with authorised responders.</p>
            <div className="account-sos-type-switch" role="group" aria-label="Emergency type">
              <button type="button" disabled={sosBusy || sosQueued} aria-pressed={sosType === "sos"} onClick={() => setSosType("sos")}><Siren size={16} />SOS</button>
              <button type="button" disabled={sosBusy || sosQueued} aria-pressed={sosType === "medical"} onClick={() => setSosType("medical")}><HeartPulse size={16} />Medical</button>
            </div>
            <div className="account-sos-countdown" role="status" aria-live="polite"><b>{sosBusy ? <ShieldAlert size={44} /> : sosError ? "!" : sosSeconds}</b><span>{sosBusy ? `Sending ${sosType === "medical" ? "Medical emergency" : "SOS"}` : sosError ? "Delivery not confirmed" : `Sending ${sosType === "medical" ? "Medical emergency" : "SOS"} in`}</span></div>
            {sosError && <p className="account-sos-error" role="alert">{sosError}</p>}
            <div className="account-sos-actions">
              <button className="btn" disabled={sosBusy} onClick={cancelSos}><X size={17} />Cancel emergency alert</button>
              <button className="btn btn-danger" disabled={sosBusy} onClick={() => void triggerSos()}>{sosType === "medical" ? <HeartPulse size={17} /> : <Siren size={17} />}{sosBusy ? "Sending..." : sosError ? "Retry alert" : "Send immediately now"}</button>
            </div>
          </section>
        </div>
      )}
      {sosSent && <SosResponseScreen
        alertId={sosSent.id}
        type={sosSent.type}
        changingType={sosUpgradeBusy}
        typeChangeError={sosSentError}
        onClose={() => setSosSent(null)}
        onChangeType={() => void upgradeSentSos()}
      />}
      {safetyCall === "arming" && (
        <section className="safety-call-screen safety-call-arming" role="dialog" aria-modal="true" aria-label="Starting safety call">
          <div className="safety-call-caller">
            <span className="safety-call-avatar"><PhoneCall size={36} /></span>
            <p>SAFETY CALL</p>
            <h2>Connecting Kiki Care</h2>
            <span>Preparing your safety check-in</span>
          </div>
          <button className="safety-call-decline" onClick={() => setSafetyCall("idle")}><PhoneOff size={25} /><span>Cancel</span></button>
        </section>
      )}
      {safetyCall === "incoming" && (
        <section className="safety-call-screen" role="dialog" aria-modal="true" aria-label="Incoming safety call">
          <div className="safety-call-caller">
            <span className="safety-call-avatar"><PhoneCall size={36} /></span>
            <p>INCOMING CALL</p>
            <h2>Kiki Care</h2>
            <span>Safety check-in</span>
          </div>
          <div className="safety-call-actions">
            <button className="safety-call-decline" onClick={() => setSafetyCall("idle")}><PhoneOff size={25} /><span>Decline</span></button>
            <button className="safety-call-answer" onClick={() => setSafetyCall("active")}><PhoneCall size={25} /><span>Answer</span></button>
          </div>
        </section>
      )}
      {safetyCall === "active" && (
        <section className="safety-call-screen safety-call-active" role="dialog" aria-modal="true" aria-label="Safety call in progress">
          <div className="safety-call-caller">
            <span className="safety-call-avatar"><PhoneCall size={36} /></span>
            <p>KIKI CARE</p>
            <h2>{callDuration}</h2>
            <span>Connected</span>
          </div>
          <button className="safety-call-decline" onClick={() => setSafetyCall("idle")}><PhoneOff size={25} /><span>End call</span></button>
        </section>
      )}
    </div>
  );
}

function NavSigil({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <span className={`nav-sigil ${className}`.trim()}>{children}</span>;
}

function isActiveLink(pathname: string, href: string) {
  if (href === "/account") return pathname === "/account";
  if (href === "/account/trips") return pathname.startsWith("/account/trips") || pathname.startsWith("/account/buddies");
  if (href === "/account/profile") return pathname.startsWith("/account/profile") || pathname.startsWith("/account/guardians") || pathname.startsWith("/account/organisations") || pathname === "/w";
  return pathname === href || pathname.startsWith(`${href}/`);
}