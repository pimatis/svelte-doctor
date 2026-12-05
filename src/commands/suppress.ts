import path from "node:path";
import { Command } from "commander";
import { runSuppress } from "../core/suppress.js";
import { logger, highlighter, sanitize } from "../output/logger.js";
import { VERSION } from "../constants.js";

export const suppressCommand = new Command("suppress")
  .description("Apply likely false-positive ignores from suggest-ignore")
  .argument("[directory]", "project directory", ".")
  .option("--inline", "write svelte-doctor-ignore-next-line comments instead of config entries")
  .option("--reason <text>", "explanation appended after -- in inline directives")
  .option("--fingerprint", "deduplicate repeated diagnostics by fingerprint")
  .option("--dry-run", "preview suppressions without writing files")
  .option("--json", "output machine-readable JSON")
  .action(async (directory: string, flags: Record<string, unknown>) => {
    try {
      const result = await runSuppress(path.resolve(directory), {
        inline: flags.inline === true,
        reason: typeof flags.reason === "string" ? flags.reason : undefined,
        fingerprint: flags.fingerprint === true,
        dryRun: flags.dryRun === true,
      });

      if (flags.json) {
        logger.json(JSON.stringify(result, null, 2));
        return;
      }

      logger.break();
      logger.log(`  ${highlighter.bold("svelte-doctor suppress")} v${VERSION}`);
      logger.break();
      if (result.suggestions === 0) {
        logger.dim("  No low-risk diagnostics to suppress.");
        logger.break();
        return;
      }

      logger.log(
        `  ${result.suggestions} suggestion${result.suggestions === 1 ? "" : "s"} into ${highlighter.info(result.mode)} suppressions${result.dryRun ? " (dry-run)" : ""}`,
      );
      for (const change of result.changes) {
        const location = change.line
          ? `${sanitize(change.file)}:${change.line}`
          : sanitize(change.file);
        logger.log(`    ${highlighter.dim(location)}  ${sanitize(change.rule)}`);
      }
      logger.dim("  Verify with: svelte-doctor check");
      logger.break();
    } catch (error) {
      if (error instanceof Error) logger.error(`  Error: ${error.message}`);
      process.exit(1);
    }
  });
