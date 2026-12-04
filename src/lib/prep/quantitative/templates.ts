/**
 * Template registry. Each template is a pure renderer over its seeded
 * parameters. The answer is computed from the same values that build the stem,
 * and each distractor carries the trap transform that produced it.
 */
import type { SeededRng } from "./rng";
import type {
  QuantitativeDifficulty,
  QuantitativeDomain,
  QuantitativeTrapType,
} from "./types";

export type TrapDistractor = {
  type: QuantitativeTrapType;
  value: number;
};

export type TemplateRender = {
  stem: string;
  correct: number;
  explanation: string;
  traps: TrapDistractor[];
};

export type QuantitativeTemplate = {
  id: string;
  domain: QuantitativeDomain;
  difficulties: readonly QuantitativeDifficulty[];
  /** Decimal places used to format the answer and options. */
  decimals: number;
  /** Unit suffix appended to options, when the item uses one. */
  unit?: string;
  render: (rng: SeededRng, difficulty: QuantitativeDifficulty) => TemplateRender;
};

function rangeFor(
  difficulty: QuantitativeDifficulty,
  middle: [number, number],
  upper: [number, number]
): [number, number] {
  return difficulty === "ssat_upper" ? upper : middle;
}

export const QUANTITATIVE_TEMPLATES: readonly QuantitativeTemplate[] = [
  {
    id: "arith-percent-increase",
    domain: "arithmetic",
    difficulties: ["ssat_middle", "ssat_upper"],
    decimals: 2,
    render(rng, difficulty) {
      const [min, max] = rangeFor(difficulty, [40, 120], [120, 480]);
      const base = rng.int(min, max);
      const percent = rng.shuffle([10, 15, 20, 25, 40, 60])[0];
      const correct = base * (1 + percent / 100);
      return {
        stem: `A number is increased by ${percent}%. If it starts at ${base}, what is the result?`,
        correct,
        explanation: `Increasing ${base} by ${percent}% adds ${base} × ${percent}/100 = ${base * percent / 100}, so the result is ${formatNumber(correct, 2)}.`,
        traps: [
          { type: "sign_error", value: base * (1 - percent / 100) },
          { type: "unit_mismatch", value: (base * percent) / 100 },
          { type: "reversed_ratio", value: base / (1 + percent / 100) },
        ],
      };
    },
  },
  {
    id: "alg-linear-solve",
    domain: "algebra",
    difficulties: ["ssat_middle", "ssat_upper"],
    decimals: 0,
    render(rng, difficulty) {
      const [minX, maxX] = rangeFor(difficulty, [2, 9], [5, 20]);
      const x = rng.int(minX, maxX);
      const a = rng.int(2, 9);
      const b = rng.int(1, difficulty === "ssat_upper" ? 30 : 15);
      const c = a * x + b;
      return {
        stem: `If ${a}x + ${b} = ${c}, what is the value of x?`,
        correct: x,
        explanation: `Subtract ${b} from both sides: ${a}x = ${c - b}. Divide by ${a}: x = ${x}.`,
        traps: [
          { type: "sign_error", value: -x },
          { type: "off_by_one", value: x + 1 },
          { type: "operation_order", value: (c + b) / a },
        ],
      };
    },
  },
  {
    id: "geo-rectangle-area",
    domain: "geometry",
    difficulties: ["ssat_middle", "ssat_upper"],
    decimals: 0,
    render(rng, difficulty) {
      const [min, max] = rangeFor(difficulty, [3, 12], [8, 30]);
      const length = rng.int(min, max);
      const width = rng.int(min, max);
      const correct = length * width;
      return {
        stem: `A rectangle has length ${length} cm and width ${width} cm. What is its area, in square centimetres?`,
        correct,
        explanation: `The area of a rectangle is length × width = ${length} × ${width} = ${correct}.`,
        traps: [
          { type: "unit_mismatch", value: 2 * (length + width) },
          { type: "off_by_one", value: (length + 1) * width },
          { type: "operation_order", value: length + width },
        ],
      };
    },
  },
  {
    id: "prob-red-marble",
    domain: "data_probability",
    difficulties: ["ssat_middle", "ssat_upper"],
    decimals: 2,
    render(rng, difficulty) {
      const [min, max] = rangeFor(difficulty, [2, 6], [4, 12]);
      let red = rng.int(min, max);
      let blue = rng.int(min, max);
      if (red === blue) blue += 1;
      const total = red + blue;
      const correct = red / total;
      return {
        stem: `A bag contains ${red} red and ${blue} blue marbles. One marble is drawn at random. What is the probability that it is red? Write the decimal.`,
        correct,
        explanation: `There are ${red} favourable outcomes out of ${total} marbles, so the probability is ${red}/${total} = ${formatNumber(correct, 2)}.`,
        traps: [
          { type: "wrong_group", value: blue / total },
          { type: "off_by_one", value: red / (total + 1) },
          { type: "operation_order", value: total / red },
        ],
      };
    },
  },
  {
    id: "word-unit-price",
    domain: "word_problem",
    difficulties: ["ssat_middle", "ssat_upper"],
    decimals: 2,
    render(rng, difficulty) {
      const [min, max] = rangeFor(difficulty, [3, 8], [6, 15]);
      const count = rng.int(min, max);
      const unitPrice = rng.int(2, difficulty === "ssat_upper" ? 19 : 9);
      const total = count * unitPrice;
      return {
        stem: `${count} identical notebooks cost $${total} in total. What is the cost of one notebook, in dollars?`,
        correct: unitPrice,
        explanation: `Divide the total by the number of notebooks: $${total} ÷ ${count} = $${unitPrice}.`,
        traps: [
          { type: "unit_mismatch", value: total },
          { type: "reversed_ratio", value: count / total },
          { type: "off_by_one", value: unitPrice + 1 },
        ],
      };
    },
  },
];

export const TEMPLATE_BY_ID = new Map(
  QUANTITATIVE_TEMPLATES.map((template) => [template.id, template])
);

/** Rounds to the template's precision, then trims trailing zeros. */
export function formatNumber(value: number, decimals: number): string {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return String(rounded);
}
