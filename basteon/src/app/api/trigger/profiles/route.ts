import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { admin, noStore } from "@/lib/triggerRoute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACTIONS = ["sos", "medical", "duress", "cancel"] as const;
const TOKENS = /^[TNPSUDHX-]{1,20}$/;
const Action = z.enum(ACTIONS);
const Mapping = z.record(z.string().regex(TOKENS), Action).refine(
  (mapping) => Object.keys(mapping).length <= 20 && new Set(Object.values(mapping)).size === Object.values(mapping).length,
);
const Sample = z.object({
  prompted: z.number().int().min(1).max(6),
  sig: z.string().max(20).regex(/^[TNPSUDHX-]*$/),
  presses: z.number().int().min(0).max(40),
  gaps: z.array(z.number().int().min(0).max(30_000)).max(39),
}).strict();
const WatchTrigger = z.object({
  serviceUuid: z.string().uuid(),
  characteristicUuid: z.string().uuid(),
  payloadHex: z.string().max(200).regex(/^(?:[0-9a-fA-F]{2}(?:\s*[0-9a-fA-F]{2})*)?$/),
  matchMode: z.enum(["exact", "prefix", "any-payload-on-characteristic"]),
  action: Action,
}).strict().refine(
  (trigger) => trigger.matchMode === "any-payload-on-characteristic" || trigger.payloadHex.length > 0,
);
function watchSignalsOverlap(
  left: z.infer<typeof WatchTrigger>,
  right: z.infer<typeof WatchTrigger>,
) {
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
const Profile = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,40}$/),
  name: z.string().trim().min(1).max(40),
  kind: z.enum(["earbuds", "wired", "car", "speaker", "watch", "ring", "other"]),
  deviceRef: z.string().max(64).nullable(),
  gapMs: z.number().int().min(200).max(1500),
  settleMs: z.number().int().min(300).max(2500),
  mapping: Mapping,
  library: z.array(Sample).max(30).default([]),
  verifiedAt: z.number().int().positive().nullable(),
  appVersion: z.string().max(20).nullable().optional(),
  androidSdk: z.number().int().min(1).max(1000).nullable().optional(),
  watchDeviceAddress: z.string().regex(/^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/).nullable().optional(),
  watchDeviceName: z.string().max(80).nullable().optional(),
  watchTriggers: z.array(WatchTrigger).max(8).optional(),
  watchPressCount: z.number().int().min(1).max(6).optional(),
  watchWindowMs: z.number().int().min(500).max(10_000).optional(),
}).strict().superRefine((profile, context) => {
  const triggers = profile.watchTriggers ?? [];
  for (let firstIndex = 0; firstIndex < triggers.length; firstIndex += 1) {
    for (let secondIndex = firstIndex + 1; secondIndex < triggers.length; secondIndex += 1) {
      if (watchSignalsOverlap(triggers[firstIndex], triggers[secondIndex])) {
        context.addIssue({
          code: "custom",
          path: ["watchTriggers", secondIndex],
          message: "Each smartwatch signal must map to only one action.",
        });
      }
    }
  }
});
const ProfileId = z.string().regex(/^[A-Za-z0-9_-]{8,40}$/);
const Body = z.object({
  profiles: z.array(Profile).max(20),
  deleteProfileIds: z.array(ProfileId).max(20).optional(),
}).strict();

function profileSchemaUnavailable(error: { code?: unknown } | null) {
  const code = typeof error?.code === "string" ? error.code : "";
  return ["42P01", "42703", "PGRST204", "PGRST205"].includes(code);
}

async function authenticatedUser() {
  const client = await createClient();
  const { data: { user }, error } = await client.auth.getUser();
  return error ? null : user;
}

export async function GET() {
  const user = await authenticatedUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: noStore });

  const { data, error } = await admin()
    .from("trigger_profiles")
    .select("local_id,name,kind,device_ref,gap_ms,settle_ms,mapping,library,verified_at,app_version,android_sdk,watch_config,updated_at")
    .eq("user_id", user.id)
    .order("updated_at", { ascending: false })
    .limit(20);
  if (error) {
    const code = profileSchemaUnavailable(error) ? "profile_backup_not_ready" : "profiles_unavailable";
    const status = code === "profile_backup_not_ready" ? 503 : 500;
    return NextResponse.json({ error: code }, { status, headers: noStore });
  }

  return NextResponse.json({
    profiles: (data ?? []).map((row) => ({
      id: row.local_id,
      name: row.name,
      kind: row.kind,
      deviceRef: row.device_ref,
      gapMs: row.gap_ms,
      settleMs: row.settle_ms,
      mapping: row.mapping,
      library: row.library,
      verifiedAt: row.verified_at ? Date.parse(row.verified_at) : null,
      appVersion: row.app_version,
      androidSdk: row.android_sdk,
      watchDeviceAddress: row.watch_config?.deviceAddress ?? null,
      watchDeviceName: row.watch_config?.deviceName ?? null,
      watchTriggers: row.watch_config?.triggers ?? [],
      watchPressCount: row.watch_config?.pressCount ?? 3,
      watchWindowMs: row.watch_config?.windowMs ?? 2_000,
      updatedAt: row.updated_at,
    })),
  }, { headers: noStore });
}

export async function PUT(request: Request) {
  const user = await authenticatedUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: noStore });
  const body = await request.json().catch(() => null) as unknown;
  const parsed = Body.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "bad_request" }, { status: 400, headers: noStore });

  const db = admin();
  const { data: token, error: tokenError } = await db
    .from("trigger_tokens")
    .select("id")
    .eq("user_id", user.id)
    .eq("kind", "android_shell")
    .is("revoked_at", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (tokenError) return NextResponse.json({ error: "token_lookup_failed" }, { status: 500, headers: noStore });
  if (!token?.id) return NextResponse.json({ error: "android_trigger_not_registered" }, { status: 409, headers: noStore });

  const rows = parsed.data.profiles.map((profile) => ({
    user_id: user.id,
    token_id: token.id,
    local_id: profile.id,
    name: profile.name,
    kind: profile.kind,
    device_ref: profile.deviceRef,
    gap_ms: profile.gapMs,
    settle_ms: profile.settleMs,
    mapping: profile.mapping,
    library: profile.library,
    verified_at: profile.verifiedAt ? new Date(profile.verifiedAt).toISOString() : null,
    app_version: profile.appVersion ?? null,
    android_sdk: profile.androidSdk ?? null,
    watch_config: {
      deviceAddress: profile.watchDeviceAddress ?? null,
      deviceName: profile.watchDeviceName ?? null,
      triggers: profile.watchTriggers ?? [],
      pressCount: profile.watchPressCount ?? 3,
      windowMs: profile.watchWindowMs ?? 2_000,
    },
    updated_at: new Date().toISOString(),
  }));
  if (rows.length) {
    const { error } = await db.from("trigger_profiles").upsert(rows, { onConflict: "token_id,local_id" });
    if (error) {
      const code = profileSchemaUnavailable(error) ? "profile_backup_not_ready" : "profiles_save_failed";
      const status = code === "profile_backup_not_ready" ? 503 : 500;
      return NextResponse.json({ error: code }, { status, headers: noStore });
    }
  }
  const currentIds = new Set(parsed.data.profiles.map(({ id }) => id));
  const deleteIds = [...new Set(parsed.data.deleteProfileIds ?? [])].filter((id) => !currentIds.has(id));
  if (deleteIds.length) {
    const { error } = await db
      .from("trigger_profiles")
      .delete()
      .eq("user_id", user.id)
      .eq("token_id", token.id)
      .in("local_id", deleteIds);
    if (error) return NextResponse.json({ error: "profiles_sync_failed" }, { status: 500, headers: noStore });
  }
  return NextResponse.json({ ok: true }, { headers: noStore });
}
