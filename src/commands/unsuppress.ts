import path from "node:path";
import { Command } from "commander";
import { runUnsuppress } from "../core/unsuppress.js";
import { logger, highlighter, sanitize } from "../output/logger.js";
import { VERSION } from "../constants.js";

export const unsuppressCommand = new Command("unsuppress")
  .description("Remove inline suppression comments that no longer suppress a diagnostic")
  .argument("[directory]", "project directory", ".")
  .option("--dry-run", "report stale suppressions without removing them")
  .option("--json", "output machine-readable JSON")
  .action(async (directory: string, flags: { dryRun?: boolean; json?: boolean }) => {
    try {
      const result = await runUnsuppress(path.resolve(directory), { dryRun: flags.dryRun });
      if (flags.json) {
        logger.json(JSON.stringify(result, null, 2));
        return;
      }

      logger.break();
      logger.log(`  ${highlighter.bold("svelte-doctor unsuppress")} v${VERSION}`);
      logger.break();
      logger.log(`  Files scanned: ${result.filesScanned}  Directives: ${result.directivesFound}`);
      if (result.removed === 0) {
        logger.dim("  No stale suppressions found.");
      } else {
        logger.log(
          `  ${result.removed} stale suppression${result.removed === 1 ? "" : "s"} ${result.dryRun ? "found (dry-run)" : "removed"}`,
        );
        for (const file of result.changedFiles) logger.log(`    ${sanitize(file)}`);
      }
      logger.break();
    } catch (error) {
      if (error instanceof Error) logger.error(`  Error: ${error.message}`);
      process.exit(1);
    }
  });
