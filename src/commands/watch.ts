import path from "node:path";
import { Command } from "commander";
import { watch } from "../core/watch.js";
import { RuleScopeError } from "../core/rule-scope.js";
import {
  parseDeadCodeMode,
  parseRuleList,
  parseCategoryList,
  parseSeverityList,
  resolveGitSelection,
} from "./utils.js";
import type { DeadCodeMode, WatchFixOptions, WatchOptions } from "../types.js";

export const watchCommand = new Command("watch")
  .description("Watch for file changes and show live diagnostics")
  .argument("[directory]", "project directory", ".")
  .option(
    "--dead-code <mode>",
    "dead code mode: off, lazy, or full (default: lazy)",
    parseDeadCodeMode,
  )
  .option("--incremental", "start with files changed relative to HEAD")
  .option("--fix", "auto-apply deterministic fixes when a file is saved")
  .option("--fix-rules <csv>", "with --fix: limit auto-fixes to comma-separated rules")
  .option("--rule <csv>", "watch only these rules (comma-separated ids or names)")
  .option("--category <csv>", "watch only these rule categories (comma-separated)")
  .option("--severity <level>", "watch only this severity: error or warning")
  .action(
    async (
      directory: string,
      flags: {
        deadCode?: DeadCodeMode;
        fix?: boolean;
        fixRules?: string;
        incremental?: boolean;
        rule?: string;
        category?: string;
        severity?: string;
      },
    ) => {
      try {
        const fix: WatchFixOptions | undefined =
          flags.fix === true || typeof flags.fixRules === "string"
            ? {
                enabled: true,
                rules: flags.fixRules
                  ?.split(",")
                  .map((rule) => rule.trim())
                  .filter(Boolean),
              }
            : undefined;

        const options: WatchOptions = {
          deadCode: flags.deadCode,
          incremental: flags.incremental,
          ...(flags.rule !== undefined ? { rules: parseRuleList(flags.rule) } : {}),
          ...(flags.category !== undefined
            ? { categories: parseCategoryList(flags.category) }
            : {}),
          ...(flags.severity !== undefined
            ? { severities: parseSeverityList(flags.severity) }
            : {}),
          targetFiles: flags.incremental
            ? resolveGitSelection(path.resolve(directory), { changed: true })
            : undefined,
          ...(fix ? { fix } : {}),
        };
        await watch(path.resolve(directory), options);
      } catch (error) {
        if (error instanceof Error) process.stderr.write(`  Error: ${error.message}\n`);
        process.exit(error instanceof RuleScopeError ? 2 : 1);
      }
    },
  );
