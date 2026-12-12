import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { SCAN_CACHE_VERSION, VERSION } from "../constants.js";
import { allRules } from "../rules/index.js";
import { loadProjectRules } from "../plugins/loader.js";
import type {
  Diagnostic,
  FileKind,
  ProjectFileManifest,
  ProjectInfo,
  Rule,
  RuleContext,
  RuleTiming,
  ScanCacheData,
  ScanCacheEntry,
  ScanMeta,
  ScanOptions,
  ScanResult,
  SvelteDoctorConfig,
} from "../types.js";
import { calculateScore } from "./score.js";
import { saveScoreHistory } from "./history.js";
import { applySeverityOverrides, filterIgnored } from "./filter.js";
import {
  assertRuleScope,
  filterDiagnosticsByScope,
  filterRulesByScope,
  normalizeRuleCategories,
  normalizeSeverities,
  type RuleScope,
} from "./rule-scope.js";
import { runDeadCodeAnalysis } from "./deadcode.js";
import {
  buildDeadCodeSignature,
  buildRulesSignature,
  getFileStatSignature,
  loadScanCache,
  matchesCacheEntry,
  pruneCacheToManifest,
  saveScanCache,
} from "./cache.js";
import { attachDiagnosticMetadata, countFixableDiagnostics } from "./diagnostics.js";
import { filterBaselineDiagnostics, loadBaseline } from "./baseline.js";
import { filterSuppressedByFile, filterSuppressedBySource } from "./suppressions.js";
import { analyzeBuildArtifacts } from "./artifacts.js";
import { analyzeImageAssets } from "./images.js";
import { analyzeGlobalCss } from "./css-deadcode.js";
import { auditRenderedHtml } from "./a11y-runtime.js";
import { evaluateBudget } from "./budget.js";
import { analyzeI18n } from "./i18n.js";
import { collectProjectFiles } from "../fs/walker.js";
import { toPosix } from "../fs/normalize.js";
import { validateDirectory } from "../fs/validate.js";
import {
  detectRunesUsage,
  discoverProject,
  formatFrameworkName,
  sourceUsesRunes,
} from "../project/discover.js";
import { loadConfig } from "../project/config.js";
import {
  parseSvelteFile,
  parseScriptFile,
  parseSvelteSource,
  parseScriptSource,
} from "../parser/svelte.js";
import { highlighter, logger } from "../output/logger.js";
import { printCategoryBreakdown, printDiagnostics, printSummary } from "../output/summary.js";
import { printDiagnosticsTable } from "../output/table.js";
import { spinner } from "../output/spinner.js";
import {
  buildFixableSummary,
  estimateFixTime,
  getPriorityFiles,
  calculateRegressionRisk,
} from "./fix-metrics.js";
import { buildIgnoreSuggestions } from "./ignores.js";
import { estimateBundleImpact, summarizeBundleImpact } from "./impact.js";

const completeStep = (message: string) => {
  spinner(message).start().succeed(message);
};

// keep sub-ms precision so cache-served phases report their real (tiny) time
// instead of rounding to 0
const roundMs = (ms: number): number => Math.round(ms * 10) / 10;

const shouldRunRule = (rule: Rule, fileKind: "svelte" | "script"): boolean => {
  const appliesTo = rule.appliesTo ?? ["all"];
  return appliesTo.includes("all") || appliesTo.includes(fileKind);
};

const isServerOnlyFile = (filePath: string): boolean =>
  /(?:^|\/)(?:\+server|\+(?:page|layout)\.server)\.(?:ts|js)$/.test(filePath);

const isUniversalFile = (filePath: string): boolean => !isServerOnlyFile(filePath);

const buildSelectedManifest = (
  directory: string,
  manifest: ProjectFileManifest,
  targetFiles: string[] | undefined,
  incremental: boolean,
): ProjectFileManifest => {
  if (!incremental && (!targetFiles || targetFiles.length === 0)) {
    return manifest;
  }

  const selected = new Set((targetFiles ?? []).map((file) => path.resolve(file)));
  const svelteFiles = manifest.svelteFiles.filter((file) => selected.has(path.resolve(file)));
  const scriptFiles = manifest.scriptFiles.filter((file) => selected.has(path.resolve(file)));

  return {
    svelteFiles,
    scriptFiles,
    sourceFileCount: svelteFiles.length + scriptFiles.length,
  };
};

// accumulate one rule's cost into the shared timing map
export const recordRuleTiming = (
  timings: Map<string, RuleTiming>,
  ruleId: string,
  elapsedMs: number,
  diagnosticCount: number,
): void => {
  const entry = timings.get(ruleId) ?? { totalMs: 0, diagnostics: 0 };
  entry.totalMs += elapsedMs;
  entry.diagnostics += diagnosticCount;
  timings.set(ruleId, entry);
};

const runFileRules = (
  ctx: RuleContext,
  fileKind: FileKind,
  rules: Rule[],
  warnings: string[],
  timings?: Map<string, RuleTiming>,
): Diagnostic[] => {
  const diagnostics: Diagnostic[] = [];
  for (const rule of rules) {
    if (!shouldRunRule(rule, fileKind)) continue;
    if (rule.requiresAst && !ctx.ast) continue;

    let ruleDiagnostics: Diagnostic[];
    const ruleStart = timings ? performance.now() : 0;
    try {
      ruleDiagnostics = rule.check(ctx);
    } catch (error) {
      if (timings) {
        recordRuleTiming(timings, rule.id ?? rule.name, performance.now() - ruleStart, 0);
      }
      // a faulty plugin rule must never abort the whole scan
      warnings.push(
        `Rule "${rule.id}"${rule.plugin ? ` (plugin "${rule.plugin}")` : ""} threw during check: ${error instanceof Error ? error.message : "unknown error"}`,
      );
      continue;
    }

    if (!Array.isArray(ruleDiagnostics)) continue;
    if (timings) {
      recordRuleTiming(
        timings,
        rule.id ?? rule.name,
        performance.now() - ruleStart,
        ruleDiagnostics.length,
      );
    }

    diagnostics.push(
      ...ruleDiagnostics.map((diagnostic) => ({
        ...diagnostic,
        rule: rule.id ?? rule.name,
        fixable: diagnostic.fixable ?? rule.autofixable ?? false,
        plugin: diagnostic.plugin ?? rule.plugin,
      })),
    );
  }

  return filterSuppressedBySource(diagnostics, ctx.source);
};

export const scanSingleFile = (
  fullPath: string,
  relativePath: string,
  projectInfo: ProjectInfo,
  rules: Rule[] = allRules,
  warnings: string[] = [],
  timings?: Map<string, RuleTiming>,
): Diagnostic[] => {
  const posixPath = toPosix(relativePath);
  const fileKind = fullPath.endsWith(".svelte") ? "svelte" : "script";
  const ctx =
    fileKind === "svelte"
      ? parseSvelteFile(fullPath, projectInfo)
      : parseScriptFile(fullPath, projectInfo);

  if (!ctx) return [];

  ctx.filePath = posixPath;
  ctx.analysisMeta = {
    ...ctx.analysisMeta,
    isServerOnly: isServerOnlyFile(posixPath),
    isUniversal: isUniversalFile(posixPath),
  };

  return runFileRules(ctx, fileKind, rules, warnings, timings);
};

type LintPassResult = {
  diagnostics: Diagnostic[];
  cache: ScanCacheData;
  ruleTimings: Map<string, RuleTiming>;
};

export const runLintPass = (
  directory: string,
  manifest: ProjectFileManifest,
  projectInfo: ProjectInfo,
  useCache: boolean,
  existingCache: ScanCacheData | undefined,
  rules: Rule[],
  warnings: string[] = [],
  pruneCache = true,
): LintPassResult => {
  const cache = existingCache ?? { version: SCAN_CACHE_VERSION, files: {} };
  const diagnostics: Diagnostic[] = [];
  const ruleTimings = new Map<string, RuleTiming>();
  const files = [...manifest.svelteFiles, ...manifest.scriptFiles];

  for (const file of files) {
    const relativePath = toPosix(path.relative(directory, file));

    if (useCache && matchesCacheEntry(cache.files[relativePath], file)) {
      diagnostics.push(...cache.files[relativePath].diagnostics);
      continue;
    }

    const fileDiagnostics = scanSingleFile(
      file,
      relativePath,
      projectInfo,
      rules,
      warnings,
      ruleTimings,
    );
    diagnostics.push(...fileDiagnostics);

    const signature = getFileStatSignature(file);
    if (!signature) continue;

    cache.files[relativePath] = {
      filePath: relativePath,
      mtimeMs: signature.mtimeMs,
      size: signature.size,
      diagnostics: fileDiagnostics,
    } satisfies ScanCacheEntry;
  }

  pruneCacheToManifest(cache, directory, manifest, pruneCache);

  return { diagnostics, cache, ruleTimings };
};

export const runLintPassParallel = async (
  directory: string,
  manifest: ProjectFileManifest,
  projectInfo: ProjectInfo,
  useCache: boolean,
  existingCache: ScanCacheData | undefined,
  _rules: Rule[],
  warnings: string[],
  jobs: number,
  userConfig: SvelteDoctorConfig | null,
  pruneCache = true,
  scope: RuleScope = {},
): Promise<LintPassResult> => {
  const { ScanWorkerPool } = await import("./scan-pool.js");

  const cache = existingCache ?? { version: SCAN_CACHE_VERSION, files: {} };
  const diagnostics: Diagnostic[] = [];
  const files = [...manifest.svelteFiles, ...manifest.scriptFiles];
  const filesToScan: string[] = [];
  const ruleTimings = new Map<string, RuleTiming>();

  for (const file of files) {
    const relativePath = toPosix(path.relative(directory, file));

    if (useCache && matchesCacheEntry(cache.files[relativePath], file)) {
      diagnostics.push(...cache.files[relativePath].diagnostics);
      continue;
    }

    filesToScan.push(file);
  }

  if (filesToScan.length > 0) {
    const effectiveJobs = Math.min(jobs, filesToScan.length);
    const pool = new ScanWorkerPool(directory, projectInfo, userConfig, effectiveJobs, scope);

    try {
      const results = await pool.scanAll(filesToScan, directory);

      for (const [relativePath, { diagnostics: fileDiagnostics, signature }] of results) {
        diagnostics.push(...fileDiagnostics);

        if (signature) {
          cache.files[relativePath] = {
            filePath: relativePath,
            mtimeMs: signature.mtimeMs,
            size: signature.size,
            diagnostics: fileDiagnostics,
          } satisfies ScanCacheEntry;
        }
      }

      warnings.push(...pool.getWarnings());
      for (const [ruleId, timing] of pool.getRuleTimings()) {
        recordRuleTiming(ruleTimings, ruleId, timing.totalMs, timing.diagnostics);
      }
    } finally {
      await pool.terminate();
    }
  }

  pruneCacheToManifest(cache, directory, manifest, pruneCache);

  return { diagnostics, cache, ruleTimings };
};

const getEffectiveOptions = (
  inputOptions: ScanOptions,
  userConfig: SvelteDoctorConfig | null,
): Required<Omit<ScanOptions, "targetFiles">> & Pick<ScanOptions, "targetFiles"> => ({
  lint: inputOptions.lint ?? userConfig?.lint ?? true,
  deadCode: inputOptions.deadCode ?? userConfig?.deadCode ?? true,
  deadCodeMode: inputOptions.deadCodeMode ?? userConfig?.watch?.deadCode ?? "full",
  cache: inputOptions.cache ?? userConfig?.cache ?? true,
  incremental: inputOptions.incremental ?? false,
  scoreOnly: inputOptions.scoreOnly ?? false,
  json: inputOptions.json ?? false,
  format: inputOptions.format ?? "text",
  quiet: inputOptions.quiet ?? false,
  targetFiles: inputOptions.targetFiles,
  rules: inputOptions.rules ?? [],
  // an explicit --rule list wins over the config category allowlist: combining
  // both can silently match nothing
  categories:
    inputOptions.categories ??
    (inputOptions.rules && inputOptions.rules.length > 0
      ? []
      : (userConfig?.rules?.categories ?? [])),
  severities: inputOptions.severities ?? [],
  baseline: inputOptions.baseline ?? false,
  failOn: inputOptions.failOn ?? "error",
  minScore: inputOptions.minScore ?? 0,
  jobs: inputOptions.jobs ?? 1,
  timeRules: inputOptions.timeRules ?? false,
});

const resolveJobs = (requested: number): number => {
  if (requested > 1) return requested;
  if (requested === 0) {
    const cpus =
      typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
    return Math.max(2, cpus || 4);
  }
  return 1;
};

export const scan = async (
  directory: string,
  inputOptions: ScanOptions = {},
): Promise<ScanResult> => {
  validateDirectory(directory);

  const startTime = performance.now();
  const userConfig = loadConfig(directory);
  const options = getEffectiveOptions(inputOptions, userConfig);
  const projectRules = await loadProjectRules(directory, userConfig);
  const ruleRuntimeWarnings: string[] = [];
  const silent = options.scoreOnly || options.json || options.quiet;
  const fullManifest = collectProjectFiles(directory);
  const selectedManifest = buildSelectedManifest(
    directory,
    fullManifest,
    options.targetFiles,
    options.incremental,
  );
  const targetMode =
    options.incremental || (options.targetFiles && options.targetFiles.length > 0)
      ? "subset"
      : "full";
  const notes: string[] = [];
  const phaseTimings: Record<string, number> = {};
  const discoveryStart = performance.now();
  const usesRunes = detectRunesUsage(fullManifest);
  const projectInfo = discoverProject(directory, fullManifest, { usesRunes });
  phaseTimings.discovery = roundMs(performance.now() - discoveryStart);

  if (!projectInfo.svelteVersion) {
    const emptyDiagnostics: Diagnostic[] = [];
    const emptyScore = calculateScore(emptyDiagnostics);
    const emptyMeta = {
      totalDiagnostics: 0,
      suppressedCount: 0,
      fixableCount: 0,
      totalFiles: 0,
      affectedFiles: 0,
      elapsedMs: Math.round(performance.now() - startTime),
      baselineApplied: false,
      targetMode,
    } as const;

    if (options.json) {
      logger.json(
        JSON.stringify(
          {
            version: VERSION,
            score: emptyScore.score,
            label: emptyScore.label,
            totalFiles: 0,
            affectedFiles: 0,
            errors: 0,
            warnings: 0,
            suppressedCount: 0,
            fixableCount: 0,
            categoryBreakdown: emptyScore.categoryBreakdown,
            elapsedMs: emptyMeta.elapsedMs,
            diagnostics: [],
            warning:
              "No Svelte dependency found in package.json. This project does not appear to be a Svelte project.",
            ...(notes.length > 0 ? { notes } : {}),
          },
          null,
          2,
        ),
      );
    } else if (options.scoreOnly) {
      logger.log(`${emptyScore.score}`);
    } else {
      logger.warn("  ⚠ No Svelte dependency found in package.json.");
      logger.dim("    This project does not appear to be a Svelte project.");
      logger.dim("    svelte-doctor is designed for Svelte/SvelteKit codebases.");
      logger.break();
      logger.dim(`  Add ${highlighter.info("svelte")} to your dependencies and try again.`);
      logger.break();
    }

    return { diagnostics: emptyDiagnostics, scoreResult: emptyScore, meta: emptyMeta };
  }

  // config.rules.categories and the CLI scan filters limit the rule set for
  // this scan, so the cache signature must be built from the same subset
  const scope: RuleScope = {
    rules: options.rules,
    categories: normalizeRuleCategories(options.categories),
    severities: normalizeSeverities(options.severities),
  };
  assertRuleScope(projectRules.rules, scope);
  const scopedRules = filterRulesByScope(projectRules.rules, scope);
  const rulesSignature = buildRulesSignature(scopedRules);
  const scanCache = options.cache
    ? loadScanCache(directory, rulesSignature)
    : { version: SCAN_CACHE_VERSION, files: {} };
  scanCache.rulesSignature = rulesSignature;

  if (!silent) {
    const frameworkLabel = formatFrameworkName(projectInfo.framework);
    const langLabel = projectInfo.hasTypeScript ? "TypeScript" : "JavaScript";
    completeStep(`Detecting framework. Found ${highlighter.info(frameworkLabel)}.`);
    completeStep(
      `Detecting Svelte version. Found ${highlighter.info(`Svelte ${projectInfo.svelteVersion}`)}.`,
    );
    completeStep(`Detecting language. Found ${highlighter.info(langLabel)}.`);
    completeStep(
      `Runes mode: ${projectInfo.usesRunes ? highlighter.info("Yes") : "Not detected"}.`,
    );
    completeStep(
      `Preprocess: ${projectInfo.hasPreprocess ? highlighter.info("Enabled") : "Not detected"}.`,
    );
    completeStep(
      `Found ${highlighter.info(String(selectedManifest.sourceFileCount))} source files.`,
    );
    completeStep(
      `Loaded ${highlighter.info(String(scopedRules.length))} rules${projectRules.plugins.length > 0 ? highlighter.info(` (+${projectRules.plugins.length} plugin${projectRules.plugins.length === 1 ? "" : "s"})`) : ""}.`,
    );
    if (userConfig) completeStep(`Loaded ${highlighter.info("svelte-doctor config")}.`);
    for (const warning of projectRules.warnings) {
      notes.push(warning);
      if (!silent) logger.dim(`  ⚠ ${warning}`);
    }
    for (const warning of ruleRuntimeWarnings) {
      notes.push(warning);
      if (!silent) logger.dim(`  ⚠ ${warning}`);
    }
    if (options.cache) completeStep(`Scan cache: ${highlighter.info("Enabled")}.`);
    if (targetMode === "subset")
      completeStep(`Target mode: ${highlighter.info("Changed files only")}.`);
    const effectiveJobs = resolveJobs(options.jobs);
    if (effectiveJobs > 1)
      completeStep(`Parallel scan: ${highlighter.info(`${effectiveJobs} workers`)}.`);
    logger.break();
  }

  let lintDiagnostics: Diagnostic[] = [];
  let lintRuleTimings = new Map<string, RuleTiming>();
  let shouldSaveCache = false;

  if (options.lint) {
    const lintStart = performance.now();
    const lintSpinner = silent ? null : spinner("Running lint checks...").start();

    try {
      const effectiveJobs = resolveJobs(options.jobs);
      let lintResult: LintPassResult;

      if (effectiveJobs > 1) {
        try {
          lintResult = await runLintPassParallel(
            directory,
            selectedManifest,
            projectInfo,
            options.cache,
            scanCache,
            scopedRules,
            ruleRuntimeWarnings,
            effectiveJobs,
            userConfig,
            targetMode === "full",
            scope,
          );
        } catch (parallelError) {
          if (!silent)
            logger.dim(
              `  ⚠ Parallel scan failed, falling back to sequential.${parallelError instanceof Error ? ` ${parallelError.message}` : ""}`,
            );
          lintResult = runLintPass(
            directory,
            selectedManifest,
            projectInfo,
            options.cache,
            scanCache,
            scopedRules,
            ruleRuntimeWarnings,
            targetMode === "full",
          );
        }
      } else {
        lintResult = runLintPass(
          directory,
          selectedManifest,
          projectInfo,
          options.cache,
          scanCache,
          scopedRules,
          ruleRuntimeWarnings,
          targetMode === "full",
        );
      }

      lintDiagnostics = lintResult.diagnostics;
      lintRuleTimings = lintResult.ruleTimings;
      lintSpinner?.succeed("Running lint checks.");
      shouldSaveCache = options.cache;
    } catch (error) {
      lintSpinner?.fail("Lint checks failed (non-fatal, skipping).");
      if (error instanceof Error) logger.error(error.message);
      if (error instanceof Error) notes.push(`Lint checks skipped: ${error.message}`);
    }
    phaseTimings.lint = roundMs(performance.now() - lintStart);
  }

  let deadCodeDiagnostics: Diagnostic[] = [];

  if (targetMode === "full" && options.deadCode && options.deadCodeMode !== "off") {
    const deadCodeStart = performance.now();
    const deadCodeSpinner = silent ? null : spinner("Detecting dead code...").start();
    try {
      const deadCodeSignature = buildDeadCodeSignature(directory, fullManifest);
      if (options.cache && scanCache.deadCode?.sourceSignature === deadCodeSignature) {
        deadCodeDiagnostics = scanCache.deadCode.diagnostics;
      } else {
        deadCodeDiagnostics = await runDeadCodeAnalysis(directory);
        scanCache.deadCode = {
          diagnostics: deadCodeDiagnostics,
          sourceSignature: deadCodeSignature,
        };
        shouldSaveCache = options.cache;
      }

      deadCodeSpinner?.succeed("Detecting dead code.");
    } catch (error) {
      deadCodeSpinner?.fail("Dead code detection failed (non-fatal, skipping).");
      if (error instanceof Error) logger.error(error.message);
      if (error instanceof Error) notes.push(`Dead code detection skipped: ${error.message}`);
    }
    phaseTimings.deadCode = roundMs(performance.now() - deadCodeStart);
  }

  if (shouldSaveCache) {
    saveScanCache(directory, scanCache);
  }

  const artifactStart = performance.now();
  const artifactDiagnostics =
    targetMode === "full" && options.lint ? analyzeBuildArtifacts(directory) : [];
  phaseTimings.artifacts = roundMs(performance.now() - artifactStart);

  // project-wide analyzers that need more than the current file: asset weight,
  // dead CSS, rendered-HTML accessibility, bundle budgets and i18n completeness.
  // each one is isolated so a failure degrades that report only.
  const extraDiagnostics: Diagnostic[] = [];

  if (targetMode === "full" && options.lint) {
    const runAnalyzer = (name: string, run: () => Diagnostic[]) => {
      const start = performance.now();
      try {
        extraDiagnostics.push(...run());
      } catch (error) {
        const message = error instanceof Error ? error.message : "unknown error";
        notes.push(`${name} analysis skipped: ${message}`);
        if (!silent) logger.dim(`  ⚠ ${name} analysis skipped: ${message}`);
      } finally {
        phaseTimings[name] = roundMs(performance.now() - start);
      }
    };

    runAnalyzer("imageAssets", () => analyzeImageAssets(directory).diagnostics);
    runAnalyzer("cssDeadCode", () => analyzeGlobalCss(directory).diagnostics);
    runAnalyzer("a11yRuntime", () => auditRenderedHtml(directory).diagnostics);
    runAnalyzer("budget", () =>
      userConfig?.budgets ? evaluateBudget(directory, userConfig.budgets).diagnostics : [],
    );
    runAnalyzer("i18n", () => {
      const result = analyzeI18n(directory, userConfig?.i18n ?? null);
      return result.detected ? result.diagnostics : [];
    });
  }

  const mergedDiagnostics = [
    ...lintDiagnostics,
    // lint diagnostics are already suppression-filtered per file in scanSingleFile;
    // cross-file analyzers report against file paths, so they get a merge-level pass
    ...filterSuppressedByFile(
      [...deadCodeDiagnostics, ...artifactDiagnostics, ...extraDiagnostics],
      directory,
    ),
  ];
  // analyzer diagnostics (dead code, images, budgets) bypass runFileRules, so
  // the category scope is applied once more after the merge
  const allDiagnostics = filterDiagnosticsByScope(
    attachDiagnosticMetadata(
      userConfig
        ? applySeverityOverrides(filterIgnored(mergedDiagnostics, userConfig), userConfig)
        : mergedDiagnostics,
    ),
    scope,
  );
  const baselineResult = options.baseline
    ? filterBaselineDiagnostics(allDiagnostics, loadBaseline(directory))
    : {
        diagnostics: allDiagnostics,
        suppressedCount: 0,
      };
  const diagnostics = baselineResult.diagnostics;
  const elapsedMs = performance.now() - startTime;
  const scoreResult = calculateScore(diagnostics);
  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;
  const affectedFileSet = new Set(diagnostics.map((d) => d.filePath));
  const fixableCount = countFixableDiagnostics(diagnostics);
  const ignoreSuggestions = buildIgnoreSuggestions(diagnostics);
  const bundleImpactItems = estimateBundleImpact(diagnostics);
  const bundleImpact = summarizeBundleImpact(bundleImpactItems);
  const meta = {
    totalDiagnostics: diagnostics.length,
    suppressedCount: baselineResult.suppressedCount,
    fixableCount,
    totalFiles: selectedManifest.sourceFileCount,
    affectedFiles: affectedFileSet.size,
    elapsedMs: Math.round(elapsedMs),
    baselineApplied: options.baseline,
    targetMode,
    phaseTimings,
    ...(options.timeRules && lintRuleTimings.size > 0
      ? {
          ruleTimings: Object.fromEntries(
            [...lintRuleTimings.entries()]
              .sort((a, b) => b[1].totalMs - a[1].totalMs)
              .map(([ruleId, timing]) => [
                ruleId,
                { totalMs: roundMs(timing.totalMs), diagnostics: timing.diagnostics },
              ]),
          ),
        }
      : {}),
  } as const;

  if (!options.quiet && targetMode === "full") {
    saveScoreHistory(directory, {
      timestamp: new Date().toISOString(),
      score: scoreResult.score,
      label: scoreResult.label,
      errors: errorCount,
      warnings: warningCount,
      filesScanned: selectedManifest.sourceFileCount,
      filesAffected: affectedFileSet.size,
    });
  }

  if (options.quiet) {
    return { diagnostics, scoreResult, meta };
  }

  if (options.json) {
    logger.json(
      JSON.stringify(
        {
          version: VERSION,
          score: scoreResult.score,
          label: scoreResult.label,
          totalPenalty: scoreResult.totalPenalty,
          totalFiles: selectedManifest.sourceFileCount,
          affectedFiles: affectedFileSet.size,
          errors: errorCount,
          warnings: warningCount,
          suppressedCount: meta.suppressedCount,
          fixableCount: meta.fixableCount,
          ignorableCount: ignoreSuggestions.length,
          bundleImpact,
          categoryBreakdown: scoreResult.categoryBreakdown,
          elapsedMs: meta.elapsedMs,
          phaseTimings: meta.phaseTimings ?? {},
          ...(meta.ruleTimings ? { ruleTimings: meta.ruleTimings } : {}),
          targetMode: meta.targetMode,
          fixableSummary: buildFixableSummary(diagnostics, projectRules.rules),
          estimatedFixTime: estimateFixTime(diagnostics),
          priorityFiles: getPriorityFiles(diagnostics),
          regressionRisk: calculateRegressionRisk(diagnostics, scoreResult),
          ...(notes.length > 0 ? { notes } : {}),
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
    return { diagnostics, scoreResult, meta };
  }

  if (options.scoreOnly) {
    logger.log(`${scoreResult.score}`);
    return { diagnostics, scoreResult, meta };
  }

  logger.break();

  if (diagnostics.length === 0) {
    logger.success("  ✓ No issues found! Your codebase is clean.");
    logger.break();
    printSummary(diagnostics, elapsedMs, scoreResult, selectedManifest.sourceFileCount, meta);
    logger.dim("  Ignore suggestions: 0 diagnostics can likely be ignored.");
    logger.dim("  Potential bundle savings: 0KB.");
    printRuleTimings(meta.ruleTimings);
    return { diagnostics, scoreResult, meta };
  }

  if (options.format === "table") {
    printDiagnosticsTable(diagnostics, { projectRoot: directory });
  } else {
    printDiagnostics(diagnostics, { projectRoot: directory });
  }
  printSummary(diagnostics, elapsedMs, scoreResult, selectedManifest.sourceFileCount, meta);
  logger.log(
    `  Ignore suggestions: ${ignoreSuggestions.length} diagnostic${ignoreSuggestions.length === 1 ? "" : "s"} can likely be ignored.`,
  );
  logger.log(`  Potential bundle savings: ${bundleImpact.totalKilobytes}KB.`);
  printCategoryBreakdown(scoreResult.categoryBreakdown);
  logger.break();
  logger.dim(`  Run ${highlighter.info("svelte-doctor fix")} to auto-fix issues with an AI agent.`);
  printRuleTimings(meta.ruleTimings);

  return { diagnostics, scoreResult, meta };
};

const printRuleTimings = (ruleTimings: ScanMeta["ruleTimings"]): void => {
  if (!ruleTimings || Object.keys(ruleTimings).length === 0) return;
  const top = Object.entries(ruleTimings).slice(0, 10);
  logger.break();
  logger.log(`  ${highlighter.bold("Slowest rules")} (cache hits excluded)`);
  for (const [ruleId, timing] of top) {
    logger.log(
      `    ${timing.totalMs.toFixed(1)}ms  ${highlighter.dim(`${timing.diagnostics} diagnostic${timing.diagnostics === 1 ? "" : "s"}`)}  ${ruleId}`,
    );
  }
};

export interface ScanSourceOptions {
  // project root used for config, plugin, and project-info discovery
  projectRoot: string;
  // absolute path to read when `source` is omitted; logical name otherwise
  filePath: string;
  // path reported on diagnostics (defaults to filePath)
  displayPath?: string;
  // in-memory source for stdin mode; omit to read filePath from disk
  source?: string;
  // mirrors --no-lint: when false, no rules run
  lint?: boolean;
  // optional scan scope applied to the single-file rule set
  rules?: string[];
  categories?: string[];
  severities?: string[];
}

export interface SourceScanResult extends ScanResult {
  warnings: string[];
  projectInfo: ProjectInfo;
}

// scans a single in-memory source or one file outside the normal project walk.
// backs `check --stdin` and single-file checks where no package.json ancestor
// exists; runs the same rule pipeline as scanSingleFile.
export const scanSource = async (options: ScanSourceOptions): Promise<SourceScanResult> => {
  const startTime = performance.now();
  const { projectRoot, filePath, source } = options;
  const displayPath = toPosix(options.displayPath ?? filePath);
  const fileKind: FileKind = displayPath.endsWith(".svelte") ? "svelte" : "script";

  const userConfig = loadConfig(projectRoot);
  const projectRules = await loadProjectRules(projectRoot, userConfig);
  const warnings: string[] = [...projectRules.warnings];

  let projectInfo: ProjectInfo;
  try {
    const manifest: ProjectFileManifest = {
      svelteFiles: fileKind === "svelte" && source === undefined ? [filePath] : [],
      scriptFiles: fileKind === "script" && source === undefined ? [filePath] : [],
      sourceFileCount: 1,
    };
    projectInfo = discoverProject(projectRoot, manifest, {
      usesRunes: source !== undefined ? sourceUsesRunes(source) : undefined,
    });
  } catch {
    projectInfo = {
      rootDirectory: projectRoot,
      projectName: path.basename(projectRoot),
      svelteVersion: null,
      framework: "unknown",
      hasTypeScript: filePath.endsWith(".ts"),
      hasPreprocess: false,
      sourceFileCount: 1,
      usesRunes: source !== undefined ? sourceUsesRunes(source) : false,
    };
  }

  const ctx =
    source !== undefined
      ? fileKind === "svelte"
        ? parseSvelteSource(filePath, source, projectInfo)
        : parseScriptSource(filePath, source, projectInfo)
      : fileKind === "svelte"
        ? parseSvelteFile(filePath, projectInfo)
        : parseScriptFile(filePath, projectInfo);

  if (!ctx) throw new Error(`Could not read or parse "${filePath}".`);

  ctx.filePath = displayPath;
  ctx.analysisMeta = {
    ...ctx.analysisMeta,
    isServerOnly: isServerOnlyFile(displayPath),
    isUniversal: isUniversalFile(displayPath),
  };

  const scope: RuleScope = {
    rules: options.rules,
    // an explicit --rule list wins over the config category allowlist
    categories:
      options.rules && options.rules.length > 0
        ? null
        : normalizeRuleCategories(options.categories ?? userConfig?.rules?.categories),
    severities: normalizeSeverities(options.severities),
  };
  assertRuleScope(projectRules.rules, scope);
  const rules = options.lint === false ? [] : filterRulesByScope(projectRules.rules, scope);
  const rawDiagnostics = runFileRules(ctx, fileKind, rules, warnings);
  const configured = userConfig
    ? applySeverityOverrides(filterIgnored(rawDiagnostics, userConfig), userConfig)
    : rawDiagnostics;
  const diagnostics = filterDiagnosticsByScope(attachDiagnosticMetadata(configured), scope);
  const scoreResult = calculateScore(diagnostics);

  return {
    diagnostics,
    scoreResult,
    warnings,
    projectInfo,
    meta: {
      totalDiagnostics: diagnostics.length,
      suppressedCount: 0,
      fixableCount: countFixableDiagnostics(diagnostics),
      totalFiles: 1,
      affectedFiles: diagnostics.length > 0 ? 1 : 0,
      elapsedMs: Math.round(performance.now() - startTime),
      baselineApplied: false,
      targetMode: "subset",
    },
  };
};
