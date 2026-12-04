import { NextResponse } from "next/server";
import { createClient, createServiceRoleClient } from "@/lib/supabase/server";
import {
  QuantitativeGenerationError,
  generateQuantitativeBatch,
  isQuantitativeDifficulty,
  isQuantitativeDomain,
  type GeneratedQuantitativeItem,
  type QuantitativeDifficulty,
  type QuantitativeDomain,
} from "@/lib/prep/quantitative";
import { QUANTITATIVE_DOMAINS } from "@/lib/prep/quantitative/types";

/**
 * POST /api/prep/quantitative
 *
 * Serves generated SSAT Quantitative drills to an eligible child (Prep
 * enabled and the `ssat` track) or to an owning parent. Identity comes from
 * `getUser()`, never from the session cookie's stored id; the trusted
 * service-role client persists each item and returns only safe fields. The
 * answer key and explanation never cross this boundary before grading.
 *
 * Generation is idempotent: the unique identity `(template_id, seed, domain,
 * difficulty)` plus `ON CONFLICT DO NOTHING` and a re-select means concurrent
 * requests converge on one stored row and the same item id.
 */

const DEFAULT_ITEM_COUNT = 10;
const MAX_ITEM_COUNT = 20;
const SAFE_ITEM_COLUMNS = "id, domain, difficulty, stem, options";

type SafeQuantitativeItem = {
  id: string;
  domain: string;
  difficulty: string;
  stem: string;
  options: unknown;
};

type ServiceClient = Awaited<ReturnType<typeof createServiceRoleClient>>;

function randomSeed(): number {
  return Math.floor(Math.random() * 0x7fffffff);
}

function isIdList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_ITEM_COUNT &&
    value.every((entry) => typeof entry === "string" && entry.trim() !== "")
  );
}

/**
 * Resolves a launched plan to stored published items. Due mistakes come first
 * because the assembler puts them before targeted drills; within each list the
 * caller's order is kept. Duplicate item ids collapse to their first position,
 * and a non-quantitative or unpublished reference simply yields nothing.
 */
async function loadScheduledItems(
  service: ServiceClient,
  childId: string,
  itemIds: string[],
  mistakeIds: string[]
): Promise<{ items: SafeQuantitativeItem[]; error: string | null }> {
  const items: SafeQuantitativeItem[] = [];
  const seen = new Set<string>();

  if (mistakeIds.length > 0) {
    const { data: mistakes, error: mistakeError } = await service
      .from("prep_mistakes")
      .select("id, item_ref_id")
      .in("id", mistakeIds)
      .eq("child_id", childId)
      .eq("domain", "quantitative");
    if (mistakeError) return { items: [], error: mistakeError.message };

    const refById = new Map(
      (mistakes ?? []).map((mistake) => [mistake.id, mistake.item_ref_id])
    );
    const refs: string[] = [];
    for (const mistakeId of mistakeIds) {
      const ref = refById.get(mistakeId);
      if (ref && !refs.includes(ref)) refs.push(ref);
    }

    if (refs.length > 0) {
      const { data: rows, error: itemError } = await service
        .from("prep_quantitative_items")
        .select(SAFE_ITEM_COLUMNS)
        .in("id", refs)
        .eq("status", "published");
      if (itemError) return { items: [], error: itemError.message };
      const rowById = new Map((rows ?? []).map((row) => [row.id, row]));
      for (const ref of refs) {
        const row = rowById.get(ref);
        if (row && !seen.has(row.id)) {
          seen.add(row.id);
          items.push(row as SafeQuantitativeItem);
        }
      }
    }
  }

  if (itemIds.length > 0) {
    const { data: rows, error } = await service
      .from("prep_quantitative_items")
      .select(SAFE_ITEM_COLUMNS)
      .in("id", itemIds)
      .eq("status", "published");
    if (error) return { items: [], error: error.message };
    const rowById = new Map((rows ?? []).map((row) => [row.id, row]));
    for (const itemId of itemIds) {
      const row = rowById.get(itemId);
      if (row && !seen.has(row.id)) {
        seen.add(row.id);
        items.push(row as SafeQuantitativeItem);
      }
    }
  }

  return { items, error: null };
}

function generate(
  domain: QuantitativeDomain | undefined,
  difficulty: QuantitativeDifficulty,
  seed: number,
  count: number
): GeneratedQuantitativeItem[] {
  if (domain) {
    return generateQuantitativeBatch({ domain, difficulty, seed, count });
  }
  return Array.from({ length: count }, (_, index) => {
    const itemDomain = QUANTITATIVE_DOMAINS[index % QUANTITATIVE_DOMAINS.length];
    return generateQuantitativeBatch({
      domain: itemDomain,
      difficulty,
      seed: seed + index,
      count: 1,
    })[0];
  });
}

export async function POST(request: Request) {
  const supabase = await createClient();
  // Scenarios SCEN-QS-10: a tampered session cookie must fail here, before any
  // ownership lookup, generation, or service-role write.
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();
  if (userError || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { childId, domain, difficulty, count, seed, itemIds, mistakeIds } = body as {
    childId?: unknown;
    domain?: unknown;
    difficulty?: unknown;
    count?: unknown;
    seed?: unknown;
    itemIds?: unknown;
    mistakeIds?: unknown;
  };

  if (itemIds !== undefined && !isIdList(itemIds)) {
    return NextResponse.json(
      { error: `itemIds must be an array of at most ${MAX_ITEM_COUNT} non-empty ids` },
      { status: 400 }
    );
  }
  if (mistakeIds !== undefined && !isIdList(mistakeIds)) {
    return NextResponse.json(
      { error: `mistakeIds must be an array of at most ${MAX_ITEM_COUNT} non-empty ids` },
      { status: 400 }
    );
  }

  if (typeof childId !== "string" || childId.trim() === "") {
    return NextResponse.json(
      { error: "childId must be a non-empty string" },
      { status: 400 }
    );
  }

  const itemCount = count === undefined ? DEFAULT_ITEM_COUNT : count;
  if (
    typeof itemCount !== "number" ||
    !Number.isInteger(itemCount) ||
    itemCount < 1 ||
    itemCount > MAX_ITEM_COUNT
  ) {
    return NextResponse.json(
      { error: `count must be an integer between 1 and ${MAX_ITEM_COUNT}` },
      { status: 400 }
    );
  }

  if (domain !== undefined && !isQuantitativeDomain(domain)) {
    return NextResponse.json(
      { error: `domain must be one of: ${QUANTITATIVE_DOMAINS.join(", ")}` },
      { status: 400 }
    );
  }

  const itemDifficulty: QuantitativeDifficulty =
    difficulty === undefined ? "ssat_middle" : (difficulty as QuantitativeDifficulty);
  if (!isQuantitativeDifficulty(itemDifficulty)) {
    return NextResponse.json(
      { error: "difficulty must be ssat_middle or ssat_upper" },
      { status: 400 }
    );
  }

  if (seed !== undefined && (typeof seed !== "number" || !Number.isInteger(seed) || seed < 0)) {
    return NextResponse.json(
      { error: "seed must be a non-negative integer" },
      { status: 400 }
    );
  }
  const itemSeed = seed === undefined ? randomSeed() : (seed as number);

  const { data: child, error: childError } = await supabase
    .from("children")
    .select("id, parent_id, prep_enabled, prep_tracks")
    .eq("id", childId)
    .maybeSingle();

  if (childError) {
    return NextResponse.json({ error: childError.message }, { status: 500 });
  }
  // A missing row and another household's row are the same denial, so no
  // existence information leaks to the caller (SCEN-QS-09).
  if (!child) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  if (user.id !== child.id && user.id !== child.parent_id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  // The child themselves must be activated on the SSAT track. An owning parent
  // may request the drill on the child's behalf.
  if (user.id === child.id) {
    const tracks = Array.isArray(child.prep_tracks) ? child.prep_tracks : [];
    if (!child.prep_enabled || !tracks.includes("ssat")) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
  }

  const service = await createServiceRoleClient();

  // A launched plan executes what the launcher scheduled. An empty resolution
  // returns an empty queue; the drill asks for a fresh set in that case rather
  // than this route silently substituting one.
  if (itemIds !== undefined || mistakeIds !== undefined) {
    const scheduled = await loadScheduledItems(
      service,
      childId,
      (itemIds as string[] | undefined) ?? [],
      (mistakeIds as string[] | undefined) ?? []
    );
    if (scheduled.error) {
      return NextResponse.json({ error: scheduled.error }, { status: 500 });
    }
    return NextResponse.json({ items: scheduled.items });
  }

  let generated: GeneratedQuantitativeItem[];
  try {
    generated = generate(
      domain as QuantitativeDomain | undefined,
      itemDifficulty,
      itemSeed,
      itemCount
    );
  } catch (error) {
    if (error instanceof QuantitativeGenerationError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }

  const items: Array<{
    id: string;
    domain: string;
    difficulty: string;
    stem: string;
    options: unknown;
  }> = [];

  for (const item of generated) {
    const { error: insertError } = await service
      .from("prep_quantitative_items")
      .upsert(
        {
          template_id: item.templateId,
          seed: item.seed,
          domain: item.domain,
          difficulty: item.difficulty,
          stem: item.stem,
          options: item.options,
          correct_answer: item.correctAnswer,
          explanation: item.explanation,
          trap_types: item.trapTypes,
          status: "published",
        },
        {
          onConflict: "template_id,seed,domain,difficulty",
          ignoreDuplicates: true,
        }
      );
    if (insertError) {
      return NextResponse.json({ error: insertError.message }, { status: 500 });
    }

    const { data: stored, error: selectError } = await service
      .from("prep_quantitative_items")
      .select("id, domain, difficulty, stem, options")
      .eq("template_id", item.templateId)
      .eq("seed", item.seed)
      .eq("domain", item.domain)
      .eq("difficulty", item.difficulty)
      .maybeSingle();
    if (selectError) {
      return NextResponse.json({ error: selectError.message }, { status: 500 });
    }
    if (!stored) {
      return NextResponse.json(
        { error: "quantitative item could not be stored" },
        { status: 500 }
      );
    }
    items.push(stored as (typeof items)[number]);
  }

  return NextResponse.json({ items });
}
