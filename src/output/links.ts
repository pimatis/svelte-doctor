import path from "node:path";
import { pathToFileURL } from "node:url";

// OSC 8 terminal hyperlinks: terminals that support them render the label as a
// clickable link, everyone else sees the label unchanged. Support is decided
// once per process so every location line is formatted the same way.

const readBoolEnv = (value: string | undefined): boolean | null => {
  if (value === undefined) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "" || normalized === "0" || normalized === "false") return false;
  if (normalized === "no" || normalized === "off") return false;
  return true;
};

const resolveHyperlinkSupport = (): boolean => {
  const env = process.env;

  if (readBoolEnv(env.NO_HYPERLINKS) === true) return false;

  // FORCE_HYPERLINK is the convention used by other CLIs (e.g. Vercel) so
  // scripts and tests can opt in even when stdout is not a TTY
  const forced = readBoolEnv(env.FORCE_HYPERLINK);
  if (forced !== null) return forced;

  if (!process.stdout.isTTY) return false;
  if (env.TERM === "dumb") return false;
  // CI logs and Docker output rarely implement OSC 8
  if (readBoolEnv(env.CI) === true) return false;

  return true;
};

const hyperlinksSupported = resolveHyperlinkSupport();

export const isHyperlinkSupported = (): boolean => hyperlinksSupported;

// file:// URL with an editor-friendly line/column anchor
export const buildFileUrl = (absolutePath: string, line?: number, column?: number): string => {
  const url = pathToFileURL(path.resolve(absolutePath));
  if (typeof line === "number" && Number.isFinite(line) && line > 0) {
    const columnSuffix =
      typeof column === "number" && Number.isFinite(column) && column > 0 ? `:${column}` : "";
    url.hash = `L${line}${columnSuffix}`;
  }
  return url.href;
};

export const linkFileLocation = (
  text: string,
  absolutePath: string,
  line?: number,
  column?: number,
): string => {
  if (!hyperlinksSupported) return text;
  return `\x1b]8;;${buildFileUrl(absolutePath, line, column)}\x1b\\${text}\x1b]8;;\x1b\\`;
};

// "src/App.svelte:12" as a clickable location. The displayed label can carry
// multiple lines (":3,7") while the link still targets the first one.
export const formatFileLocation = (
  displayPath: string,
  absolutePath: string,
  line?: number,
  column?: number,
  label?: string,
): string => linkFileLocation(label ?? displayPath, absolutePath, line, column);
