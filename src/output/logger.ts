import pc from "picocolors";

// resolve whether color output should be enabled, honoring the standard
// NO_COLOR / FORCE_COLOR conventions that picocolors evaluates incorrectly.
// picocolors treats any non-empty FORCE_COLOR (incl. "0") as enable, so we
// gate color ourselves and fall back to picocolors only for TTY/CI detection.
const resolveColorEnabled = (): boolean => {
  const env = process.env;
  if (env.NO_COLOR && env.NO_COLOR !== "" && env.NO_COLOR !== "0") return false;
  const force = env.FORCE_COLOR;
  if (force !== undefined) {
    const value = force.toLowerCase();
    if (value === "0" || value === "false" || value === "no" || value === "off" || value === "")
      return false;
    return true;
  }
  return pc.isColorSupported;
};

const colorEnabled = resolveColorEnabled();
const color = (fn: (text: string) => string) => (text: string) => (colorEnabled ? fn(text) : text);

// in --json mode all human-readable output moves to stderr so stdout carries
// only the machine-readable JSON stream
let jsonMode = false;

export const setJsonMode = (on: boolean): void => {
  jsonMode = on;
};

const write = (msg: string): void => (jsonMode ? console.error(msg) : console.log(msg));

// centralized logger so every module writes to stdout consistently
export const logger = {
  // always stdout: the JSON payload itself must not be diverted to stderr
  json: (msg: string) => console.log(msg),
  log: (msg: string) => write(msg),
  break: () => write(""),
  info: (msg: string) => write(color(pc.cyan)(msg)),
  success: (msg: string) => write(color(pc.green)(msg)),
  warn: (msg: string) => write(color(pc.yellow)(msg)),
  error: (msg: string) => write(color(pc.red)(msg)),
  dim: (msg: string) => write(color(pc.dim)(msg)),
};

// shorthand color wrappers for inline formatting
export const highlighter = {
  info: color(pc.cyan),
  success: color(pc.green),
  warn: color(pc.yellow),
  error: color(pc.red),
  dim: color(pc.dim),
  bold: color(pc.bold),
};

// strips ANSI SGR codes and OSC 8 hyperlink wrappers so we can calculate
// visible string width (the URL payload is not rendered)
/* eslint-disable no-control-regex */
export const stripAnsi = (str: string): string =>
  str.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "").replace(/\x1b\[[0-9;]*m/g, "");

// removes dangerous terminal control chars from untrusted content
// keeps \n and \t since those are safe for display. OSC 8 sequences are
// stripped whole first so their payload never leaks into the output.
export const sanitize = (str: string): string =>
  str
    .replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/\x1b\[[0-9;]*m/g, "");
/* eslint-enable no-control-regex */
