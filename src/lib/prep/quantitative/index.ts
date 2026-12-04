/**
 * Deterministic quantitative generator (entry).
 *
 * Contract: the same `(templateId, seed, difficulty)` always renders the same
 * stem, options, key and explanation. Every wrong option is the output of a
 * declared trap transform, deduplicated numerically against the correct value.
 */
import { createRng, hashSeed } from "./rng";
import { formatNumber, QUANTITATIVE_TEMPLATES, TEMPLATE_BY_ID } from "./templates";
import {
  isQuantitativeDifficulty,
  isQuantitativeDomain,
  QuantitativeGenerationError,
  type GeneratedQuantitativeItem,
  type QuantitativeDifficulty,
  type QuantitativeDomain,
  type QuantitativeTrapType,
} from "./types";

type OptionEntry = {
  value: number;
  trapType: QuantitativeTrapType | null;
};

const NUMERIC_EPSILON = 1e-9;

function sameValue(a: number, b: number): boolean {
  return Math.abs(a - b) <= NUMERIC_EPSILON;
}

/**
 * Builds exactly four distinct numeric options: the computed answer plus the
 * three declared traps. A trap that collapses onto the answer (or another
 * option) is nudged deterministically and recorded as an off-by-one error, so
 * an option is never both correct-looking and equal to the key.
 */
function buildOptions(
  correct: number,
  traps: Array<{ type: QuantitativeTrapType; value: number }>,
  decimals: number
): OptionEntry[] {
  // Compare the rendered values, not the raw floats: at 0 decimals two
  // different parameters can round onto the same option text.
  const rendered = (value: number) => Number(formatNumber(value, decimals));
  const entries: OptionEntry[] = [{ value: correct, trapType: null }];
  for (const trap of traps) {
    let value = trap.value;
    let type = trap.type;
    let guard = 0;
    while (
      entries.some((entry) => sameValue(rendered(entry.value), rendered(value))) &&
      guard < 20
    ) {
      const direction = value >= correct ? 1 : -1;
      value = correct + direction * (guard + 2);
      type = "off_by_one";
      guard += 1;
    }
    entries.push({ value, trapType: type });
  }
  // The registry always declares three traps; keep the invariant explicit.
  let pad = 1;
  while (entries.length < 4) {
    const value = correct + pad;
    if (!entries.some((entry) => sameValue(rendered(entry.value), rendered(value)))) {
      entries.push({ value, trapType: "off_by_one" });
    }
    pad += 1;
  }
  return entries;
}

function renderTemplate(
  templateId: string,
  difficulty: QuantitativeDifficulty,
  seed: number
): GeneratedQuantitativeItem {
  const template = TEMPLATE_BY_ID.get(templateId);
  if (!template) {
    throw new QuantitativeGenerationError(
      "UNKNOWN_TEMPLATE",
      `unknown quantitative template: ${templateId}`
    );
  }
  if (!template.difficulties.includes(difficulty)) {
    throw new QuantitativeGenerationError(
      "UNKNOWN_DIFFICULTY",
      `template ${templateId} does not support difficulty ${difficulty}`
    );
  }

  const rng = createRng(hashSeed(`${templateId}:${seed}:${difficulty}`));
  const rendered = template.render(rng, difficulty);
  const entries = rng.shuffle(
    buildOptions(rendered.correct, rendered.traps, template.decimals)
  );
  const format = (value: number) => formatNumber(value, template.decimals);

  return {
    templateId,
    domain: template.domain,
    difficulty,
    seed,
    stem: rendered.stem,
    options: entries.map((entry) => format(entry.value)),
    correctAnswer: format(rendered.correct),
    explanation: rendered.explanation,
    trapTypes: entries.map((entry) => entry.trapType),
  };
}

export function generateQuantitativeItem(input: {
  templateId: string;
  seed: number;
  difficulty: QuantitativeDifficulty;
}): GeneratedQuantitativeItem {
  if (!isQuantitativeDifficulty(input.difficulty)) {
    throw new QuantitativeGenerationError(
      "UNKNOWN_DIFFICULTY",
      `unknown quantitative difficulty: ${String(input.difficulty)}`
    );
  }
  return renderTemplate(input.templateId, input.difficulty, input.seed);
}

/** The first registered template for a domain, or a typed rejection. */
export function templateForDomain(
  domain: QuantitativeDomain,
  difficulty?: QuantitativeDifficulty
): string {
  const template = QUANTITATIVE_TEMPLATES.find(
    (candidate) =>
      candidate.domain === domain &&
      (difficulty === undefined || candidate.difficulties.includes(difficulty))
  );
  if (!template) {
    throw new QuantitativeGenerationError(
      "UNKNOWN_DOMAIN",
      `no quantitative template for domain ${domain}`
    );
  }
  return template.id;
}

/**
 * `count` distinct-by-seed items for one domain. Domains outside the registry
 * throw before any item is returned, so a caller cannot persist a partial set.
 */
export function generateQuantitativeBatch(input: {
  domain: QuantitativeDomain;
  difficulty: QuantitativeDifficulty;
  seed: number;
  count: number;
}): GeneratedQuantitativeItem[] {
  if (!isQuantitativeDomain(input.domain)) {
    throw new QuantitativeGenerationError(
      "UNKNOWN_DOMAIN",
      `unknown quantitative domain: ${String(input.domain)}`
    );
  }
  if (!isQuantitativeDifficulty(input.difficulty)) {
    throw new QuantitativeGenerationError(
      "UNKNOWN_DIFFICULTY",
      `unknown quantitative difficulty: ${String(input.difficulty)}`
    );
  }
  const templateId = templateForDomain(input.domain, input.difficulty);
  const count = Math.max(0, Math.floor(input.count));
  return Array.from({ length: count }, (_, index) =>
    renderTemplate(templateId, input.difficulty, input.seed + index)
  );
}

export { QUANTITATIVE_TEMPLATES } from "./templates";
export {
  QuantitativeGenerationError,
  isQuantitativeDifficulty,
  isQuantitativeDomain,
  type GeneratedQuantitativeItem,
  type QuantitativeDifficulty,
  type QuantitativeDomain,
  type QuantitativeTrapType,
} from "./types";
