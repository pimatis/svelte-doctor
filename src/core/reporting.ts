import fs from "node:fs";
import path from "node:path";
import { SARIF_SCHEMA_URL } from "../constants.js";
import { writeFileAtomicSafe } from "../fs/safe-write.js";
import type { Diagnostic, Rule } from "../types.js";
import { applyFileFixes } from "./apply.js";
export { buildHtmlReport } from "../output/html.js";
export { buildJunitReport } from "../output/junit.js";
export { buildMarkdownReport } from "../output/markdown.js";

// rule docs page; a rule can override it with docs.url
const RULES_DOC_URL = "https://github.com/Pimatis/svelte-doctor/blob/main/docs/rules.md";

// per-rule docs link: unique per rule and carrying the rule id, so SARIF
// consumers can open the exact section instead of the generic page
const ruleHelpUri = (ruleId: string): string => {
  const anchor = ruleId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return anchor ? `${RULES_DOC_URL}#${anchor}` : RULES_DOC_URL;
};

const severityToSarifLevel = (severity: Diagnostic["severity"]): "error" | "warning" =>
  severity === "error" ? "error" : "warning";

interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  fullDescription: { text: string };
  helpUri: string;
  help: { text: string; markdown: string };
  defaultConfiguration: { level: "error" | "warning" };
  properties: { category: string; tags: string[] };
}

const buildSarifRule = (name: string, rule: Rule | undefined, diagnostic: Diagnostic): SarifRule => {
  const summary = rule?.docs?.summary ?? rule?.message ?? diagnostic.message;
  const help = rule?.docs?.safeFix ?? rule?.help ?? diagnostic.help;
  return {
    id: name,
    name: (rule?.name ?? name).replace(/[^A-Za-z0-9]+/g, "_"),
    shortDescription: { text: summary },
    fullDescription: { text: rule?.docs?.whyItMatters ?? summary },
    helpUri: rule?.docs?.url ?? ruleHelpUri(name),
    help: { text: help, markdown: help },
    defaultConfiguration: {
      level: severityToSarifLevel(rule?.severity ?? diagnostic.severity),
    },
    properties: {
      category: rule?.category ?? diagnostic.category,
      tags: ["svelte", "static-analysis"],
    },
  };
};

// builds a SARIF fix from the deterministic fixer, but only when the fix stays
// line-local: multi-line transforms shift line numbers and cannot be expressed
// as a single-region replacement here.
const buildSarifFixes = (
  diagnostic: Diagnostic,
  rule: Rule | undefined,
  readSource: (filePath: string) => string | null,
): unknown[] | undefined => {
  if (!rule?.fix || diagnostic.fixable !== true || diagnostic.line < 1) return undefined;

  const source = readSource(diagnostic.filePath);
  if (source === null) return undefined;

  try {
    const result = applyFileFixes(source, [diagnostic], new Map([[rule.id ?? rule.name, rule]]));
    if (result.content === source) return undefined;

    const before = source.split("\n");
    const after = result.content.split("\n");
    if (before.length !== after.length) return undefined;

    const index = diagnostic.line - 1;
    if (before[index] === undefined || before[index] === after[index]) return undefined;

    return [
      {
        description: { text: rule.docs?.safeFix ?? rule.help },
        artifactChanges: [
          {
            artifactLocation: { uri: diagnostic.filePath, uriBaseId: "%SRCROOT%" },
            replacements: [
              {
                deletedRegion: {
                  startLine: diagnostic.line,
                  startColumn: 1,
                  endLine: diagnostic.line,
                  endColumn: Math.max(1, before[index].length + 1),
                },
                insertedContent: { text: after[index] },
              },
            ],
          },
        ],
      },
    ];
  } catch {
    return undefined;
  }
};

export const buildSarifReport = (
  diagnostics: Diagnostic[],
  toolVersion: string,
  workspaceRoot: string,
  rules: Rule[] = [],
): Record<string, unknown> => {
  const ruleMap = new Map<string, Rule>();
  for (const rule of rules) {
    ruleMap.set(rule.id ?? rule.name, rule);
    if (!ruleMap.has(rule.name)) ruleMap.set(rule.name, rule);
  }

  // one driver rule entry per rule id seen in the results, in first-use order
  const ruleNames: string[] = [];
  for (const diagnostic of diagnostics) {
    if (!ruleNames.includes(diagnostic.rule)) ruleNames.push(diagnostic.rule);
  }
  const firstByRule = new Map<string, Diagnostic>();
  for (const diagnostic of diagnostics) {
    if (!firstByRule.has(diagnostic.rule)) firstByRule.set(diagnostic.rule, diagnostic);
  }
  const sarifRules = ruleNames.map((name) =>
    buildSarifRule(name, ruleMap.get(name), firstByRule.get(name)!),
  );
  const ruleIndex = new Map(ruleNames.map((name, index) => [name, index]));

  const sourceCache = new Map<string, string | null>();
  const readSource = (filePath: string): string | null => {
    if (sourceCache.has(filePath)) return sourceCache.get(filePath) ?? null;
    let source: string | null = null;
    try {
      const resolved = path.resolve(workspaceRoot, filePath);
      const root = path.resolve(workspaceRoot);
      if (resolved === root || resolved.startsWith(`${root}${path.sep}`)) {
        source = fs.readFileSync(resolved, "utf-8");
      }
    } catch {
      source = null;
    }
    sourceCache.set(filePath, source);
    return source;
  };

  return {
  $schema: SARIF_SCHEMA_URL,
  version: "2.1.0",
  runs: [
    {
      tool: {
        driver: {
          name: "svelte-doctor",
          version: toolVersion,
          informationUri: "https://github.com/Pimatis/svelte-doctor",
          rules: sarifRules,
        },
      },
      artifacts: diagnostics.map((diagnostic) => ({
        location: {
          uri: diagnostic.filePath,
          uriBaseId: "%SRCROOT%",
        },
      })),
      originalUriBaseIds: {
        "%SRCROOT%": {
          uri: `file://${workspaceRoot.replace(/\\/g, "/")}/`,
        },
      },
      results: diagnostics.map((diagnostic) => ({
        ruleId: diagnostic.rule,
        ruleIndex: ruleIndex.get(diagnostic.rule),
        level: severityToSarifLevel(diagnostic.severity),
        message: {
          text: diagnostic.message,
        },
        ...((): Record<string, unknown> => {
          const fixes = buildSarifFixes(diagnostic, ruleMap.get(diagnostic.rule), readSource);
          return fixes ? { fixes } : {};
        })(),
        locations: [
          {
            physicalLocation: {
              artifactLocation: {
                uri: diagnostic.filePath,
                uriBaseId: "%SRCROOT%",
              },
              region: {
                startLine: Math.max(1, diagnostic.line),
                startColumn: Math.max(1, diagnostic.column),
              },
            },
          },
        ],
        properties: {
          category: diagnostic.category,
          help: diagnostic.help,
          fingerprint: diagnostic.fingerprint,
          fixable: diagnostic.fixable ?? false,
        },
      })),
    },
  ],
  };
};

export const writeSarifReport = (
  targetPath: string,
  report: Record<string, unknown>,
  rootDirectory?: string,
): string => {
  return writeReport(targetPath, JSON.stringify(report, null, 2), rootDirectory);
};

export const writeReport = (
  targetPath: string,
  content: string,
  rootDirectory?: string,
): string => {
  if (rootDirectory) {
    return writeFileAtomicSafe(rootDirectory, targetPath, content, {
      mode: 0o600,
      pathMessage: `Report path must stay inside project root: ${targetPath}`,
      symlinkFileMessage: `Refusing to write report through symlinked file: ${path.resolve(rootDirectory, targetPath)}`,
      symlinkDirectoryMessage: `Refusing to write report through symlinked directory: ${path.dirname(path.resolve(rootDirectory, targetPath))}`,
    });
  }

  const resolved = path.resolve(targetPath);
  const parent = path.dirname(resolved);

  fs.mkdirSync(parent, { recursive: true });
  const parentStat = fs.lstatSync(parent);
  if (parentStat.isSymbolicLink()) {
    throw new Error(`Refusing to write report through symlinked directory: ${parent}`);
  }

  try {
    const targetStat = fs.lstatSync(resolved);
    if (targetStat.isSymbolicLink()) {
      throw new Error(`Refusing to write report through symlinked file: ${resolved}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  fs.writeFileSync(resolved, content, "utf-8");
  return resolved;
};

const escapeAnnotationValue = (value: string): string =>
  value
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A")
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C");

export const buildGitHubAnnotations = (diagnostics: Diagnostic[]): string[] =>
  diagnostics.map((diagnostic) => {
    const level = diagnostic.severity === "error" ? "error" : "warning";
    const title = escapeAnnotationValue(`${diagnostic.rule} (${diagnostic.category})`);
    const message = escapeAnnotationValue(diagnostic.message);
    const file = escapeAnnotationValue(diagnostic.filePath);
    return `::${level} file=${file},line=${Math.max(1, diagnostic.line)},col=${Math.max(1, diagnostic.column)},title=${title}::${message}`;
  });
