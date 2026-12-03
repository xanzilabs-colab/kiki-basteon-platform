import { describe, expect, it } from "vitest";
import type { GestureProfile } from "@/lib/kikiTrigger";
import { mappingForRecommendation, rankGestureRecommendations } from "./recommend";

const now = Date.UTC(2026, 11, 3);

function profile(overrides: Partial<GestureProfile> = {}): GestureProfile {
  return {
    id: "profile-1234",
    name: "Saved setup",
    kind: "earbuds",
    deviceRef: null,
    gapMs: 650,
    settleMs: 900,
    mapping: { TTT: "sos", PP: "cancel" },
    library: [
      { prompted: 3, sig: "TTT", presses: 3, gaps: [120, 130] },
      { prompted: 2, sig: "PP", presses: 2, gaps: [140] },
    ],
    verifiedAt: now - 1_000,
    appVersion: "1.2",
    androidSdk: 35,
    ...overrides,
  };
}

describe("gesture calibration recommendations", () => {
  it("ranks a recent verified profile for the same accessory type first", () => {
    const sameKind = profile({ id: "same-kind-123", kind: "earbuds" });
    const otherKind = profile({ id: "other-kind-123", kind: "watch" });

    expect(rankGestureRecommendations([otherKind, sameKind], "earbuds", "1.2", 35, now)[0].profile.id)
      .toBe("same-kind-123");
  });

  it("excludes stale, incomplete, and BLE-only profiles", () => {
    const recommendations = rankGestureRecommendations([
      profile({ id: "stale-profile-123", verifiedAt: now - 91 * 24 * 60 * 60 * 1000 }),
      profile({ id: "incomplete-profile-123", mapping: { TTT: "sos" } }),
      profile({ id: "ble-profile-123", watchTriggers: [{
        serviceUuid: "0000180d-0000-1000-8000-00805f9b34fb",
        characteristicUuid: "00002a37-0000-1000-8000-00805f9b34fb",
        payloadHex: "01",
        matchMode: "exact",
        action: "sos",
      }] }),
    ], "earbuds", "1.2", 35, now);

    expect(recommendations).toEqual([]);
  });

  it("keeps complete unverified profiles as lower-priority retries", () => {
    const recommendations = rankGestureRecommendations([
      profile({
        id: "unverified-profile-123",
        verifiedAt: null,
        mapping: { NNN: "sos", P: "cancel" },
        library: [
          { prompted: 3, sig: "NNN", presses: 3, gaps: [120, 130] },
          { prompted: 1, sig: "P", presses: 1, gaps: [] },
        ],
      }),
      profile({ id: "verified-profile-123" }),
    ], "earbuds", "1.2", 35, now);

    expect(recommendations.map(({ profile: item }) => item.id)).toEqual([
      "verified-profile-123",
      "unverified-profile-123",
    ]);
  });

  it("deduplicates equivalent mappings and reverses the action mapping for the wizard", () => {
    const recommendations = rankGestureRecommendations([
      profile({ id: "first-profile-123" }),
      profile({ id: "duplicate-profile-123", verifiedAt: now - 2_000 }),
    ], "earbuds", "1.2", 35, now);

    expect(recommendations).toHaveLength(1);
    expect(mappingForRecommendation(recommendations[0].profile.mapping)).toEqual({
      sos: "TTT",
      cancel: "PP",
    });
  });
});
