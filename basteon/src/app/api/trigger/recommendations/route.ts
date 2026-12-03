import { NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { admin, noStore } from "@/lib/triggerRoute";
import { rankGestureRecommendations } from "@/lib/triggerGestures/recommend";
import type { GestureProfile } from "@/lib/kikiTrigger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Kind = z.enum(["earbuds", "wired", "car", "speaker", "watch", "ring", "other"]);
const Action = z.enum(["sos", "medical", "duress", "cancel"]);
const Sample = z.object({
  prompted: z.number().int().min(1).max(6),
  sig: z.string().max(20).regex(/^[TNPSUDHX-]*$/),
  presses: z.number().int().min(0).max(40),
  gaps: z.array(z.number().int().min(0).max(30_000)).max(39),
}).strict();
const Mapping = z.record(z.string().regex(/^[TNPSUDHX-]{1,20}$/), Action).refine(
  (mapping) => Object.keys(mapping).length <= 20 && new Set(Object.values(mapping)).size === Object.values(mapping).length,
);
const Candidate = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,40}$/),
  name: z.string().trim().min(1).max(40),
  kind: Kind,
  deviceRef: z.string().max(64).nullable(),
  gapMs: z.number().int().min(200).max(1500),
  settleMs: z.number().int().min(300).max(2500),
  mapping: Mapping,
  library: z.array(Sample).max(30),
  verifiedAt: z.number().int().positive().nullable(),
  appVersion: z.string().max(20).nullable(),
  androidSdk: z.number().int().min(1).max(1000).nullable(),
  watchTriggers: z.array(z.object({
    serviceUuid: z.string().uuid(),
    characteristicUuid: z.string().uuid(),
    payloadHex: z.string().max(200).regex(/^(?:[0-9a-fA-F]{2}(?:\s*[0-9a-fA-F]{2})*)?$/),
    matchMode: z.enum(["exact", "prefix", "any-payload-on-characteristic"]),
    action: Action,
  }).strict()).max(8),
}).strict();

const Query = z.object({
  kind: Kind,
  appVersion: z.string().max(20).optional(),
  androidSdk: z.coerce.number().int().min(1).max(1000).optional(),
});

function isMissingProfileSchema(error: { code?: unknown } | null) {
  const code = typeof error?.code === "string" ? error.code : "";
  return ["42P01", "42703", "PGRST204", "PGRST205"].includes(code);
}

export async function GET(request: Request) {
  const client = await createClient();
  const { data: { user }, error: authError } = await client.auth.getUser();
  if (authError || !user) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: noStore });

  const params = new URL(request.url).searchParams;
  const parsedQuery = Query.safeParse({
    kind: params.get("kind"),
    appVersion: params.get("appVersion") || undefined,
    androidSdk: params.get("androidSdk") || undefined,
  });
  if (!parsedQuery.success) return NextResponse.json({ error: "bad_request" }, { status: 400, headers: noStore });

  const { data, error } = await admin()
    .from("trigger_profiles")
    .select("local_id,name,kind,gap_ms,settle_ms,mapping,library,verified_at,app_version,android_sdk,watch_config")
    .eq("user_id", user.id)
    .order("updated_at", { ascending: false })
    .limit(20);
  if (error) {
    const code = isMissingProfileSchema(error) ? "profile_backup_not_ready" : "recommendations_unavailable";
    return NextResponse.json({ error: code }, { status: code === "profile_backup_not_ready" ? 503 : 500, headers: noStore });
  }

  const profiles: GestureProfile[] = [];
  for (const row of data ?? []) {
    const watchConfig = z.object({ triggers: z.array(z.unknown()).optional() }).passthrough().safeParse(row.watch_config);
    if (row.watch_config !== null && row.watch_config !== undefined && !watchConfig.success) {
      return NextResponse.json({ error: "saved_profile_invalid" }, { status: 500, headers: noStore });
    }
    const watchTriggers = watchConfig.success ? watchConfig.data.triggers ?? [] : [];
    const parsedProfile = Candidate.safeParse({
      id: row.local_id,
      name: "Saved accessory setup",
      kind: row.kind,
      deviceRef: null,
      gapMs: row.gap_ms,
      settleMs: row.settle_ms,
      mapping: row.mapping,
      library: row.library,
      verifiedAt: row.verified_at ? Date.parse(row.verified_at) : null,
      appVersion: row.app_version,
      androidSdk: row.android_sdk,
      watchTriggers,
    });
    if (!parsedProfile.success) {
      return NextResponse.json({ error: "saved_profile_invalid" }, { status: 500, headers: noStore });
    }
    profiles.push(parsedProfile.data);
  }

  const recommendations = rankGestureRecommendations(
    profiles,
    parsedQuery.data.kind,
    parsedQuery.data.appVersion,
    parsedQuery.data.androidSdk,
  );
  return NextResponse.json({
    recommendations: recommendations.map(({ profile, sameKind, sameAppVersion, sameAndroidSdk, verified }) => ({
      profile,
      sameKind,
      sameAppVersion,
      sameAndroidSdk,
      verified,
    })),
  }, { headers: noStore });
}
