import path from "node:path";
import { Command } from "commander";
import { runApply } from "../core/apply.js";
import { logger, highlighter, sanitize } from "../output/logger.js";
import { VERSION } from "../constants.js";
import { filterSelectedFilesForDirectory, resolveGitSelection, infoSafe } from "./utils.js";
import type { ApplyOptions, ApplyPlanEntry, FixConfidence } from "../types.js";

const formatTier = (tier: FixConfidence): string => {
  if (tier === "auto-safe") return highlighter.success(tier);
  if (tier === "review-needed") return highlighter.warn(tier);
  return highlighter.dim(tier);
};

const formatEntry = (entry: ApplyPlanEntry): string => {
  const severity =
    entry.severity === "error" ? highlighter.error("error") : highlighter.warn("warning");
  return `    ${highlighter.dim(`L${entry.line}`)}  ${infoSafe(entry.rule)}  ${severity}  ${formatTier(entry.confidence)}  ~${entry.estimatedMinutes}m`;
};

export const fixPlanCommand = new Command("fix-plan")
  .description("Preview a read-only, file-by-file plan of deterministic fixes")
  .argument("[directory]", "project directory", ".")
  .option("--json", "output machine-readable JSON")
  .option("--diff", "print the unified diff for each file that would change")
  .option("--rules <csv>", "limit the plan to a comma-separated rule list")
  .option("--errors-only", "limit the plan to error-severity diagnostics")
  .option("--changed", "plan fixes on changed files relative to HEAD")
  .option("--staged", "plan fixes on staged files only")
  .option("--since <ref>", "plan fixes on files changed since the given git ref")
  .action(async (directory: string, flags: Record<string, unknown>) => {
    try {
      const resolvedDir = path.resolve(directory);
      const selectedFiles = resolveGitSelection(
        resolvedDir,
        flags as { changed?: boolean; staged?: boolean; since?: string },
      );
      const options: ApplyOptions = {
        dryRun: true,
        write: false,
        rules: (flags.rules as string)
          ?.split(",")
          .map((rule) => rule.trim())
          .filter(Boolean),
        errorsOnly: flags.errorsOnly === true,
        targetFiles: filterSelectedFilesForDirectory(resolvedDir, selectedFiles),
      };
      const result = await runApply(resolvedDir, options);
      const estimatedMinutes = result.plan.reduce((sum, entry) => sum + entry.estimatedMinutes, 0);

      if (flags.json) {
        logger.json(JSON.stringify({ ...result, estimatedMinutes }, null, 2));
        return;
      }

      logger.break();
      logger.log(`  ${highlighter.bold("svelte-doctor fix-plan")} v${VERSION}`);
      logger.break();

      if (result.plan.length === 0) {
        logger.dim("  No fixable diagnostics found.");
        logger.break();
        return;
      }

      logger.log(
        `  ${result.plan.length} fix candidate${result.plan.length === 1 ? "" : "s"} in ${result.files.length} file${result.files.length === 1 ? "" : "s"}  ~${estimatedMinutes}m estimated effort`,
      );
      logger.log(
        `  ${result.changedFiles} file${result.changedFiles === 1 ? "" : "s"} would change`,
      );
      logger.log(
        `  Confidence: ${highlighter.success(`${result.fixConfidence["auto-safe"]} auto-safe`)}, ${highlighter.warn(`${result.fixConfidence["review-needed"]} review-needed`)}, ${highlighter.dim(`${result.fixConfidence.manual} manual`)}`,
      );
      logger.break();

      const byFile = new Map<string, ApplyPlanEntry[]>();
      for (const entry of result.plan) {
        const list = byFile.get(entry.filePath) ?? [];
        list.push(entry);
        byFile.set(entry.filePath, list);
      }
      for (const [filePath, entries] of byFile) {
        logger.log(`  ${highlighter.bold(sanitize(filePath))}`);
        for (const entry of entries) logger.log(formatEntry(entry));
        logger.break();
      }

      if (flags.diff) {
        for (const file of result.files) {
          if (!file.changed || !file.diff) continue;
          logger.log(`  ${highlighter.bold(sanitize(file.filePath))}`);
          logger.log(file.diff);
          logger.break();
        }
      }

      logger.dim("  Preview only. Run svelte-doctor apply --write to apply these fixes.");
      logger.break();
    } catch (error) {
      if (error instanceof Error) logger.error(`  Error: ${error.message}`);
      process.exit(1);
    }
  });
