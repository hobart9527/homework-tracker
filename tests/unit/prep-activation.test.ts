import { beforeEach, describe, expect, it, vi } from "vitest";

const createClientMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/supabase/server", () => ({
  createClient: createClientMock,
}));

import { PATCH } from "@/app/api/prep/settings/route";
import {
  resolveDailyMixBudget,
  resolveWeekendSectionBlockBudget,
  type PrepActivationConfig,
} from "@/lib/prep/activation";
import { assembleDailyMix, type DailyMixCandidate } from "@/lib/prep/daily-mix";

const CHILD = {
  id: "child-1",
  parent_id: "parent-1",
  prep_enabled: false,
  prep_tracks: [] as string[],
  prep_daily_minutes: 30,
  prep_weekend_minutes: null as number | null,
};

function makeClient(options: { userId: string | null; child?: typeof CHILD | null }) {
  const updateSpy = vi.fn();
  const selectSingle = vi
    .fn()
    .mockResolvedValue({ data: options.child ?? null, error: null });
  const updateSingle = vi
    .fn()
    .mockResolvedValue({ data: { id: CHILD.id }, error: null });

  const client = {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: {
          session: options.userId ? { user: { id: options.userId } } : null,
        },
      }),
    },
    from: vi.fn(() => ({
      select: () => ({ eq: () => ({ single: selectSingle }) }),
      update: (values: unknown) => {
        updateSpy(values);
        return { eq: () => ({ select: () => ({ single: updateSingle }) }) };
      },
    })),
  };
  return { client, updateSpy };
}

function patchRequest(body: unknown) {
  return new Request("http://localhost/api/prep/settings", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("prep activation settings route", () => {
  beforeEach(() => {
    createClientMock.mockReset();
  });

  it("SCEN-ACT-02: parent enables Prep and persists exactly the selected tracks", async () => {
    const { client, updateSpy } = makeClient({ userId: "parent-1", child: CHILD });
    createClientMock.mockResolvedValue(client);

    const response = await PATCH(
      patchRequest({ childId: CHILD.id, prepEnabled: true, prepTracks: ["ssat", "toefl"] })
    );

    expect(response.status).toBe(200);
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ prep_enabled: true, prep_tracks: ["ssat", "toefl"] })
    );
  });

  it("SCEN-ACT-02: rejects a track outside ssat and toefl without writing", async () => {
    const { client, updateSpy } = makeClient({ userId: "parent-1", child: CHILD });
    createClientMock.mockResolvedValue(client);

    const response = await PATCH(
      patchRequest({ childId: CHILD.id, prepEnabled: true, prepTracks: ["ssat", "ielts"] })
    );

    expect(response.status).toBe(400);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("SCEN-ACT-03: weekday target of 45 is rejected and the stored value is untouched", async () => {
    const { client, updateSpy } = makeClient({ userId: "parent-1", child: CHILD });
    createClientMock.mockResolvedValue(client);

    const response = await PATCH(
      patchRequest({ childId: CHILD.id, prepDailyMinutes: 45 })
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toMatch(/prepDailyMinutes/);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("SCEN-ACT-04: empty weekend target is accepted and yields no automatic Section Block", async () => {
    const { client, updateSpy } = makeClient({ userId: "parent-1", child: CHILD });
    createClientMock.mockResolvedValue(client);

    const response = await PATCH(
      patchRequest({ childId: CHILD.id, prepEnabled: true, prepWeekendMinutes: null })
    );

    expect(response.status).toBe(200);
    expect(updateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ prep_weekend_minutes: null })
    );

    const config: PrepActivationConfig = {
      prepEnabled: true,
      prepTracks: ["ssat"],
      prepDailyMinutes: 30,
      prepWeekendMinutes: null,
    };
    expect(resolveWeekendSectionBlockBudget(config)).toBeNull();
    expect(resolveDailyMixBudget(config)).toBe(30);
  });

  it("SCEN-ACT-07: an authenticated child cannot change their own activation", async () => {
    const { client, updateSpy } = makeClient({ userId: CHILD.id, child: CHILD });
    createClientMock.mockResolvedValue(client);

    const response = await PATCH(
      patchRequest({ childId: CHILD.id, prepEnabled: true, prepTracks: ["ssat"] })
    );

    expect(response.status).toBe(403);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("SCEN-ACT-08: a parent outside the household is rejected with no child data", async () => {
    const { client, updateSpy } = makeClient({ userId: "parent-2", child: CHILD });
    createClientMock.mockResolvedValue(client);

    const response = await PATCH(
      patchRequest({ childId: CHILD.id, prepEnabled: true })
    );
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body.settings).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("prep_enabled");
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("adversarial: an unauthenticated request cannot mutate activation", async () => {
    const { client, updateSpy } = makeClient({ userId: null, child: CHILD });
    createClientMock.mockResolvedValue(client);

    const response = await PATCH(
      patchRequest({ childId: CHILD.id, prepEnabled: true, prepTracks: ["ssat"] })
    );

    expect(response.status).toBe(401);
    expect(updateSpy).not.toHaveBeenCalled();
  });
});

describe("SCEN-ACT-09: weekday budget respected", () => {
  const candidates: DailyMixCandidate[] = [0, 1, 2, 3].map((n) => ({
    kind: "verbal",
    refId: `item-${n}`,
    estimatedMinutes: 2,
    track: "ssat",
    status: "published",
    parentId: null,
  }));

  it("stops adding items once the target is reached, allowing one final item", () => {
    const mix = assembleDailyMix({
      budgetMinutes: 5,
      dueVocab: [],
      dueMistakes: [],
      candidates,
      tracks: ["ssat"],
      householdParentId: "parent-1",
    });

    // 2+2+2 = 6: the third item crosses the 5-minute budget and is the last.
    expect(mix.items).toHaveLength(3);
    expect(mix.totalMinutes).toBe(6);
    expect(mix.totalMinutes - mix.budgetMinutes).toBeLessThanOrEqual(2);
    expect(mix.items.map((item) => item.refId)).toEqual(["item-0", "item-1", "item-2"]);
  });
});
