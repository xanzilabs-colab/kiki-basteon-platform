import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase } from "@/test/fakeSupabase";

const mocks = vi.hoisted(() => ({ admin: vi.fn(), createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mocks.admin }));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.createClient }));

import { GET } from "./route";

const storedProfile = {
  local_id: "profile-1234",
  name: "Do not return device name",
  kind: "earbuds",
  device_ref: "private-device-ref",
  gap_ms: 650,
  settle_ms: 900,
  mapping: { TTT: "sos", PP: "cancel" },
  library: [
    { prompted: 3, sig: "TTT", presses: 3, gaps: [120, 130] },
    { prompted: 2, sig: "PP", presses: 2, gaps: [140] },
  ],
  verified_at: new Date().toISOString(),
  app_version: "1.2",
  android_sdk: 35,
  watch_config: { triggers: [] },
};

describe("trigger recommendations route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createClient.mockResolvedValue({
      auth: { getUser: async () => ({ data: { user: { id: "user-1" } }, error: null }) },
    });
  });

  it("returns ranked verified patterns only from the signed-in user's account", async () => {
    const db = fakeSupabase((call) => call.table === "trigger_profiles" ? { data: [storedProfile] } : {});
    mocks.admin.mockReturnValue(db.client);

    const response = await GET(new Request("http://localhost/api/trigger/recommendations?kind=earbuds&appVersion=1.2&androidSdk=35"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(db.calls[0].filters).toContainEqual(["eq", "user_id", "user-1"]);
    expect(body.recommendations).toHaveLength(1);
    expect(body.recommendations[0]).toMatchObject({
      sameKind: true,
      verified: true,
      profile: { id: "profile-1234", deviceRef: null, name: "Saved accessory setup" },
    });
    expect(JSON.stringify(body)).not.toContain("private-device-ref");
    expect(JSON.stringify(body)).not.toContain("Do not return device name");
  });

  it("rejects unauthenticated and malformed recommendation requests", async () => {
    mocks.createClient.mockResolvedValue({
      auth: { getUser: async () => ({ data: { user: null }, error: null }) },
    });
    expect((await GET(new Request("http://localhost/api/trigger/recommendations?kind=earbuds"))).status).toBe(401);

    mocks.createClient.mockResolvedValue({
      auth: { getUser: async () => ({ data: { user: { id: "user-1" } }, error: null }) },
    });
    expect((await GET(new Request("http://localhost/api/trigger/recommendations?kind=unknown"))).status).toBe(400);
  });
});
