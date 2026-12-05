import path from "node:path";
import { Command } from "commander";
import { migrate, parseCodemodStage } from "../core/migrate.js";
import { filterSelectedFilesForDirectory, resolveGitSelection } from "./utils.js";
import { logger } from "../output/logger.js";

export const codemodCommand = new Command("codemod")
  .description("Run a single Svelte 4→5 codemod stage on selected files")
  .argument("<stage>", "stage: reactive-statement, export-let, slot, on-directive, lifecycle, …")
  .argument("[directory]", "project directory", ".")
  .option("--write", "write changes to disk")
  .option("--dry-run", "preview changes without writing files (default)")
  .option("--diff", "print a unified diff for each changed file")
  .option("--no-backup", "skip creating .bak backup files")
  .option("--changed", "run on files changed relative to HEAD")
  .option("--staged", "run on staged files only")
  .option("--since <ref>", "run on files changed since a git ref")
  .option("--json", "output machine-readable JSON")
  .action(async (stage: string, directory: string, flags: Record<string, unknown>) => {
    try {
      const resolvedDirectory = path.resolve(directory);
      const selectedFiles = resolveGitSelection(
        resolvedDirectory,
        flags as { changed?: boolean; staged?: boolean; since?: string },
      );
      const stageName = parseCodemodStage(stage);
      const result = await migrate(resolvedDirectory, {
        dryRun: flags.dryRun === true || flags.write !== true,
        backup: flags.backup !== false,
        diff: flags.diff === true || flags.dryRun === true,
        // the command owns stdout in --json mode; migrate's human logs go to stderr
        json: false,
        stage: stageName,
        targetFiles:
          selectedFiles.length > 0
            ? filterSelectedFilesForDirectory(resolvedDirectory, selectedFiles)
            : undefined,
      });
      if (flags.json) logger.json(JSON.stringify({ stage: stageName, ...result }, null, 2));
    } catch (error) {
      if (flags.json) {
        logger.json(
          JSON.stringify({ error: error instanceof Error ? error.message : "Unknown error" }),
        );
        process.exit(1);
        return;
      }
      if (error instanceof Error) logger.error(`  Error: ${error.message}`);
      process.exit(1);
    }
  });
