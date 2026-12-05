import fs from "node:fs";
import path from "node:path";
import { collectFiles } from "../fs/walker.js";
import { toPosix } from "../fs/normalize.js";
import { writeFileAtomicSafe } from "../fs/safe-write.js";
import { scanSource } from "./scanner.js";
import type { Diagnostic } from "../types.js";

const DIRECTIVE_PATTERN = /svelte-doctor-ignore(?:-(file|line|next-line))?/g;
const RULE_TOKEN_PATTERN = /[a-zA-Z0-9][\w/-]*/g;
const SOURCE_PATTERN = /\.(?:svelte|svelte\.(?:js|ts)|ts|js)$/;

interface Directive {
  index: number;
  targetLine: number | "file";
  rules: string[];
  all: boolean;
}

export interface UnsuppressResult {
  filesScanned: number;
  directivesFound: number;
  removed: number;
  changedFiles: string[];
  dryRun: boolean;
}

const findDirectives = (source: string): Directive[] => {
  const directives: Directive[] = [];
  for (const match of source.matchAll(DIRECTIVE_PATTERN)) {
    const lineStart = source.lastIndexOf("\n", match.index) + 1;
    const nextNewline = source.indexOf("\n", match.index);
    const lineEnd = nextNewline === -1 ? source.length : nextNewline;
    const prefix = source.slice(lineStart, match.index);
    const explanation = source.slice(match.index + match[0].length, lineEnd).split("--", 1)[0];
    const rules = explanation.match(RULE_TOKEN_PATTERN) ?? [];
    const standalone = /^(?:\s|\/\/|\/\*|\*|<!--)+$/.test(prefix);
    const line = source.slice(0, match.index).split("\n").length;
    const suffix = match[1];

    let targetLine: number | "file";
    if (suffix === "file" && standalone) targetLine = "file";
    else if (suffix === "line") targetLine = line;
    else if (suffix === "next-line" || standalone) targetLine = line + 1;
    else targetLine = line;

    directives.push({ index: match.index, targetLine, rules, all: rules.length === 0 });
  }
  return directives;
};

// removes directives from the end of the source so earlier offsets stay valid
const stripDirectives = (source: string, directives: Directive[]): string => {
  let stripped = source;
  for (const directive of [...directives].sort((a, b) => b.index - a.index)) {
    const lineStart = source.lastIndexOf("\n", directive.index) + 1;
    const nextNewline = source.indexOf("\n", directive.index);
    const lineEnd = nextNewline === -1 ? source.length : nextNewline;
    const prefix = source.slice(lineStart, directive.index);
    const commentOnly = /^(?:\s|\/\/|\/\*|\*|<!--)+$/.test(prefix);
    if (commentOnly) {
      stripped =
        stripped.slice(0, lineStart) + stripped.slice(nextNewline === -1 ? lineEnd : lineEnd + 1);
    } else {
      stripped = stripped.slice(0, directive.index) + stripped.slice(lineEnd);
    }
  }
  return stripped;
};

const isStale = (directive: Directive, diagnostics: Diagnostic[]): boolean => {
  const matching = diagnostics.filter(
    (diagnostic) => directive.all || directive.rules.includes(diagnostic.rule),
  );
  if (directive.targetLine === "file") return matching.length === 0;
  return !matching.some((diagnostic) => diagnostic.line === directive.targetLine);
};

export const runUnsuppress = async (
  directory: string,
  options: { dryRun?: boolean } = {},
): Promise<UnsuppressResult> => {
  const resolved = path.resolve(directory);
  const files = collectFiles(resolved, SOURCE_PATTERN);
  const result: UnsuppressResult = {
    filesScanned: files.length,
    directivesFound: 0,
    removed: 0,
    changedFiles: [],
    dryRun: options.dryRun === true,
  };

  for (const absolute of files) {
    const source = fs.readFileSync(absolute, "utf-8");
    if (!source.includes("svelte-doctor-ignore")) continue;

    const directives = findDirectives(source);
    if (directives.length === 0) continue;
    result.directivesFound += directives.length;

    const displayPath = toPosix(path.relative(resolved, absolute));
    const stripped = stripDirectives(source, directives);
    const { diagnostics } = await scanSource({
      projectRoot: resolved,
      filePath: absolute,
      displayPath,
      source: stripped,
    });
    const stale = directives.filter((directive) => isStale(directive, diagnostics));
    if (stale.length === 0) continue;

    const cleaned = stripDirectives(source, stale);
    if (cleaned !== source && options.dryRun !== true) {
      writeFileAtomicSafe(resolved, absolute, cleaned, {
        mode: 0o644,
        pathMessage: "Suppression target must stay inside project root.",
        symlinkFileMessage: "Refusing to write suppression through symlinked file.",
        symlinkDirectoryMessage: "Refusing to write suppression through symlinked directory.",
      });
    }
    result.removed += stale.length;
    result.changedFiles.push(displayPath);
  }

  return result;
};
