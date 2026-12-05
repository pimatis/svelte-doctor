import fs from "node:fs";
import path from "node:path";
import { scan } from "./scanner.js";
import { buildIgnoreSuggestions, type IgnoreSuggestion } from "./ignores.js";
import { sanitize } from "../output/logger.js";
import { toPosix } from "../fs/normalize.js";
import { writeFileAtomicSafe } from "../fs/safe-write.js";
import { buildScriptLineMap } from "../parser/lines.js";

export interface SuppressOptions {
  inline?: boolean;
  reason?: string;
  fingerprint?: boolean;
  dryRun?: boolean;
}

export interface SuppressChange {
  file: string;
  rule: string;
  line?: number;
  reason?: string;
}

export interface SuppressResult {
  mode: "config" | "inline";
  dryRun: boolean;
  suggestions: number;
  rules: string[];
  files: string[];
  changes: SuppressChange[];
  configPath?: string;
}

const CONFIG_FILE = "svelte-doctor.config.json";

interface ConfigTarget {
  target: string;
  root: Record<string, unknown>;
  section: Record<string, unknown>;
}

const readJsonObject = (file: string): Record<string, unknown> => {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile())
    throw new Error(`Refusing non-regular file: ${file}`);
  const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`Expected a JSON object in ${file}`);
  }
  return raw as Record<string, unknown>;
};

const resolveConfigTarget = (directory: string): ConfigTarget => {
  const configPath = path.join(directory, CONFIG_FILE);
  if (fs.existsSync(configPath)) {
    const root = readJsonObject(configPath);
    return { target: configPath, root, section: root };
  }

  const pkgPath = path.join(directory, "package.json");
  if (fs.existsSync(pkgPath)) {
    const root = readJsonObject(pkgPath);
    const existing = root["svelte-doctor"];
    const section =
      typeof existing === "object" && existing !== null && !Array.isArray(existing)
        ? (existing as Record<string, unknown>)
        : {};
    root["svelte-doctor"] = section;
    return { target: pkgPath, root, section };
  }

  return { target: configPath, root: {}, section: {} };
};

const formatDirective = (rule: string, reason: string | undefined, indent: string): string =>
  `${indent}svelte-doctor-ignore-next-line ${sanitize(rule)}${reason ? ` -- ${sanitize(reason)}` : ""}`;

const formatComment = (directive: string, filePath: string, inScript: boolean): string =>
  filePath.endsWith(".svelte") && !inScript ? `<!-- ${directive} -->` : `// ${directive}`;

export const runSuppress = async (
  directory: string,
  options: SuppressOptions = {},
): Promise<SuppressResult> => {
  const resolved = path.resolve(directory);
  const { diagnostics } = await scan(resolved, { quiet: true });
  const suggestions = buildIgnoreSuggestions(diagnostics);

  const unique = new Map<string, IgnoreSuggestion>();
  for (const suggestion of suggestions) {
    const { rule, filePath, line, fingerprint } = suggestion.diagnostic;
    const key = options.fingerprint
      ? (fingerprint ?? `${rule}:${filePath}:${line}`)
      : `${rule}|${filePath}`;
    if (!unique.has(key)) unique.set(key, suggestion);
  }
  const selected = [...unique.values()];
  const rules = [...new Set(selected.map((item) => item.diagnostic.rule))].sort();
  const files = [...new Set(selected.map((item) => item.diagnostic.filePath))].sort();
  const changes: SuppressChange[] = [];
  let configTarget = path.join(resolved, CONFIG_FILE);

  if (options.inline) {
    const byFile = new Map<string, IgnoreSuggestion[]>();
    for (const suggestion of selected) {
      const absolute = path.join(resolved, suggestion.diagnostic.filePath);
      const list = byFile.get(absolute) ?? [];
      list.push(suggestion);
      byFile.set(absolute, list);
    }

    for (const [absolute, items] of byFile) {
      const source = fs.readFileSync(absolute, "utf-8");
      const scriptMap = absolute.endsWith(".svelte") ? buildScriptLineMap(source) : [];
      const lines = source.split("\n");
      for (const item of [...items].sort((a, b) => b.diagnostic.line - a.diagnostic.line)) {
        const lineIndex = Math.max(0, Math.min(lines.length - 1, item.diagnostic.line - 1));
        const indent = /^\s*/.exec(lines[lineIndex])?.[0] ?? "";
        const directive = formatDirective(item.diagnostic.rule, options.reason, indent);
        const comment = formatComment(directive, absolute, scriptMap[lineIndex] === true);
        lines.splice(lineIndex, 0, comment);
        changes.push({
          file: toPosix(path.relative(resolved, absolute)),
          rule: item.diagnostic.rule,
          line: item.diagnostic.line,
          reason: options.reason,
        });
      }
      const content = lines.join("\n");
      if (content !== source && options.dryRun !== true) {
        writeFileAtomicSafe(resolved, absolute, content, {
          mode: 0o644,
          pathMessage: "Suppression target must stay inside project root.",
          symlinkFileMessage: "Refusing to write suppression through symlinked file.",
          symlinkDirectoryMessage: "Refusing to write suppression through symlinked directory.",
        });
      }
    }
  } else if (selected.length > 0) {
    const config = resolveConfigTarget(resolved);
    configTarget = config.target;
    const ignore = (config.section.ignore ?? {}) as Record<string, unknown>;
    const existingRules = Array.isArray(ignore.rules) ? (ignore.rules as string[]) : [];
    const existingFiles = Array.isArray(ignore.files) ? (ignore.files as string[]) : [];
    ignore.rules = [...new Set([...existingRules, ...rules])];
    ignore.files = [...new Set([...existingFiles, ...files])];
    config.section.ignore = ignore;

    if (options.dryRun !== true) {
      writeFileAtomicSafe(resolved, config.target, `${JSON.stringify(config.root, null, 2)}\n`, {
        mode: 0o644,
        pathMessage: "Config path must stay inside project root.",
        symlinkFileMessage: "Refusing to write config through symlinked file.",
        symlinkDirectoryMessage: "Refusing to write config through symlinked directory.",
      });
    }
    for (const rule of rules) changes.push({ file: CONFIG_FILE, rule, reason: options.reason });
    for (const file of files) changes.push({ file, rule: "*", reason: options.reason });
  }

  return {
    mode: options.inline ? "inline" : "config",
    dryRun: options.dryRun === true,
    suggestions: selected.length,
    rules,
    files,
    changes,
    configPath: options.inline ? undefined : toPosix(path.relative(resolved, configTarget)),
  };
};
