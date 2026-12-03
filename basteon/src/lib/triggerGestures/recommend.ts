import type { GestureProfile } from "@/lib/kikiTrigger";
import type { Action } from "./analyze";

const MAX_PROFILE_AGE_MS = 90 * 24 * 60 * 60 * 1000;

export interface GestureRecommendation {
  profile: GestureProfile;
  sameKind: boolean;
  sameAppVersion: boolean;
  sameAndroidSdk: boolean;
  verified: boolean;
}

function isUsable(profile: GestureProfile, now: number) {
  const verifiedAt = profile.verifiedAt;
  if (
    (verifiedAt !== null && (verifiedAt > now || now - verifiedAt > MAX_PROFILE_AGE_MS)) ||
    profile.watchTriggers?.length
  ) return false;

  const assignments = Object.entries(profile.mapping);
  const actions = new Set(assignments.map(([, action]) => action));
  if (!actions.has("sos") || !actions.has("cancel") || assignments.length < 2) return false;
  if (new Set(assignments.map(([signature]) => signature)).size !== assignments.length) return false;

  const captured = new Set(profile.library.map(({ sig }) => sig).filter(Boolean));
  return assignments.every(([signature]) => captured.has(signature));
}

function score(
  recommendation: GestureRecommendation,
  now: number,
) {
  const { profile, sameKind, sameAppVersion, sameAndroidSdk } = recommendation;
  const ageDays = Math.max(0, (now - (profile.verifiedAt ?? 0)) / (24 * 60 * 60 * 1000));
  const actionSamples = new Set(Object.keys(profile.mapping)).size;
  return (sameKind ? 100 : 0)
    + (recommendation.verified ? 40 : 0)
    + (sameAppVersion ? 20 : 0)
    + (sameAndroidSdk ? 15 : 0)
    + Math.max(0, 10 - ageDays / 9)
    + Math.min(actionSamples, 4)
    + Math.min(profile.library.length, 6);
}

export function rankGestureRecommendations(
  profiles: GestureProfile[],
  kind: GestureProfile["kind"],
  appVersion: string | null | undefined,
  androidSdk: number | undefined,
  now = Date.now(),
): GestureRecommendation[] {
  const unique = new Map<string, GestureRecommendation>();
  for (const profile of profiles) {
    if (!isUsable(profile, now)) continue;
    const recommendation: GestureRecommendation = {
      profile,
      sameKind: profile.kind === kind,
      sameAppVersion: Boolean(appVersion && profile.appVersion === appVersion),
      sameAndroidSdk: Boolean(androidSdk && profile.androidSdk === androidSdk),
      verified: profile.verifiedAt !== null,
    };
    const signature = `${profile.kind}:${Object.entries(profile.mapping).sort(([a], [b]) => a.localeCompare(b)).map(([key, action]) => `${key}=${action}`).join(",")}`;
    const current = unique.get(signature);
    if (!current || score(recommendation, now) > score(current, now)) unique.set(signature, recommendation);
  }
  return [...unique.values()]
    .sort((left, right) => score(right, now) - score(left, now))
    .slice(0, 3);
}

export function mappingForRecommendation(
  mapping: GestureProfile["mapping"],
): Partial<Record<Action, string>> {
  const result: Partial<Record<Action, string>> = {};
  for (const [signature, action] of Object.entries(mapping)) {
    if (action === "sos" || action === "medical" || action === "duress" || action === "cancel") {
      result[action] = signature;
    }
  }
  return result;
}
