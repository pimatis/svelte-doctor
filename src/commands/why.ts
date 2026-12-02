import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { scanSingleFile } from "../core/scanner.js";
import { applyFileFixes, getFixConfidence } from "../core/apply.js";
import { applySeverityOverrides, filterIgnored } from "../core/filter.js";
import { loadProjectRules } from "../plugins/loader.js";
import { loadConfig } from "../project/config.js";
import { discoverProject, findProjectRoot } from "../project/discover.js";
import { toPosix } from "../fs/normalize.js";
import { highlighter, logger, sanitize } from "../output/logger.js";
import { renderCodeFrame } from "../output/code-frame.js";
import { formatFileLocation } from "../output/links.js";
import type { Diagnostic, Rule } from "../types.js";

interface ParsedTarget {
  file: string;
  line: number | null;
  column: number | null;
}

interface FixPreview {
  before: string;
  after: string;
}

// match the most specific form first so `file:15:9` is not read as
// file `file:15` plus line 9; the greedy group keeps Windows paths intact
const TARGET_WITH_COLUMN_PATTERN = /^(.*):(\d+):(\d+)$/;
const TARGET_WITH_LINE_PATTERN = /^(.*):(\d+)$/;

// accepts `src/App.svelte`, `src/App.svelte:12`, and `src/App.svelte:12:5`
const parseTarget = (raw: string): ParsedTarget => {
  const withColumn = TARGET_WITH_COLUMN_PATTERN.exec(raw);
  if (withColumn) {
    return { file: withColumn[1], line: Number(withColumn[2]), column: Number(withColumn[3]) };
  }

  const withLine = TARGET_WITH_LINE_PATTERN.exec(raw);
  if (withLine) {
    return { file: withLine[1], line: Number(withLine[2]), column: null };
  }

  return { file: raw, line: null, column: null };
};

const resolveTargetFile = (rawFile: string, baseDirectory: string): string => {
  const candidates = path.isAbsolute(rawFile)
    ? [rawFile]
    : [path.resolve(process.cwd(), rawFile), path.resolve(baseDirectory, rawFile)];

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* try the next candidate */
    }
  }

  throw new Error(`File not found: ${rawFile}`);
};

const isSupportedSource = (filePath: string): boolean =>
  /\.svelte$/.test(filePath) || /\.(ts|js)$/.test(filePath);

const sortByLocation = (diagnostics: Diagnostic[]): Diagnostic[] =>
  [...diagnostics].sort((a, b) => a.line - b.line || a.column - b.column);

const distanceTo = (diagnostic: Diagnostic, line: number): number =>
  diagnostic.line > 0 ? Math.abs(diagnostic.line - line) : Number.MAX_SAFE_INTEGER;

const buildFixPreview = (
  source: string,
  diagnostic: Diagnostic,
  ruleMap: Map<string, Rule>,
): FixPreview | null => {
  try {
    // the deterministic fixers (transition: all, moment, lodash, runes, …) live
    // in apply.ts; preview them through the same pipeline the fix command uses
    const result = applyFileFixes(source, [diagnostic], ruleMap);
    if (result.content === source) return null;

    const beforeLines = source.split(/\r?\n/);
    const afterLines = result.content.split(/\r?\n/);
    const index = diagnostic.line - 1;
    const before = beforeLines[index];
    const after = afterLines[index];

    // only preview line-local fixes; import rewrites and multi-line transforms
    // shift line numbers and are better reviewed with `apply --dry-run`
    if (before === undefined || after === undefined || before === after) return null;

    return { before, after };
  } catch {
    return null;
  }
};

const confidenceLabel = (
  diagnostic: Diagnostic,
  ruleMap: Map<string, Rule>,
): "auto-safe" | "review-needed" | "manual" => getFixConfidence(diagnostic, ruleMap);

const printFixHint = (
  diagnostic: Diagnostic,
  rule: Rule | undefined,
  preview: FixPreview | null,
  confidence: "auto-safe" | "review-needed" | "manual",
): void => {
  const ruleName = rule?.name ?? diagnostic.rule;

  if (preview) {
    logger.break();
    logger.log(
      `  ${highlighter.bold("Suggested fix")} ${highlighter.dim(`(line ${diagnostic.line})`)}`,
    );
    logger.log(`  ${highlighter.error(`- ${sanitize(preview.before)}`)}`);
    logger.log(`  ${highlighter.success(`+ ${sanitize(preview.after)}`)}`);
    logger.dim(
      `    Apply with: svelte-doctor apply --write --rules ${ruleName}  ${highlighter.dim(`(${confidence})`)}`,
    );
    return;
  }

  if (confidence !== "manual") {
    logger.dim(
      `    Deterministic fix available: svelte-doctor apply --write --rules ${ruleName}  (${confidence})`,
    );
    return;
  }

  if (diagnostic.suggestedFix) {
    logger.dim(`    Suggested fix: ${sanitize(diagnostic.suggestedFix)}`);
    return;
  }

  if (diagnostic.fixable === true) {
    logger.dim("    Marked fixable, but no deterministic fixer exists — use svelte-doctor fix.");
    return;
  }

  logger.dim("    Manual fix required.");
};

const printDiagnostic = (
  diagnostic: Diagnostic,
  rule: Rule | undefined,
  ruleMap: Map<string, Rule>,
  source: string,
  options: { frame: boolean; context: number },
): void => {
  const icon = diagnostic.severity === "error" ? highlighter.error("✗") : highlighter.warn("⚠");
  const ruleId = rule?.id ?? diagnostic.rule;
  const tags: string[] = [highlighter.dim(diagnostic.category)];
  const confidence = confidenceLabel(diagnostic, ruleMap);

  if (diagnostic.fixable === true) {
    tags.push(highlighter.success(`fixable (${confidence})`));
  }
  if (diagnostic.plugin) tags.push(highlighter.dim(`plugin: ${diagnostic.plugin}`));

  logger.break();
  logger.log(`  ${icon} ${highlighter.bold(sanitize(ruleId))}  ${tags.join("  ")}`);
  logger.log(`  ${sanitize(diagnostic.message)}`);

  const why = rule?.docs?.whyItMatters;
  const safeFix = rule?.docs?.safeFix;

  if (why) logger.dim(`    Why it matters: ${sanitize(why)}`);
  if (diagnostic.help && diagnostic.help !== why) {
    logger.dim(`    How to fix: ${sanitize(diagnostic.help)}`);
  }
  if (safeFix && safeFix !== diagnostic.help) {
    logger.dim(`    Safe fix: ${sanitize(safeFix)}`);
  }

  if (options.frame && diagnostic.line > 0) {
    const frame = renderCodeFrame(source, diagnostic.line, {
      column: diagnostic.column,
      context: options.context,
      severity: diagnostic.severity,
    });
    if (frame.length > 0) {
      logger.break();
      for (const line of frame) logger.log(`  ${line}`);
    }
  }

  printFixHint(diagnostic, rule, buildFixPreview(source, diagnostic, ruleMap), confidence);
};

const printNearest = (
  nearest: Diagnostic[],
  absolutePath: string,
  displayPath: string,
  requestedLine: number,
): void => {
  logger.break();
  logger.log(
    `  ${highlighter.warn(`No diagnostics at line ${requestedLine}.`)}  ${highlighter.dim("Closest matches:")}`,
  );
  logger.break();

  for (const diagnostic of nearest) {
    const location = formatFileLocation(
      displayPath,
      absolutePath,
      diagnostic.line,
      diagnostic.column,
      `${displayPath}:${diagnostic.line}`,
    );
    logger.log(`  ${highlighter.dim(location)}  ${sanitize(diagnostic.message)}`);
  }

  logger.break();
  logger.dim("  Re-run with one of those line numbers, or pass --all to see the whole file.");
};

const resolveRules = async (projectRoot: string) => {
  const config = loadConfig(projectRoot);
  const loaded = await loadProjectRules(projectRoot, config);
  return { config: config ?? {}, loaded };
};

export const whyCommand = new Command("why")
  .description("Explain why a specific file:line is flagged, with a code frame")
  .argument("<target>", "file, file:line, or file:line:column")
  .argument("[directory]", "project directory used to resolve the target", ".")
  .option("--json", "output machine-readable JSON")
  .option("--all", "show every diagnostic in the file, not just the requested line")
  .option("--no-frame", "hide the code frame")
  .option("--context <lines>", "code frame context lines (default: 1)", "1")
  .action(
    async (
      target: string,
      directory: string,
      flags: { json?: boolean; all?: boolean; frame?: boolean; context?: string },
    ) => {
      try {
        const parsed = parseTarget(target);
        const baseDirectory = path.resolve(directory);
        const absoluteFile = resolveTargetFile(parsed.file, baseDirectory);

        if (!isSupportedSource(absoluteFile)) {
          throw new Error(
            `why expects a .svelte, .ts, or .js file: "${target}" (directories are not supported).`,
          );
        }

        const projectRoot = findProjectRoot(path.dirname(absoluteFile));
        if (projectRoot === null) {
          throw new Error(
            `No package.json found above ${parsed.file}. Run why inside a Svelte project.`,
          );
        }

        const relativePath = toPosix(path.relative(projectRoot, absoluteFile));
        const projectInfo = discoverProject(projectRoot);
        const { config, loaded } = await resolveRules(projectRoot);
        const warnings: string[] = [...loaded.warnings];

        let diagnostics = scanSingleFile(
          absoluteFile,
          relativePath,
          projectInfo,
          loaded.rules,
          warnings,
        );
        diagnostics = applySeverityOverrides(filterIgnored(diagnostics, config), config);

        const sorted = sortByLocation(diagnostics);
        const requestedLine = parsed.line;
        const exact =
          requestedLine === null
            ? sorted
            : sorted.filter((diagnostic) => diagnostic.line === requestedLine);
        const selected = flags.all === true || requestedLine === null ? sorted : exact;
        const nearest =
          requestedLine !== null && exact.length === 0
            ? [...sorted]
                .filter((diagnostic) => diagnostic.line > 0)
                .sort((a, b) => distanceTo(a, requestedLine) - distanceTo(b, requestedLine))
                .slice(0, 3)
            : [];

        const source = fs.readFileSync(absoluteFile, "utf-8");
        const ruleMap = new Map(loaded.rules.map((rule) => [rule.id ?? rule.name, rule]));
        const context = Math.min(5, Math.max(0, Number.parseInt(flags.context ?? "1", 10) || 0));

        if (flags.json) {
          logger.json(
            JSON.stringify(
              {
                target: {
                  file: relativePath,
                  absoluteFile,
                  line: requestedLine,
                  column: parsed.column,
                },
                project: {
                  root: projectRoot,
                  name: projectInfo.projectName,
                  framework: projectInfo.framework,
                  svelteVersion: projectInfo.svelteVersion,
                },
                totalDiagnosticsInFile: sorted.length,
                diagnostics: selected.map((diagnostic) => {
                  const rule = ruleMap.get(diagnostic.rule);
                  const preview = buildFixPreview(source, diagnostic, ruleMap);
                  return {
                    rule: diagnostic.rule,
                    id: rule?.id ?? diagnostic.rule,
                    category: diagnostic.category,
                    severity: diagnostic.severity,
                    message: diagnostic.message,
                    help: diagnostic.help,
                    why: rule?.docs?.whyItMatters ?? rule?.help ?? null,
                    safeFix: rule?.docs?.safeFix ?? null,
                    line: diagnostic.line,
                    column: diagnostic.column,
                    fixable: diagnostic.fixable ?? false,
                    confidence: confidenceLabel(diagnostic, ruleMap),
                    fixExample: preview,
                    plugin: diagnostic.plugin ?? null,
                  };
                }),
                nearest: nearest.map((diagnostic) => ({
                  rule: diagnostic.rule,
                  line: diagnostic.line,
                  column: diagnostic.column,
                  message: diagnostic.message,
                })),
                ...(warnings.length > 0 ? { warnings } : {}),
              },
              null,
              2,
            ),
          );
          return;
        }

        logger.break();
        logger.log(`  ${highlighter.bold("svelte-doctor why")}`);
        logger.break();

        const headerLine = requestedLine ?? sorted[0]?.line ?? undefined;
        const headerLabel =
          requestedLine === null ? relativePath : `${relativePath}:${requestedLine}`;
        logger.log(
          `  ${formatFileLocation(
            sanitize(relativePath),
            absoluteFile,
            headerLine,
            parsed.column ?? undefined,
            `${headerLabel}${parsed.column ? `:${parsed.column}` : ""}`,
          )}`,
        );

        if (selected.length > 0) {
          logger.dim(
            `  ${selected.length} diagnostic${selected.length === 1 ? "" : "s"}  ·  ${sorted.length} in file`,
          );
        }

        if (sorted.length === 0) {
          logger.break();
          logger.success("  ✓ No diagnostics in this file.");
          logger.break();
          return;
        }

        if (selected.length === 0) {
          printNearest(nearest, absoluteFile, relativePath, requestedLine ?? 0);
          return;
        }

        let lastFrameLine: number | null = null;
        for (const diagnostic of selected) {
          // several rules can hit the same line; show its snippet only once
          const showFrame = flags.frame !== false && diagnostic.line !== lastFrameLine;
          printDiagnostic(diagnostic, ruleMap.get(diagnostic.rule), ruleMap, source, {
            frame: showFrame,
            context,
          });
          if (diagnostic.line > 0) lastFrameLine = diagnostic.line;
        }

        logger.break();
      } catch (error) {
        if (flags.json) {
          logger.json(
            JSON.stringify({ error: error instanceof Error ? error.message : "Unknown error" }),
          );
          process.exitCode = 1;
          return;
        }
        logger.error(`  Error: ${error instanceof Error ? error.message : "Unknown error"}`);
        process.exitCode = 1;
      }
    },
  );
