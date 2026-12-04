/**
 * Deterministic quantitative engine (SCEN-QS-01..04).
 *
 * The engine is pure: every assertion here runs without a database. Numeric
 * equivalence is used for option comparisons, because the answer key and the
 * distractors are formatted strings.
 */
import { describe, expect, it } from "vitest";
import {
  QUANTITATIVE_TEMPLATES,
  QuantitativeGenerationError,
  generateQuantitativeBatch,
  generateQuantitativeItem,
  templateForDomain,
} from "@/lib/prep/quantitative";
import {
  QUANTITATIVE_DIFFICULTIES,
  QUANTITATIVE_DOMAINS,
  QUANTITATIVE_TRAP_TYPES,
  type QuantitativeDifficulty,
  type QuantitativeDomain,
} from "@/lib/prep/quantitative/types";

const numeric = (value: string) => Number(value);

function templateIdFor(domain: QuantitativeDomain, difficulty: QuantitativeDifficulty) {
  return templateForDomain(domain, difficulty);
}

describe("SCEN-QS-01: five domains render for both difficulties", () => {
  it.each(
    QUANTITATIVE_DOMAINS.flatMap((domain) =>
      QUANTITATIVE_DIFFICULTIES.map((difficulty) => [domain, difficulty] as const)
    )
  )("%s / %s renders a complete item", (domain, difficulty) => {
    const item = generateQuantitativeItem({
      templateId: templateIdFor(domain, difficulty),
      seed: 42,
      difficulty,
    });

    expect(item.domain).toBe(domain);
    expect(item.difficulty).toBe(difficulty);
    expect(item.stem.trim()).not.toBe("");
    expect(item.explanation.trim()).not.toBe("");
    expect(item.options).toHaveLength(4);
    expect(new Set(item.options.map(numeric)).size).toBe(4);
    expect(item.options.filter((option) => numeric(option) === numeric(item.correctAnswer))).toHaveLength(1);
  });

  it("registers at least one template per domain for each difficulty", () => {
    for (const domain of QUANTITATIVE_DOMAINS) {
      for (const difficulty of QUANTITATIVE_DIFFICULTIES) {
        expect(() => templateIdFor(domain, difficulty), `${domain}/${difficulty}`).not.toThrow();
      }
    }
  });
});

describe("SCEN-QS-02: determinism", () => {
  it.each(QUANTITATIVE_DOMAINS)("the same %s request renders identical output", (domain) => {
    const request = {
      templateId: templateIdFor(domain, "ssat_middle"),
      seed: 20261204,
      difficulty: "ssat_middle" as const,
    };
    expect(generateQuantitativeItem(request)).toEqual(generateQuantitativeItem(request));
  });

  it("different seeds change the parameters", () => {
    const templateId = QUANTITATIVE_TEMPLATES[0].id;
    const a = generateQuantitativeItem({ templateId, seed: 1, difficulty: "ssat_middle" });
    const b = generateQuantitativeItem({ templateId, seed: 2, difficulty: "ssat_middle" });
    expect(a).not.toEqual(b);
  });
});

describe("SCEN-QS-03: trap distractors are plausible and wrong", () => {
  it.each(
    QUANTITATIVE_DOMAINS.flatMap((domain) =>
      QUANTITATIVE_DIFFICULTIES.map((difficulty) => [domain, difficulty] as const)
    )
  )("%s / %s marks every wrong option with a declared trap", (domain, difficulty) => {
    const item = generateQuantitativeItem({
      templateId: templateIdFor(domain, difficulty),
      seed: 7,
      difficulty,
    });
    const correct = numeric(item.correctAnswer);

    item.options.forEach((option, index) => {
      const trap = item.trapTypes[index];
      if (numeric(option) === correct) {
        expect(trap, `option ${index} is the answer`).toBeNull();
      } else {
        expect(trap, `option ${index} has no trap`).not.toBeNull();
        expect(QUANTITATIVE_TRAP_TYPES as readonly string[]).toContain(trap);
        expect(numeric(option)).not.toBe(correct);
      }
    });
    // Exactly one null (the key) and one trap per wrong option.
    expect(item.trapTypes.filter((trap) => trap === null)).toHaveLength(1);
  });

  it("colliding trap values are nudged instead of duplicating the answer", () => {
    // Algebra at x values that can make -x collide with x+1 cannot happen, but
    // probability with equal-looking decimals can. The invariant is universal:
    // every rendered item keeps four distinct numeric options.
    for (let seed = 0; seed < 40; seed += 1) {
      const item = generateQuantitativeItem({
        templateId: templateIdFor("data_probability", "ssat_middle"),
        seed,
        difficulty: "ssat_middle",
      });
      expect(new Set(item.options.map(numeric)).size, `seed ${seed}`).toBe(4);
    }
  });
});

describe("SCEN-QS-04: unknown template or domain rejected", () => {
  it("throws a typed error for an unknown template id", () => {
    try {
      generateQuantitativeItem({
        templateId: "not-a-template",
        seed: 1,
        difficulty: "ssat_middle",
      });
      throw new Error("expected a rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(QuantitativeGenerationError);
      expect((error as QuantitativeGenerationError).code).toBe("UNKNOWN_TEMPLATE");
    }
  });

  it("throws a typed error for a domain outside the registry", () => {
    try {
      generateQuantitativeBatch({
        domain: "calculus" as QuantitativeDomain,
        difficulty: "ssat_middle",
        seed: 1,
        count: 3,
      });
      throw new Error("expected a rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(QuantitativeGenerationError);
      expect((error as QuantitativeGenerationError).code).toBe("UNKNOWN_DOMAIN");
    }
  });

  it("throws a typed error for an unsupported difficulty", () => {
    try {
      generateQuantitativeItem({
        templateId: QUANTITATIVE_TEMPLATES[0].id,
        seed: 1,
        difficulty: "sat" as QuantitativeDifficulty,
      });
      throw new Error("expected a rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(QuantitativeGenerationError);
      expect((error as QuantitativeGenerationError).code).toBe("UNKNOWN_DIFFICULTY");
    }
  });
});
