import type { Diagnostic, Rule, RuleCategory, Severity } from "../types.js";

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

export const normalizeSeverities = (
  values: readonly string[] | null | undefined,
): Severity[] | null => {
  if (!values || values.length === 0) return null;

  const result: Severity[] = [];
  for (const value of values) {
    const severity = value.trim().toLowerCase();
    if ((severity === "error" || severity === "warning") && !result.includes(severity)) {
      result.push(severity);
    }
  }

  return result.length > 0 ? result : null;
};

// a scan scope narrows which rules run: by rule id/name, category and severity.
// every field is optional; an empty field means "no restriction".
export interface RuleScope {
  rules?: string[] | null;
  categories?: RuleCategory[] | null;
  severities?: Severity[] | null;
}

// plugin rules are namespaced ("<package>/<name>"); let a bare rule name match
const diagnosticRuleAliases = (ruleId: string): string[] => {
  const slash = ruleId.lastIndexOf("/");
  return slash === -1 ? [ruleId] : [ruleId, ruleId.slice(slash + 1)];
};

const createRuleMatcher = (scope: RuleScope): ((names: string[]) => boolean) => {
  const wanted = new Set((scope.rules ?? []).map((rule) => rule.trim().toLowerCase()));
  return (names) => {
    if (wanted.size === 0) return true;
    return names.some((name) => wanted.has(name.toLowerCase()));
  };
};

const createDiagnosticMatcher = (
  scope: RuleScope,
): ((diagnostic: Diagnostic) => boolean) => {
  const matchesRuleName = createRuleMatcher(scope);
  return (diagnostic) => {
    if (!matchesRuleName(diagnosticRuleAliases(diagnostic.rule))) return false;
    if (scope.categories && !scope.categories.includes(diagnostic.category)) return false;
    if (scope.severities && !scope.severities.includes(diagnostic.severity)) return false;
    return true;
  };
};

export const filterRulesByScope = (rules: Rule[], scope: RuleScope): Rule[] => {
  const matchesRuleName = createRuleMatcher(scope);
  return rules.filter((rule) => {
    const names = [rule.name, ...(rule.id ? [rule.id] : [])];
    if (!matchesRuleName(names)) return false;
    if (scope.categories && !scope.categories.includes(rule.category)) return false;
    if (scope.severities && !scope.severities.includes(rule.severity)) return false;
    return true;
  });
};

export const filterDiagnosticsByScope = (
  diagnostics: Diagnostic[],
  scope: RuleScope,
): Diagnostic[] => {
  if (
    (!scope.rules || scope.rules.length === 0) &&
    (!scope.categories || scope.categories.length === 0) &&
    (!scope.severities || scope.severities.length === 0)
  ) {
    return diagnostics;
  }
  const matches = createDiagnosticMatcher(scope);
  return diagnostics.filter(matches);
};
