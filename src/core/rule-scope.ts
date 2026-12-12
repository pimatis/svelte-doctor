import type { Diagnostic, Rule, RuleCategory } from "../types.js";

// canonical category names, used to validate config and CLI input
export const RULE_CATEGORIES: RuleCategory[] = [
  "Correctness",
  "Performance",
  "Architecture",
  "SvelteKit",
  "Security",
  "Bundle Size",
  "Dead Code",
  "Accessibility",
  "Images",
  "I18n",
  "State & Reactivity",
];

const categoryLookup = new Map<string, RuleCategory>(
  RULE_CATEGORIES.map((category) => [category.toLowerCase(), category]),
);

// maps user input to canonical category names, case-insensitively.
// returns null when nothing matches so callers fall back to "all categories"
// instead of producing an empty scan from a typo.
export const normalizeRuleCategories = (
  values: readonly string[] | null | undefined,
): RuleCategory[] | null => {
  if (!values || values.length === 0) return null;

  const result: RuleCategory[] = [];
  for (const value of values) {
    const category = categoryLookup.get(value.trim().toLowerCase());
    if (category !== undefined && !result.includes(category)) result.push(category);
  }

  return result.length > 0 ? result : null;
};

export const filterRulesByCategories = (
  rules: Rule[],
  categories: RuleCategory[] | null,
): Rule[] => {
  if (!categories) return rules;
  return rules.filter((rule) => categories.includes(rule.category));
};

export const filterDiagnosticsByCategories = (
  diagnostics: Diagnostic[],
  categories: RuleCategory[] | null,
): Diagnostic[] => {
  if (!categories) return diagnostics;
  return diagnostics.filter((diagnostic) => categories.includes(diagnostic.category));
};
