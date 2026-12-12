import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { scan, scanSource, type SourceScanResult } from "../core/scanner.js";
import { getFixConfidence, runApply } from "../core/apply.js";
import { runInteractiveFixes, sortDiagnosticsForInteractive } from "../core/interactive-fix.js";
import { loadProjectRules } from "../plugins/loader.js";
import { runFix } from "../agents/fix.js";
import { exportDiagnosticsForAi } from "../core/export.js";
import {
  buildGitHubAnnotations,
  buildHtmlReport,
  buildJunitReport,
  buildMarkdownReport,
  buildSarifReport,
  writeReport,
  writeSarifReport,
} from "../core/reporting.js";
import { logger, highlighter } from "../output/logger.js";
import { loadConfig } from "../project/config.js";
import { discoverProject, findProjectRoot } from "../project/discover.js";
import { filterBaselineDiagnostics, loadBaseline } from "../core/baseline.js";
import { printCategoryBreakdown, printDiagnostics, printSummary } from "../output/summary.js";
import { printDiagnosticsTable } from "../output/table.js";
import { loadScoreHistory } from "../core/history.js";
import { calculateScore } from "../core/score.js";
import { allRules } from "../rules/index.js";
import { RuleScopeError } from "../core/rule-scope.js";
import {
  VERSION,
  DEFAULT_COPY_MAX_DIAGNOSTICS,
  SVELTE_FILE_PATTERN,
  TS_FILE_PATTERN,
  IGNORED_DIRS,
} from "../constants.js";
import {
  parsePositiveInt,
  parseCopyOutput,
  parseCopyFormat,
  parseCheckFormat,
  parseFailOn,
  parseVerifyLevel,
  parseRuleList,
  parseCategoryList,
  parseSeverityList,
  getWorkspaceTargets,
  filterSelectedFilesForDirectory,
  resolveGitSelection,
} from "./utils.js";
import { renderTable, type TableColumn } from "../output/table.js";
import type {
  ApplyResult,
  CheckFormat,
  CopyFormat,
  CopyOutput,
  Diagnostic,
  ProjectInfo,
  ScanMeta,
  ScanOptions,
  ScoreResult,
  VerificationLevel,
  WorkspaceInfo,
} from "../types.js";

const shouldFail = (
  diagnostics: Diagnostic[],
  score: number,
  failOn: string,
  minScore: number,
  maxErrors = 0,
  maxWarnings = 0,
): boolean => {
  if (score < minScore) return true;
  const errors = diagnostics.filter((d) => d.severity === "error").length;
  const warnings = diagnostics.filter((d) => d.severity === "warning").length;
  if (maxErrors > 0 && errors > maxErrors) return true;
  if (maxWarnings > 0 && warnings > maxWarnings) return true;
  if (failOn === "never") return false;
  if (failOn === "warning") return diagnostics.length > 0;
  return errors > 0;
};

const prefixDiagnosticsForWorkspace = (
  workspace: WorkspaceInfo,
  diagnostics: Diagnostic[],
): Diagnostic[] =>
  diagnostics.map((d) => ({
    ...d,
    filePath: `${workspace.relativePath}/${d.filePath}`,
    workspace: workspace.name,
  }));

const buildWorkspaceReportContext = (
  directory: string,
  workspaces: WorkspaceInfo[],
  results: Array<{
    workspace: WorkspaceInfo;
    score: number;
    diagnostics: Diagnostic[];
    meta: ScanMeta;
  }>,
  diagnostics: Diagnostic[],
): { meta: ScanMeta; project: ProjectInfo; score: ScoreResult } => {
  const score = calculateScore(diagnostics);
  const affectedFiles = new Set(diagnostics.map((d) => d.filePath)).size;
  const sourceFileCount = results.reduce((s, e) => s + e.meta.totalFiles, 0);
  return {
    meta: {
      totalDiagnostics: diagnostics.length,
      suppressedCount: results.reduce((s, e) => s + e.meta.suppressedCount, 0),
      fixableCount: diagnostics.filter((d) => d.fixable === true).length,
      totalFiles: sourceFileCount,
      affectedFiles,
      elapsedMs: results.reduce((s, e) => s + e.meta.elapsedMs, 0),
      baselineApplied: results.some((e) => e.meta.baselineApplied),
      targetMode: results.some((e) => e.meta.targetMode === "subset") ? "subset" : "full",
    },
    project: {
      rootDirectory: directory,
      projectName: `${path.basename(directory)} (${workspaces.length} workspaces)`,
      svelteVersion: null,
      framework: "unknown",
      hasTypeScript: results.length > 0,
      hasPreprocess: false,
      sourceFileCount,
      usesRunes: false,
    },
    score,
  };
};

const printWorkspaceAggregate = (
  workspaces: WorkspaceInfo[],
  results: Array<{ workspace: WorkspaceInfo; score: number; diagnostics: Diagnostic[] }>,
  format: CheckFormat,
) => {
  logger.break();
  logger.log(`  ${highlighter.bold("Workspace Summary")}`);
  logger.break();
  if (format === "table") {
    const columns: TableColumn<(typeof results)[number]>[] = [
      { header: "Workspace", render: (e) => e.workspace.name },
      { header: "Path", render: (e) => e.workspace.relativePath },
      { header: "Score", align: "right", render: (e) => String(e.score) },
      {
        header: "Errors",
        align: "right",
        render: (e) => String(e.diagnostics.filter((d) => d.severity === "error").length),
      },
      {
        header: "Warnings",
        align: "right",
        render: (e) => String(e.diagnostics.filter((d) => d.severity === "warning").length),
      },
    ];
    for (const line of renderTable(columns, results)) logger.log(`  ${line}`);
  } else {
    for (const entry of results) {
      const errors = entry.diagnostics.filter((d) => d.severity === "error").length;
      const warnings = entry.diagnostics.filter((d) => d.severity === "warning").length;
      logger.log(
        `  ${highlighter.info(entry.workspace.name)} (${entry.workspace.relativePath})  score ${entry.score}  ${highlighter.error(`${errors} error${errors === 1 ? "" : "s"}`)}  ${highlighter.warn(`${warnings} warning${warnings === 1 ? "" : "s"}`)}`,
      );
    }
  }
  const scores = results.map((e) => e.score);
  const average =
    scores.length > 0 ? Math.round(scores.reduce((s, v) => s + v, 0) / scores.length) : 100;
  const worst = scores.length > 0 ? Math.min(...scores) : 100;
  logger.break();
  logger.log(
    `  Workspaces: ${workspaces.length}  Average score: ${average}  Worst score: ${worst}`,
  );
  logger.break();
};

const maybeEmitReports = (
  directory: string,
  diagnostics: Diagnostic[],
  flags: Record<string, unknown>,
) => {
  if (flags.githubAnnotations) {
    for (const line of buildGitHubAnnotations(diagnostics)) logger.log(line);
  }
  if (!flags.sarif) return null;
  const report = buildSarifReport(diagnostics, VERSION, directory, allRules);
  if (flags.sarifFile) {
    const p = writeSarifReport(flags.sarifFile as string, report, directory);
    logger.success(`  ✓ Wrote SARIF report to ${p}`);
    return report;
  }
  logger.json(JSON.stringify(report, null, 2));
  return report;
};

const maybeEmitRichReports = (
  directory: string,
  diagnostics: Diagnostic[],
  flags: Record<string, unknown>,
  context: { meta: ScanMeta; project: ProjectInfo; score: ScoreResult },
) => {
  const silent = flags.json === true || flags.score === true;
  const config = loadConfig(directory);
  const history = loadScoreHistory(directory).slice(-20);
  const htmlTarget =
    (flags.htmlFile as string) ??
    config?.reports?.html ??
    (flags.html ? ".svelte-doctor/report.html" : undefined);
  const junitTarget =
    (flags.junitFile as string) ??
    config?.reports?.junit ??
    (flags.junit ? ".svelte-doctor/junit.xml" : undefined);
  const markdownTarget =
    (flags.markdownFile as string) ??
    config?.reports?.markdown ??
    (flags.markdown ? ".svelte-doctor/report.md" : undefined);
  if (htmlTarget) {
    const c = buildHtmlReport(diagnostics, context.meta, context.project, context.score, history);
    const p = writeReport(htmlTarget, c, directory);
    if (!silent) logger.success(`  ✓ Wrote HTML report to ${p}`);
  }
  if (junitTarget) {
    const c = buildJunitReport(diagnostics, context.meta, context.project);
    const p = writeReport(junitTarget, c, directory);
    if (!silent) logger.success(`  ✓ Wrote JUnit report to ${p}`);
  }
  if (markdownTarget) {
    const c = buildMarkdownReport(
      diagnostics,
      context.meta,
      context.project,
      context.score,
      history,
    );
    const p = writeReport(markdownTarget, c, directory);
    if (!silent) logger.success(`  ✓ Wrote Markdown report to ${p}`);
  }
};

const readStdinSource = async (): Promise<string> => {
  const chunks: string[] = [];
  for await (const chunk of process.stdin) chunks.push(String(chunk));
  return chunks.join("");
};

// shared output path for `check --stdin` and single-file checks that have no
// package.json ancestor — same diagnostics payload as a normal scan, minus the
// project-level analyzers that need a full tree
const runSourceCheck = async (
  directory: string,
  result: SourceScanResult,
  flags: Record<string, unknown>,
  exitPolicy: { failOn: string; minScore: number; maxErrors: number; maxWarnings: number },
): Promise<void> => {
  let diagnostics = result.diagnostics;
  let scoreResult = result.scoreResult;
  let suppressedCount = result.meta.suppressedCount;

  if (flags.baseline === true) {
    const baselineResult = filterBaselineDiagnostics(diagnostics, loadBaseline(directory));
    diagnostics = baselineResult.diagnostics;
    suppressedCount = baselineResult.suppressedCount;
    scoreResult = calculateScore(diagnostics);
  }

  const meta = { ...result.meta, suppressedCount };
  const silent = flags.json === true || flags.score === true;

  if (!silent) {
    for (const warning of result.warnings) logger.dim(`  ⚠ ${warning}`);
  }

  if (flags.json) {
    logger.json(
      JSON.stringify(
        {
          version: VERSION,
          score: scoreResult.score,
          label: scoreResult.label,
          totalPenalty: scoreResult.totalPenalty,
          totalFiles: meta.totalFiles,
          affectedFiles: meta.affectedFiles,
          errors: diagnostics.filter((d) => d.severity === "error").length,
          warnings: diagnostics.filter((d) => d.severity === "warning").length,
          suppressedCount: meta.suppressedCount,
          fixableCount: meta.fixableCount,
          categoryBreakdown: scoreResult.categoryBreakdown,
          elapsedMs: meta.elapsedMs,
          targetMode: meta.targetMode,
          diagnostics: diagnostics.map((d) => ({
            rule: d.rule,
            severity: d.severity,
            category: d.category,
            message: d.message,
            help: d.help,
            file: d.filePath,
            line: d.line,
            column: d.column,
            fingerprint: d.fingerprint,
            fixable: d.fixable ?? false,
            ...(d.suggestedFix ? { suggestedFix: d.suggestedFix } : {}),
            plugin: d.plugin ?? null,
          })),
        },
        null,
        2,
      ),
    );
  } else if (flags.score) {
    logger.log(String(scoreResult.score));
  } else {
    logger.break();
    if (diagnostics.length === 0) {
      logger.success("  ✓ No issues found! Your codebase is clean.");
    } else if (flags.format === "table") {
      printDiagnosticsTable(diagnostics, { projectRoot: directory });
    } else {
      printDiagnostics(diagnostics, { projectRoot: directory });
    }
    printSummary(diagnostics, meta.elapsedMs, scoreResult, meta.totalFiles, meta);
    printCategoryBreakdown(scoreResult.categoryBreakdown);
    logger.break();
  }

  if (flags.copy) {
    await exportDiagnosticsForAi(directory, diagnostics, {
      enabled: true,
      output: flags.copyOutput as CopyOutput,
      filePath: flags.copyFile as string,
      maxDiagnostics: parsePositiveInt(flags.copyMax as string, "copy max"),
      errorsOnly: (flags.copyErrorsOnly as boolean) ?? false,
      format: flags.copyFormat as CopyFormat,
    });
  }

  maybeEmitReports(directory, diagnostics, flags);
  maybeEmitRichReports(directory, diagnostics, flags, {
    meta,
    project: result.projectInfo,
    score: scoreResult,
  });

  if (
    shouldFail(
      diagnostics,
      scoreResult.score,
      exitPolicy.failOn,
      exitPolicy.minScore,
      exitPolicy.maxErrors,
      exitPolicy.maxWarnings,
    )
  )
    process.exitCode = 1;
};

export const checkCommand = new Command("check")
  .description(
    "Scan source, Svelte compiler output, and build artifacts for issues and output a health score",
  )
  .argument("[directory]", "project directory, or a single source file to scan", ".")
  .option("--no-lint", "skip lint rules")
  .option("--no-dead-code", "skip dead code detection")
  .option("--no-cache", "disable scan cache for this run")
  .option("--incremental", "scan only files changed relative to HEAD")
  .option("--score", "output only the numeric score (CI mode)")
  .option("--json", "output machine-readable JSON (for AI agents and scripts)")
  .option("--format <format>", "output format: text or table", parseCheckFormat, "text")
  .option("--copy", "export diagnostics in an AI-friendly format")
  .option(
    "--copy-output <target>",
    "copy target: clipboard, stdout, or file",
    parseCopyOutput,
    "clipboard",
  )
  .option("--copy-file <path>", "write AI export to a file inside the scanned project root")
  .option(
    "--copy-max <count>",
    "maximum diagnostics to include in copy/export output",
    String(DEFAULT_COPY_MAX_DIAGNOSTICS),
  )
  .option("--copy-errors-only", "export only error diagnostics in copy/export output")
  .option("--copy-format <format>", "copy format: prompt or raw", parseCopyFormat, "prompt")
  .option("--baseline", "suppress diagnostics that exist in .svelte-doctor/baseline.json")
  .option("--sarif", "emit SARIF output")
  .option("--sarif-file <path>", "write SARIF output to a file")
  .option("--html", "write an interactive HTML report")
  .option("--html-file <path>", "write HTML report to a file")
  .option("--junit", "write a JUnit XML report")
  .option("--junit-file <path>", "write JUnit XML report to a file")
  .option("--markdown", "write a Markdown report")
  .option("--markdown-file <path>", "write Markdown report to a file")
  .option("--github-annotations", "emit GitHub Actions annotation commands")
  .option("--fail-on <mode>", "exit policy: never, error, or warning", parseFailOn, "error")
  .option("--min-score <score>", "fail when score drops below this threshold", "0")
  .option("--max-errors <count>", "fail when error count exceeds this threshold", "0")
  .option("--max-warnings <count>", "fail when warning count exceeds this threshold", "0")
  .option("--ratchet", "fail when the score drops compared to the last recorded run")
  .option("--changed", "scan changed files relative to HEAD")
  .option("--staged", "scan staged files only")
  .option("--since <ref>", "scan files changed since the given git ref")
  .option("--all-workspaces", "scan every package.json workspace")
  .option("--workspace <name>", "scan a specific workspace by name or relative path")
  .option("--fix", "apply deterministic auto-fixes after scan")
  .option("--diff", "with --fix: preview unified diffs for automatic fixes")
  .option("--fix-ai", "also run AI agent fix after deterministic fixes")
  .option("--interactive", "with --fix: confirm each fix individually [y/n/a/q]")
  .option("--dry-run", "with --fix: preview fixes without writing files")
  .option("--rules <csv>", "with --fix: limit deterministic fixes to comma-separated rules")
  .option("--errors-only", "with --fix: fix only error-severity diagnostics")
  .option("--rule <csv>", "scan only these rules (comma-separated ids or names)")
  .option("--category <csv>", "scan only these rule categories (comma-separated)")
  .option("--severity <level>", "scan only this severity: error or warning")
  .option(
    "--verify-level <level>",
    "verification depth for AI fixes: diagnostics, typecheck, tests, or full",
    parseVerifyLevel,
    "diagnostics",
  )
  .option("--max-files <count>", "maximum diagnostics to include in AI agent batch", "50")
  .option("--jobs <count>", "number of parallel scan workers (0 = auto)", "1")
  .option("--time-rules", "report cumulative wall-clock time per rule")
  .option("--stdin", "read source from stdin instead of scanning the project")
  .option(
    "--stdin-filename <name>",
    "filename reported for --stdin input (drives path-based rules and file kind)",
  )
  .action(async (directory: string, flags: Record<string, unknown>) => {
    try {
      let resolvedDir = path.resolve(directory);
      const minScore = parsePositiveInt(flags.minScore as string, "min score");
      const maxErrors = parsePositiveInt(flags.maxErrors as string, "max errors");
      const maxWarnings = parsePositiveInt(flags.maxWarnings as string, "max warnings");

      // a file path anchors the scan to its project root and targets that file only
      let explicitFile: string | null = null;
      if (flags.stdin !== true) {
        try {
          if (fs.lstatSync(resolvedDir).isFile()) explicitFile = resolvedDir;
        } catch {
          /* missing path: validateDirectory reports it below */
        }
      }
      let orphanFile: string | null = null;
      if (explicitFile !== null) {
        if (!SVELTE_FILE_PATTERN.test(explicitFile) && !TS_FILE_PATTERN.test(explicitFile)) {
          throw new Error(
            `check accepts a project directory or a .svelte/.ts/.js file: "${directory}"`,
          );
        }
        const root = findProjectRoot(path.dirname(explicitFile));
        if (root !== null) {
          resolvedDir = root;
          const relativeToRoot = path.relative(resolvedDir, explicitFile);
          if (relativeToRoot.split(/[\\/]/).some((segment) => IGNORED_DIRS.has(segment))) {
            throw new Error(
              `"${directory}" is inside an ignored directory (node_modules, dist, .svelte-kit, ...).`,
            );
          }
        } else {
          orphanFile = explicitFile;
        }
      }

      // config.ci supplies defaults; an explicit CLI flag always wins
      const ciConfig = loadConfig(resolvedDir)?.ci;
      const fromCli = (name: string) => checkCommand.getOptionValueSource(name) === "cli";
      const failOn = fromCli("failOn")
        ? (flags.failOn as string)
        : (ciConfig?.failOn ?? (flags.failOn as string));
      const effectiveMinScore = fromCli("minScore") ? minScore : (ciConfig?.minScore ?? minScore);
      const effectiveMaxErrors = fromCli("maxErrors")
        ? maxErrors
        : (ciConfig?.maxErrors ?? maxErrors);
      const effectiveMaxWarnings = fromCli("maxWarnings")
        ? maxWarnings
        : (ciConfig?.maxWarnings ?? maxWarnings);
      const jobs = parsePositiveInt(flags.jobs as string, "jobs");
      // scan-time scope; config.rules.categories fills in when no flag is given
      const scanScope: Pick<ScanOptions, "rules" | "categories" | "severities"> = {};
      if (flags.rule) {
        const rules = parseRuleList(flags.rule as string);
        if (rules.length > 0) scanScope.rules = rules;
      }
      if (flags.category) {
        const categories = parseCategoryList(flags.category as string);
        if (categories.length > 0) scanScope.categories = categories;
      }
      if (flags.severity) {
        const severities = parseSeverityList(flags.severity as string);
        if (severities.length > 0) scanScope.severities = severities;
      }
      const previousRatchetScore = flags.ratchet
        ? loadScoreHistory(resolvedDir).at(-1)?.score
        : undefined;
      const exitPolicy = {
        failOn,
        minScore: effectiveMinScore,
        maxErrors: effectiveMaxErrors,
        maxWarnings: effectiveMaxWarnings,
      };

      // stdin mode: lint piped source through the same rule pipeline,
      // using the directory argument (default: cwd) as project context
      if (flags.stdin === true) {
        let argIsFile = false;
        try {
          argIsFile = fs.lstatSync(resolvedDir).isFile();
        } catch {
          /* directory arg missing: still fine as scan context */
        }
        if (argIsFile) {
          throw new Error(
            "--stdin reads source from stdin; pass a project directory for context, not a file.",
          );
        }
        if (flags.fix || flags.fixAi || flags.interactive || flags.dryRun || flags.diff) {
          throw new Error(
            "--stdin cannot be combined with fix options; there is no file to write back to.",
          );
        }
        if (process.stdin.isTTY) {
          throw new Error(
            "--stdin expects piped source (e.g. cat App.svelte | svelte-doctor check --stdin).",
          );
        }
        const displayPath = (flags.stdinFilename as string) || "<stdin>.svelte";
        const source = await readStdinSource();
        if (source.trim().length === 0) throw new Error("No input received on stdin.");
        const result = await scanSource({
          projectRoot: resolvedDir,
          filePath: displayPath,
          displayPath,
          source,
          lint: flags.lint as boolean,
          ...scanScope,
        });
        await runSourceCheck(resolvedDir, result, flags, exitPolicy);
        return;
      }

      // a file outside any package.json tree gets a standalone single-file scan
      if (orphanFile !== null) {
        const result = await scanSource({
          projectRoot: path.dirname(orphanFile),
          filePath: orphanFile,
          displayPath: path.basename(orphanFile),
          lint: flags.lint as boolean,
          ...scanScope,
        });
        await runSourceCheck(path.dirname(orphanFile), result, flags, exitPolicy);
        return;
      }

      const selectedFiles = explicitFile
        ? [explicitFile]
        : resolveGitSelection(resolvedDir, {
            changed: flags.changed === true || flags.incremental === true,
            staged: flags.staged as boolean | undefined,
            since: flags.since as string | undefined,
          });
      const incremental = flags.incremental === true;
      const workspaces = getWorkspaceTargets(
        resolvedDir,
        flags.workspace as string | undefined,
        flags.allWorkspaces as boolean | undefined,
      );
      const sarifStdoutMode =
        flags.sarif === true && !flags.sarifFile && !flags.json && !flags.score;
      const shouldFix = (flags.fix as boolean) ?? false;
      const shouldFixAi = (flags.fixAi as boolean) ?? false;
      const dryRun = (flags.dryRun as boolean) ?? false;
      const fixRules = (flags.rules as string)
        ?.split(",")
        .map((r) => r.trim())
        .filter(Boolean);
      const errorsOnly = (flags.errorsOnly as boolean) ?? false;
      const silentMode = flags.json === true || flags.score === true || sarifStdoutMode;

      if (flags.copy && (flags.json || flags.score) && flags.copyOutput !== "file") {
        throw new Error("Use --copy-output file when combining --copy with --json or --score.");
      }

      // fix not supported in workspace mode — scan+report only
      if (workspaces.length > 0) {
        const aggregateResults: Array<{
          workspace: WorkspaceInfo;
          score: number;
          diagnostics: Diagnostic[];
          meta: ScanMeta;
        }> = [];
        const prefixedDiagnostics: Diagnostic[] = [];
        for (const workspace of workspaces) {
          const result = await scan(workspace.directory, {
            lint: flags.lint as boolean,
            deadCode: flags.deadCode as boolean,
            cache: flags.cache as boolean,
            incremental,
            quiet: true,
            ...scanScope,
            baseline: (flags.baseline as boolean) ?? false,
            targetFiles: filterSelectedFilesForDirectory(workspace.directory, selectedFiles),
            jobs,
          });
          aggregateResults.push({
            workspace,
            score: result.scoreResult.score,
            diagnostics: result.diagnostics,
            meta: result.meta,
          });
          prefixedDiagnostics.push(...prefixDiagnosticsForWorkspace(workspace, result.diagnostics));
        }
        const worstScore =
          aggregateResults.length > 0 ? Math.min(...aggregateResults.map((e) => e.score)) : 100;
        if (flags.json) {
          logger.json(
            JSON.stringify(
              {
                version: VERSION,
                workspaces: aggregateResults.map((e) => ({
                  name: e.workspace.name,
                  directory: e.workspace.relativePath,
                  score: e.score,
                  errors: e.diagnostics.filter((d) => d.severity === "error").length,
                  warnings: e.diagnostics.filter((d) => d.severity === "warning").length,
                })),
                diagnostics: prefixedDiagnostics,
                worstScore,
              },
              null,
              2,
            ),
          );
        } else if (flags.score) {
          logger.log(String(worstScore));
        } else if (!sarifStdoutMode) {
          printWorkspaceAggregate(workspaces, aggregateResults, flags.format as CheckFormat);
        }
        if (flags.copy) {
          await exportDiagnosticsForAi(resolvedDir, prefixedDiagnostics, {
            enabled: true,
            output: flags.copyOutput as CopyOutput,
            filePath: flags.copyFile as string,
            maxDiagnostics: parsePositiveInt(flags.copyMax as string, "copy max"),
            errorsOnly: (flags.copyErrorsOnly as boolean) ?? false,
            format: flags.copyFormat as CopyFormat,
          });
        }
        maybeEmitReports(resolvedDir, prefixedDiagnostics, flags);
        maybeEmitRichReports(
          resolvedDir,
          prefixedDiagnostics,
          flags,
          buildWorkspaceReportContext(
            resolvedDir,
            workspaces,
            aggregateResults,
            prefixedDiagnostics,
          ),
        );
        if (
          aggregateResults.some((e) =>
            shouldFail(
              e.diagnostics,
              e.score,
              failOn,
              effectiveMinScore,
              effectiveMaxErrors,
              effectiveMaxWarnings,
            ),
          ) ||
          (flags.ratchet === true &&
            previousRatchetScore !== undefined &&
            Math.min(...aggregateResults.map((e) => e.score)) < previousRatchetScore)
        )
          process.exitCode = 1;
        return;
      }

      if (!silentMode) {
        logger.break();
        logger.log(`  ${highlighter.bold("svelte-doctor")} v${VERSION}`);
        logger.break();
      }

      // Initial scan
      const inFixMode = shouldFix || shouldFixAi;
      const beforeResult = await scan(resolvedDir, {
        lint: flags.lint as boolean,
        deadCode: flags.deadCode as boolean,
        cache: flags.cache as boolean,
        incremental,
        scoreOnly: !inFixMode ? (flags.score as boolean) : false,
        json: !inFixMode ? (flags.json as boolean) : false,
        format: flags.format as CheckFormat,
        quiet: sarifStdoutMode || inFixMode,
        ...scanScope,
        baseline: (flags.baseline as boolean) ?? false,
        targetFiles: filterSelectedFilesForDirectory(resolvedDir, selectedFiles),
        jobs,
        timeRules: flags.timeRules === true,
      });

      // When not in fix mode, scan() already handles all output. Early return.
      if (!inFixMode) {
        if (flags.copy) {
          await exportDiagnosticsForAi(resolvedDir, beforeResult.diagnostics, {
            enabled: true,
            output: flags.copyOutput as CopyOutput,
            filePath: flags.copyFile as string,
            maxDiagnostics: parsePositiveInt(flags.copyMax as string, "copy max"),
            errorsOnly: (flags.copyErrorsOnly as boolean) ?? false,
            format: flags.copyFormat as CopyFormat,
          });
        }
        const project = discoverProject(resolvedDir);
        maybeEmitReports(resolvedDir, beforeResult.diagnostics, flags);
        maybeEmitRichReports(resolvedDir, beforeResult.diagnostics, flags, {
          meta: beforeResult.meta,
          project,
          score: beforeResult.scoreResult,
        });
        const earlyRatchetFailed =
          flags.ratchet === true &&
          previousRatchetScore !== undefined &&
          beforeResult.scoreResult.score < previousRatchetScore;
        if (
          shouldFail(
            beforeResult.diagnostics,
            beforeResult.scoreResult.score,
            failOn,
            effectiveMinScore,
            effectiveMaxErrors,
            effectiveMaxWarnings,
          ) ||
          earlyRatchetFailed
        )
          process.exitCode = 1;
        return;
      }

      const beforeScore = beforeResult.scoreResult.score;
      const beforeErrors = beforeResult.diagnostics.filter((d) => d.severity === "error").length;
      const beforeWarnings = beforeResult.diagnostics.filter(
        (d) => d.severity === "warning",
      ).length;

      // Store before state for --score mode and AI fix
      let currentDiagnostics = beforeResult.diagnostics;
      let appliedFixRules: string[] = [];
      let fixChangedFiles = 0;
      let fixDiagnosticsConsidered = 0;
      let aiFixResult: { errorsIncreased?: boolean; verificationPassed?: boolean } | null = null;
      let applyFixConfidence: ApplyResult["fixConfidence"] | null = null;

      // --fix: deterministic auto-fixes
      if (shouldFix) {
        const interactive = (flags.interactive as boolean) ?? false;
        const fixDiagnostics = errorsOnly
          ? currentDiagnostics.filter((d) => d.fixable === true && d.severity === "error")
          : currentDiagnostics.filter((d) => d.fixable === true);

        if (fixDiagnostics.length === 0) {
          if (!silentMode && !shouldFixAi) {
            logger.break();
            logger.log(`  ${highlighter.dim("No auto-fixable issues found.")}`);
            logger.break();
          }
        } else if (interactive) {
          const { rules } = await loadProjectRules(resolvedDir, loadConfig(resolvedDir));
          const ruleMap = new Map(rules.map((r) => [r.id ?? r.name, r]));
          // --rules applies to interactive fixes too; match by id or bare rule name
          const scopedDiagnostics = fixRules?.length
            ? fixDiagnostics.filter(
                (d) =>
                  fixRules.includes(d.rule) || fixRules.includes(ruleMap.get(d.rule)?.name ?? ""),
              )
            : fixDiagnostics;
          const sortedDiagnostics = sortDiagnosticsForInteractive(scopedDiagnostics);

          const interactiveResult = await runInteractiveFixes(
            resolvedDir,
            sortedDiagnostics,
            ruleMap,
            !dryRun,
          );

          if (interactiveResult.aborted) {
            if (!silentMode) {
              logger.break();
              logger.warn("  Interactive fix aborted. No changes applied.");
              logger.break();
            }
            return;
          }

          appliedFixRules = [...new Set(interactiveResult.files.flatMap((f) => f.appliedRules))];
          fixChangedFiles = interactiveResult.changedFiles;
          fixDiagnosticsConsidered = scopedDiagnostics.length;
          applyFixConfidence = { "auto-safe": 0, "review-needed": 0, manual: 0 };
          for (const d of scopedDiagnostics) applyFixConfidence[getFixConfidence(d, ruleMap)]++;

          if (!silentMode) {
            const skippedCount = sortedDiagnostics.length - interactiveResult.applied.length;
            logger.break();
            logger.log(`  ${highlighter.bold("Interactive Fix Summary")}`);
            logger.break();
            logger.log(
              `  ${highlighter.success(`${interactiveResult.applied.length} applied`)}, ${highlighter.dim(`${skippedCount} skipped`)}`,
            );
            logger.break();
          }

          if (!dryRun && interactiveResult.changedFiles > 0) {
            const afterResult = await scan(resolvedDir, {
              lint: flags.lint as boolean,
              deadCode: flags.deadCode as boolean,
              cache: flags.cache as boolean,
              quiet: true,
              ...scanScope,
              baseline: (flags.baseline as boolean) ?? false,
              targetFiles: filterSelectedFilesForDirectory(resolvedDir, selectedFiles),
              jobs,
            });
            currentDiagnostics = afterResult.diagnostics;
          }
        } else {
          const applyResult = await runApply(resolvedDir, {
            write: !dryRun,
            dryRun,
            rules: fixRules,
            errorsOnly,
            targetFiles: filterSelectedFilesForDirectory(resolvedDir, selectedFiles),
            json: false,
          });

          appliedFixRules = applyResult.appliedRules;
          fixChangedFiles = applyResult.changedFiles;
          fixDiagnosticsConsidered = applyResult.diagnosticsConsidered;
          applyFixConfidence = applyResult.fixConfidence;

          if (!silentMode) {
            logger.break();
            logger.log(`  ${highlighter.bold(dryRun ? "Auto-fix Preview" : "Auto-fix")}`);
            logger.break();

            if (applyResult.changedFiles > 0) {
              for (const rule of applyResult.appliedRules) {
                const filesForRule = applyResult.files.filter((f) => f.appliedRules.includes(rule));
                logger.log(
                  `  ${highlighter.success("✓")} ${rule}  ${dryRun ? "would fix" : "fixed"} in ${filesForRule.length} file${filesForRule.length === 1 ? "" : "s"}`,
                );
              }
              if (flags.diff === true) {
                for (const file of applyResult.files) {
                  if (file.diff) {
                    logger.break();
                    logger.log(file.diff);
                  }
                }
              }
            } else {
              logger.log(`  ${highlighter.dim("No changes applied.")}`);
            }
            logger.break();
          }

          // Re-scan after fixes (only if files were written and not dry-run)
          if (!dryRun && applyResult.changedFiles > 0) {
            const afterResult = await scan(resolvedDir, {
              lint: flags.lint as boolean,
              deadCode: flags.deadCode as boolean,
              cache: flags.cache as boolean,
              quiet: true,
              ...scanScope,
              baseline: (flags.baseline as boolean) ?? false,
              targetFiles: filterSelectedFilesForDirectory(resolvedDir, selectedFiles),
              jobs,
            });
            currentDiagnostics = afterResult.diagnostics;
          }
        }
      }

      // --fix-ai: AI agent fix on remaining diagnostics (implies --fix ran)
      if (shouldFixAi) {
        const aiDiagnostics = errorsOnly
          ? currentDiagnostics.filter((d) => d.severity === "error")
          : currentDiagnostics;

        if (aiDiagnostics.length === 0) {
          if (!silentMode) {
            logger.log(`  ${highlighter.success("✓ No remaining issues for AI fix.")}`);
            logger.break();
          }
        } else {
          const maxFiles = parsePositiveInt(flags.maxFiles as string, "max files");
          aiFixResult = await runFix(resolvedDir, aiDiagnostics, {
            agentOverride: flags.agent as string,
            unsafeAgentExec: (flags.unsafeAgentExec as boolean) ?? false,
            dryRunPrompt: false,
            verifyLevel: flags.verifyLevel as VerificationLevel,
            maxFiles: maxFiles > 0 ? maxFiles : 50,
          });

          // Re-scan after AI fixes
          const afterResult = await scan(resolvedDir, {
            lint: flags.lint as boolean,
            deadCode: flags.deadCode as boolean,
            cache: flags.cache as boolean,
            quiet: true,
            ...scanScope,
            baseline: (flags.baseline as boolean) ?? false,
            targetFiles: filterSelectedFilesForDirectory(resolvedDir, selectedFiles),
            jobs,
          });
          currentDiagnostics = afterResult.diagnostics;
        }
      }

      // Final state
      const finalScore = calculateScore(currentDiagnostics).score;
      const finalErrors = currentDiagnostics.filter((d) => d.severity === "error").length;
      const finalWarnings = currentDiagnostics.filter((d) => d.severity === "warning").length;
      const wasFixed = (shouldFix || shouldFixAi) && !dryRun;

      // Export, reports use final diagnostics
      if (flags.copy) {
        await exportDiagnosticsForAi(resolvedDir, currentDiagnostics, {
          enabled: true,
          output: flags.copyOutput as CopyOutput,
          filePath: flags.copyFile as string,
          maxDiagnostics: parsePositiveInt(flags.copyMax as string, "copy max"),
          errorsOnly: (flags.copyErrorsOnly as boolean) ?? false,
          format: flags.copyFormat as CopyFormat,
        });
      }
      const project = discoverProject(resolvedDir);
      maybeEmitReports(resolvedDir, currentDiagnostics, flags);
      maybeEmitRichReports(resolvedDir, currentDiagnostics, flags, {
        meta: beforeResult.meta,
        project,
        score: calculateScore(currentDiagnostics),
      });

      // Print before/after comparison if fixes were applied and not silent
      if (wasFixed && !silentMode) {
        logger.break();
        const scoreDiff = finalScore - beforeScore;
        const errorDiff = beforeErrors - finalErrors;
        const warningDiff = beforeWarnings - finalWarnings;
        const arrow =
          scoreDiff >= 0 ? highlighter.success(`+${scoreDiff}`) : highlighter.error(`${scoreDiff}`);
        logger.log(
          `  After fix: Score ${finalScore}/100 (${beforeResult.scoreResult.label} → ${calculateScore(currentDiagnostics).label})  ${arrow}`,
        );
        if (errorDiff > 0)
          logger.log(
            `  ${highlighter.success(`-${errorDiff} error${errorDiff === 1 ? "" : "s"}`)}  (${beforeErrors} → ${finalErrors})`,
          );
        if (warningDiff > 0)
          logger.log(
            `  ${highlighter.success(`-${warningDiff} warning${warningDiff === 1 ? "" : "s"}`)}  (${beforeWarnings} → ${finalWarnings})`,
          );
        logger.break();

        if (finalErrors > 0 && !shouldFixAi) {
          logger.log(
            `  Run ${highlighter.bold("svelte-doctor check --fix-ai")} for AI-assisted fixes on remaining issues.`,
          );
          logger.break();
        }
      }

      // JSON output includes fix info
      if (flags.json && wasFixed) {
        logger.json(
          JSON.stringify(
            {
              version: VERSION,
              score: finalScore,
              diagnostics: currentDiagnostics,
              fix: {
                deterministic: shouldFix
                  ? {
                      appliedRules: appliedFixRules,
                      changedFiles: fixChangedFiles,
                      diagnosticsConsidered: fixDiagnosticsConsidered,
                      ...(applyFixConfidence ? { fixConfidence: applyFixConfidence } : {}),
                      dryRun,
                    }
                  : null,
                ai: shouldFixAi ? aiFixResult : null,
              },
              before: { score: beforeScore, errors: beforeErrors, warnings: beforeWarnings },
              after: { score: finalScore, errors: finalErrors, warnings: finalWarnings },
            },
            null,
            2,
          ),
        );
        return;
      }

      if (flags.json && !wasFixed) {
        logger.json(
          JSON.stringify(
            {
              version: VERSION,
              score: finalScore,
              diagnostics: currentDiagnostics,
              label: calculateScore(currentDiagnostics).label,
              ...(shouldFix && dryRun
                ? {
                    fix: {
                      deterministic: {
                        appliedRules: appliedFixRules,
                        changedFiles: fixChangedFiles,
                        diagnosticsConsidered: fixDiagnosticsConsidered,
                        ...(applyFixConfidence ? { fixConfidence: applyFixConfidence } : {}),
                        dryRun: true,
                      },
                    },
                  }
                : {}),
            },
            null,
            2,
          ),
        );
        return;
      }

      if (flags.score) {
        logger.log(String(finalScore));
        return;
      }

      const ratchetFailed =
        flags.ratchet === true &&
        previousRatchetScore !== undefined &&
        finalScore < previousRatchetScore;
      if (
        shouldFail(
          currentDiagnostics,
          finalScore,
          failOn,
          effectiveMinScore,
          effectiveMaxErrors,
          effectiveMaxWarnings,
        ) ||
        ratchetFailed
      )
        process.exitCode = 1;
    } catch (error) {
      // invalid --rule/--category/--severity values are usage errors: exit 2
      const exitCode = error instanceof RuleScopeError ? 2 : 1;
      if (flags.json) {
        logger.json(
          JSON.stringify({ error: error instanceof Error ? error.message : "Unknown error" }),
        );
        process.exit(exitCode);
        return;
      }
      if (error instanceof Error) logger.error(`  Error: ${error.message}`);
      process.exit(exitCode);
    }
  });
