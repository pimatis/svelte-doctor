import fs from "node:fs";
import { highlighter, sanitize } from "./logger.js";

export interface CodeFrameOptions {
  // 1-based caret column; omitted when the diagnostic has no column
  column?: number;
  // lines of context before and after the target line
  context?: number;
  severity?: "error" | "warning";
  // hard cap for very long template lines so the terminal stays readable
  maxWidth?: number;
}

const DEFAULT_CONTEXT = 1;
const DEFAULT_MAX_WIDTH = 120;

// tabs are common in generated Svelte markup; expand them to two spaces and
// shift the caret so it still lands under the reported column
const expandTabs = (
  text: string,
  column: number | undefined,
): { text: string; column: number | undefined } => {
  if (!text.includes("\t")) return { text, column };

  let expanded = "";
  let adjusted = column !== undefined && column > 0 ? column : undefined;
  let position = 0;

  for (const char of text) {
    position += 1;
    if (char === "\t") {
      expanded += "  ";
      if (adjusted !== undefined && position < adjusted) adjusted += 1;
      continue;
    }
    expanded += char;
  }

  return { text: expanded, column: adjusted };
};

// keeps the interesting part of a long line visible and remaps the caret
const clampLine = (
  text: string,
  column: number | undefined,
  maxWidth: number,
): { text: string; column: number | undefined } => {
  if (text.length <= maxWidth) return { text, column };

  const target = column !== undefined && column > 0 ? column - 1 : 0;
  const start = Math.max(0, Math.min(target - Math.floor(maxWidth / 2), text.length - maxWidth));
  const prefix = start > 0 ? "…" : "";
  const suffix = start + maxWidth < text.length ? "…" : "";
  const clamped = prefix + text.slice(start, start + maxWidth) + suffix;
  const adjusted = column !== undefined && column > 0 ? column - start + prefix.length : undefined;

  return { text: clamped, column: adjusted };
};

export const renderCodeFrame = (
  source: string,
  line: number,
  options: CodeFrameOptions = {},
): string[] => {
  const lines = source.split(/\r?\n/);
  if (!Number.isFinite(line) || line < 1 || line > lines.length) return [];

  const context = Math.max(0, options.context ?? DEFAULT_CONTEXT);
  const start = Math.max(1, line - context);
  const end = Math.min(lines.length, line + context);
  const gutterWidth = String(end).length;
  const marker =
    options.severity === "error"
      ? highlighter.error
      : options.severity === "warning"
        ? highlighter.warn
        : (text: string) => text;

  const rendered: string[] = [];

  for (let current = start; current <= end; current++) {
    const expanded = expandTabs(lines[current - 1] ?? "", options.column);
    const clamped = clampLine(
      expanded.text,
      expanded.column,
      options.maxWidth ?? DEFAULT_MAX_WIDTH,
    );
    const gutter = `${String(current).padStart(gutterWidth)} │ `;

    if (current === line) {
      rendered.push(`  ${marker(">")} ${marker(gutter)}${sanitize(clamped.text)}`);
      if (clamped.column !== undefined && clamped.column > 0) {
        const caret = `${" ".repeat(Math.max(0, clamped.column - 1))}^`;
        rendered.push(
          `    ${highlighter.dim(`${" ".repeat(gutterWidth)} │ `)}${marker(sanitize(caret))}`,
        );
      }
      continue;
    }

    rendered.push(`    ${highlighter.dim(gutter)}${sanitize(clamped.text)}`);
  }

  return rendered;
};

// reads the file for a diagnostic location; a missing or unreadable file just
// means no frame, never a failed command
export const renderCodeFrameForFile = (
  filePath: string,
  line: number,
  options: CodeFrameOptions = {},
): string[] => {
  try {
    if (!fs.statSync(filePath).isFile()) return [];
    return renderCodeFrame(fs.readFileSync(filePath, "utf-8"), line, options);
  } catch {
    return [];
  }
};
