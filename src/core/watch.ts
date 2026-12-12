import fs from "node:fs";
import path from "node:path";
import { IGNORED_DIRS } from "../constants.js";
import type {
  Diagnostic,
  ProjectInfo,
  Rule,
  SvelteDoctorConfig,
  WatchFixOptions,
  WatchOptions,
} from "../types.js";
import { calculateScore } from "./score.js";
import { filterIgnored } from "./filter.js";
import { filterSuppressedByFile } from "./suppressions.js";
import {
  assertRuleScope,
  filterDiagnosticsByScope,
  filterRulesByScope,
  normalizeRuleCategories,
  normalizeSeverities,
  type RuleScope,
} from "./rule-scope.js";
import { runDeadCodeAnalysis } from "./deadcode.js";
import { loadScanCache, saveScanCache, buildRulesSignature } from "./cache.js";
import { collectProjectFiles } from "../fs/walker.js";
import { toPosix } from "../fs/normalize.js";
import { validateDirectory } from "../fs/validate.js";
import { discoverProject } from "../project/discover.js";
import { loadConfig } from "../project/config.js";
import { highlighter, logger, sanitize } from "../output/logger.js";
import { runLintPass, scanSingleFile } from "./scanner.js";
import { applyFileFixes } from "./apply.js";
import { writeFileAtomicSafe } from "../fs/safe-write.js";
import { loadProjectRules } from "../plugins/loader.js";

const DEBOUNCE_MS = 150;
const WATCHABLE_PATTERN = /\.(svelte|ts|js|json)$/;
const RUNES_PATTERN = /\$state\s*[<(]|\$derived\s*[<(]|\$effect\s*[.(]|\$props\s*[<(]/;

const isProjectInfoFile = (relativePath: string): boolean => {
  const name = path.basename(relativePath);
  const dir = path.dirname(relativePath);

  if (name === "package.json" && (dir === "." || dir === "")) return true;
  if (name === "svelte-doctor.config.json" && (dir === "." || dir === "")) return true;
  if (/^svelte\.config\.(js|ts|cjs|mjs)$/.test(name) && (dir === "." || dir === "")) return true;

  return false;
};

const formatTime = (): string => {
  const now = new Date();
  const h = String(now.getHours()).padStart(2, "0");
  const m = String(now.getMinutes()).padStart(2, "0");
  const s = String(now.getSeconds()).padStart(2, "0");
  return `${h}:${m}:${s}`;
};

const isInsideIgnoredDir = (relativePath: string): boolean =>
  relativePath.split(/[\\/]/).some((segment) => IGNORED_DIRS.has(segment));

const isSymlink = (fullPath: string): boolean => {
  try {
    return fs.lstatSync(fullPath).isSymbolicLink();
  } catch {
    return true;
  }
};

const getAllDiagnostics = (
  directory: string,
  diagnosticsMap: Map<string, Diagnostic[]>,
  config: SvelteDoctorConfig | null,
  deadCodeDiagnostics: Diagnostic[],
  scope: RuleScope,
): Diagnostic[] => {
  // lint diagnostics are already suppression-filtered inside scanSingleFile;
  // dead-code diagnostics report against file paths so they get a pass here
  const all = [...filterSuppressedByFile(deadCodeDiagnostics, directory)];
  for (const diags of diagnosticsMap.values()) {
    all.push(...diags);
  }
  const scoped = filterDiagnosticsByScope(all, scope);
  return config ? filterIgnored(scoped, config) : scoped;
};

const colorScore = (score: number): string => {
  if (score >= 75) return highlighter.success(String(score));
  if (score >= 50) return highlighter.warn(String(score));
  return highlighter.error(String(score));
};

export const watch = async (directory: string, options: WatchOptions = {}): Promise<void> => {
  validateDirectory(directory);

  const cliDeadCode = options.deadCode;
  const cliFix = options.fix ?? null;
  let incremental = options.incremental ?? false;
  const targetFiles = new Set((options.targetFiles ?? []).map((file) => path.resolve(file)));
  const diagnosticsMap = new Map<string, Diagnostic[]>();
  const knownFiles = new Set<string>();
  let deadCodeDiagnostics: Diagnostic[] = [];
  const runeFiles = new Set<string>();
  let userConfig = loadConfig(directory);
  let projectRules = await loadProjectRules(directory, userConfig);
  // CLI scope flags win over config.rules.categories
  const resolveScanScope = (): RuleScope => ({
    rules: options.rules,
    // an explicit --rule list wins over the config category allowlist
    categories:
      options.rules && options.rules.length > 0
        ? null
        : normalizeRuleCategories(options.categories ?? userConfig?.rules?.categories),
    severities: normalizeSeverities(options.severities),
  });
  let scanScope = resolveScanScope();
  assertRuleScope(projectRules.rules, scanScope);
  const scanCache = loadScanCache(directory, buildRulesSignature(projectRules.rules));
  // CLI flag wins over config; lazy is the default so watch saves don't rescan knip
  let effectiveDeadCodeMode = cliDeadCode ?? userConfig?.watch?.deadCode ?? "lazy";

  // CLI flags win over config; config only applies when no CLI flag is passed
  const resolveFixOptions = (): WatchFixOptions => {
    if (cliFix) return cliFix;
    const configFix = userConfig?.watch?.fix;
    if (configFix === true) return { enabled: true };
    if (configFix && typeof configFix === "object") {
      return { enabled: true, rules: configFix.rules };
    }
    return { enabled: false };
  };

  let fixOptions = resolveFixOptions();
  let ruleMap = new Map<string, Rule>(
    filterRulesByScope(projectRules.rules, scanScope).map((rule) => [rule.id ?? rule.name, rule]),
  );

  const syncRuneFiles = (manifest: ReturnType<typeof collectProjectFiles>): boolean => {
    runeFiles.clear();

    for (const file of manifest.svelteFiles) {
      try {
        const content = fs.readFileSync(file, "utf-8");
        if (RUNES_PATTERN.test(content)) {
          runeFiles.add(toPosix(path.relative(directory, file)));
        }
      } catch {
        /* file read failed, skip */
      }
    }

    return runeFiles.size > 0;
  };

  const createProjectInfo = (): ProjectInfo => {
    const manifest = collectProjectFiles(directory);
    for (const file of [...manifest.svelteFiles, ...manifest.scriptFiles]) {
      knownFiles.add(path.resolve(file));
    }
    const usesRunes = syncRuneFiles(manifest);
    return discoverProject(directory, manifest, { usesRunes });
  };

  let projectInfo = createProjectInfo();

  if (!projectInfo.svelteVersion) {
    logger.break();
    logger.warn("  ⚠ No Svelte dependency found in package.json.");
    logger.dim("    This project does not appear to be a Svelte project.");
    logger.dim("    svelte-doctor is designed for Svelte/SvelteKit codebases.");
    logger.break();
    return;
  }

  logger.break();
  logger.log(`  ${highlighter.bold("svelte-doctor watch")} ${highlighter.dim("[watching]")}`);
  logger.break();

  const refreshManifestAndLint = (): void => {
    diagnosticsMap.clear();
    const fullManifest = collectProjectFiles(directory);
    knownFiles.clear();
    for (const file of [...fullManifest.svelteFiles, ...fullManifest.scriptFiles]) {
      knownFiles.add(path.resolve(file));
    }
    const manifest = incremental
      ? {
          svelteFiles: fullManifest.svelteFiles.filter((file) =>
            targetFiles.has(path.resolve(file)),
          ),
          scriptFiles: fullManifest.scriptFiles.filter((file) =>
            targetFiles.has(path.resolve(file)),
          ),
          sourceFileCount: 0,
        }
      : fullManifest;
    manifest.sourceFileCount = manifest.svelteFiles.length + manifest.scriptFiles.length;
    const usesRunes = syncRuneFiles(fullManifest);
    projectInfo = discoverProject(directory, fullManifest, { usesRunes });
    const lintResult = runLintPass(
      directory,
      manifest,
      projectInfo,
      true,
      scanCache,
      filterRulesByScope(projectRules.rules, scanScope),
    );

    for (const file of [...manifest.svelteFiles, ...manifest.scriptFiles]) {
      const posixPath = toPosix(path.relative(directory, file));
      diagnosticsMap.set(posixPath, lintResult.cache.files[posixPath]?.diagnostics ?? []);
    }

    saveScanCache(directory, lintResult.cache);
  };

  refreshManifestAndLint();

  if (effectiveDeadCodeMode !== "off") {
    deadCodeDiagnostics = await runDeadCodeAnalysis(directory);
  }

  const initialDiags = getAllDiagnostics(
    directory,
    diagnosticsMap,
    userConfig,
    deadCodeDiagnostics,
    scanScope,
  );
  const initialScore = calculateScore(initialDiags);
  let previousScore = initialScore.score;
  const errorCount = initialDiags.filter((d) => d.severity === "error").length;
  const warningCount = initialDiags.filter((d) => d.severity === "warning").length;

  logger.log(
    `  ${highlighter.dim("Initial scan:")} Score: ${colorScore(initialScore.score)} ${highlighter.error(`${errorCount} error${errorCount === 1 ? "" : "s"}`)}  ${highlighter.warn(`${warningCount} warning${warningCount === 1 ? "" : "s"}`)}`,
  );
  logger.break();
  logger.dim(`  Dead code mode: ${highlighter.info(effectiveDeadCodeMode)}`);
  logger.dim(
    `  Auto-fix: ${fixOptions.enabled ? highlighter.success("enabled") : highlighter.dim("disabled")}${fixOptions.enabled && fixOptions.rules?.length ? highlighter.dim(` (rules: ${fixOptions.rules.join(", ")})`) : ""}`,
  );
  logger.dim(`  Watching for changes... Press ${highlighter.bold("Ctrl+C")} to stop.`);
  logger.break();

  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const printRescanResult = (reason: string) => {
    const allDiags = getAllDiagnostics(
      directory,
      diagnosticsMap,
      userConfig,
      deadCodeDiagnostics,
      scanScope,
    );
    const nextScore = calculateScore(allDiags);
    const diff = nextScore.score - previousScore;

    let scoreChange = highlighter.dim(`${previousScore} → ${nextScore.score}`);
    if (diff > 0) scoreChange = highlighter.success(`${previousScore} → ${nextScore.score}`);
    if (diff < 0) scoreChange = highlighter.error(`${previousScore} → ${nextScore.score}`);

    logger.log(`  ${highlighter.dim(`[${formatTime()}]`)} ${reason} Score: ${scoreChange}`);
    previousScore = nextScore.score;
  };

  const rescanProject = async (reason: string, refreshDeadCode: boolean): Promise<void> => {
    refreshManifestAndLint();

    if (effectiveDeadCodeMode === "full") {
      deadCodeDiagnostics = await runDeadCodeAnalysis(directory);
    }

    if (effectiveDeadCodeMode === "lazy" && refreshDeadCode) {
      deadCodeDiagnostics = await runDeadCodeAnalysis(directory);
    }

    printRescanResult(reason);
  };

  const handleFileChange = (relativePath: string) => {
    const fullPath = path.resolve(directory, relativePath);
    const relativeToRoot = path.relative(directory, fullPath);

    if (relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) return;
    if (!WATCHABLE_PATTERN.test(relativeToRoot)) return;
    if (isInsideIgnoredDir(relativeToRoot)) return;
    if (isSymlink(fullPath)) return;

    const posixPath = toPosix(relativeToRoot);
    const safePath = sanitize(posixPath);
    const existingTimer = debounceTimers.get(posixPath);
    if (existingTimer) clearTimeout(existingTimer);

    debounceTimers.set(
      posixPath,
      setTimeout(async () => {
        debounceTimers.delete(posixPath);

        try {
          const exists = fs.existsSync(fullPath);

          if (isProjectInfoFile(posixPath)) {
            incremental = false;
            userConfig = loadConfig(directory);
            effectiveDeadCodeMode = cliDeadCode ?? userConfig?.watch?.deadCode ?? "lazy";
            scanScope = resolveScanScope();
            fixOptions = resolveFixOptions();
            projectRules = await loadProjectRules(directory, userConfig);
            ruleMap = new Map<string, Rule>(
              filterRulesByScope(projectRules.rules, scanScope).map((rule) => [
                rule.id ?? rule.name,
                rule,
              ]),
            );
            projectInfo = createProjectInfo();

            if (!projectInfo.svelteVersion) {
              logger.warn(
                `  ${highlighter.dim(`[${formatTime()}]`)} Svelte dependency removed from package.json. Diagnostics paused.`,
              );
              diagnosticsMap.clear();
              deadCodeDiagnostics = [];
              previousScore = 100;
              return;
            }

            await rescanProject("Project config changed.", true);
            return;
          }

          if (!exists || (!diagnosticsMap.has(posixPath) && !knownFiles.has(fullPath))) {
            incremental = false;
            await rescanProject(`${safePath} structure changed.`, false);
            return;
          }

          if (posixPath.endsWith(".svelte")) {
            try {
              const content = fs.readFileSync(fullPath, "utf-8");
              const hasRunes = RUNES_PATTERN.test(content);
              if (hasRunes) runeFiles.add(posixPath);
              if (!hasRunes) runeFiles.delete(posixPath);
            } catch {
              /* read failed, skip file */
            }

            const nextUsesRunes = runeFiles.size > 0;
            if (nextUsesRunes !== projectInfo.usesRunes) {
              projectInfo = { ...projectInfo, usesRunes: nextUsesRunes };
              await rescanProject("Runes mode changed.", false);
              return;
            }
          }

          const fileWarnings: string[] = [];
          let fileDiags = scanSingleFile(
            fullPath,
            relativeToRoot,
            projectInfo,
            projectRules.rules,
            fileWarnings,
          );
          let fixedRules: string[] = [];

          // auto-fix deterministic issues on save (watch --fix / watch.fix config)
          if (fixOptions.enabled) {
            const requested = fixOptions.rules ? new Set(fixOptions.rules) : null;
            const fixable = fileDiags.filter((diagnostic) => {
              if (diagnostic.fixable !== true) return false;
              if (!requested) return true;
              const rule = ruleMap.get(diagnostic.rule);
              return requested.has(diagnostic.rule) || (rule ? requested.has(rule.name) : false);
            });

            if (fixable.length > 0) {
              try {
                const source = fs.readFileSync(fullPath, "utf-8");
                const result = applyFileFixes(source, fixable, ruleMap);
                if (result.content !== source) {
                  writeFileAtomicSafe(directory, fullPath, result.content, {
                    mode: 0o644,
                    pathMessage: "Watch fix target must stay inside project root.",
                    symlinkFileMessage:
                      "Refusing to write watch fix target through symlinked file.",
                    symlinkDirectoryMessage:
                      "Refusing to write watch fix target through symlinked directory.",
                  });
                  fixedRules = result.appliedRules;
                  // re-scan the fixed content so the report reflects the saved file
                  fileDiags = scanSingleFile(
                    fullPath,
                    relativeToRoot,
                    projectInfo,
                    projectRules.rules,
                    fileWarnings,
                  );
                }
              } catch (error) {
                if (error instanceof Error) {
                  logger.error(`  Error applying fixes to ${safePath}: ${error.message}`);
                }
              }
            }
          }

          diagnosticsMap.set(posixPath, fileDiags);
          for (const warning of new Set(fileWarnings)) logger.dim(`  ⚠ ${warning}`);

          if (effectiveDeadCodeMode === "full") {
            deadCodeDiagnostics = await runDeadCodeAnalysis(directory);
          }

          const allDiags = getAllDiagnostics(
            directory,
            diagnosticsMap,
            userConfig,
            deadCodeDiagnostics,
            scanScope,
          );
          const newScore = calculateScore(allDiags);
          const diff = newScore.score - previousScore;
          const currentFileDiags = fileDiags;

          let scoreChange = highlighter.dim(`${previousScore} → ${newScore.score}`);
          let statusMsg = highlighter.dim(" (no change)");

          if (fixedRules.length > 0) {
            scoreChange = highlighter.success(`${previousScore} → ${newScore.score}`);
            statusMsg = highlighter.success(` (✓ fixed: ${fixedRules.join(", ")})`);
          } else if (diff > 0) {
            scoreChange = highlighter.success(`${previousScore} → ${newScore.score}`);
            statusMsg = highlighter.success(` (✓ score improved +${diff})`);
          }
          if (diff < 0) {
            scoreChange = highlighter.error(`${previousScore} → ${newScore.score}`);
            statusMsg = highlighter.error(
              ` (⚠ ${currentFileDiags.length} issue${currentFileDiags.length === 1 ? "" : "s"})`,
            );
          }

          logger.log(
            `  ${highlighter.dim(`[${formatTime()}]`)} ${safePath} changed Score: ${scoreChange}${statusMsg}`,
          );

          for (const diag of currentFileDiags) {
            const icon = diag.severity === "error" ? highlighter.error("✗") : highlighter.warn("⚠");
            logger.log(
              `    ${icon} ${diag.message}${diag.line > 0 ? highlighter.dim(` :${diag.line}`) : ""}`,
            );
          }

          previousScore = newScore.score;
        } catch (error) {
          if (error instanceof Error) {
            logger.error(`  Error scanning ${safePath}: ${error.message}`);
          }
        }
      }, DEBOUNCE_MS),
    );
  };

  // recursive fs.watch is unsupported on Linux — fall back to watching each
  // directory individually there.
  // aren't picked up on those platforms; restart watch to cover them.
  const supportsRecursiveWatch = process.platform === "darwin" || process.platform === "win32";
  const watchers: fs.FSWatcher[] = [];

  const onWatchEvent =
    (baseDir: string) => (_event: fs.WatchEventType, filename: string | null) => {
      if (!filename) return;
      const relative =
        baseDir === directory
          ? String(filename)
          : toPosix(path.relative(directory, path.join(baseDir, String(filename))));
      handleFileChange(relative);
    };

  const onWatchError = (error: NodeJS.ErrnoException) => {
    const code = error?.code;
    if (code === "EPERM" || code === "EACCES") {
      logger.error(`  Watcher permission error: ${error?.message ?? "Unknown"}`);
      return;
    }
    logger.error(`  Watcher error: ${error?.message ?? "Unknown"}`);
  };

  if (supportsRecursiveWatch) {
    const watcher = fs.watch(directory, { recursive: true }, onWatchEvent(directory));
    watcher.on("error", onWatchError);
    watchers.push(watcher);
  } else {
    const watchDirs = [directory];
    const collectDirs = (dir: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue;
        const child = path.join(dir, entry.name);
        if (isSymlink(child)) continue;
        watchDirs.push(child);
        collectDirs(child);
      }
    };
    collectDirs(directory);

    for (const dir of watchDirs) {
      try {
        const watcher = fs.watch(dir, onWatchEvent(dir));
        watcher.on("error", onWatchError);
        watchers.push(watcher);
      } catch (error) {
        // a directory may vanish between listing and watching
        if (error instanceof Error) logger.dim(`  Watcher skipped: ${error.message}`);
      }
    }
  }

  process.on("SIGINT", () => {
    for (const watcher of watchers) watcher.close();
    for (const timer of debounceTimers.values()) clearTimeout(timer);
    logger.break();
    logger.dim("  Watcher stopped.");
    process.exit(0);
  });

  await new Promise(() => {});
};
