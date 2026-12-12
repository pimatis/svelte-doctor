export type Framework = "sveltekit" | "vite" | "vanilla" | "unknown";

export type RuleCategory =
  | "Correctness"
  | "Performance"
  | "Architecture"
  | "SvelteKit"
  | "Security"
  | "Bundle Size"
  | "Dead Code"
  | "Accessibility"
  | "Images"
  | "I18n"
  | "State & Reactivity";

export type Severity = "error" | "warning";
export type FileKind = "svelte" | "script";
export type RuleAppliesTo = FileKind | "all";
export type RuleCost = "low" | "medium" | "high";
export type DeadCodeMode = "off" | "lazy" | "full";
export type VerificationLevel = "diagnostics" | "typecheck" | "tests" | "full";
export type PackageManager = "npm" | "pnpm" | "bun";
export type CopyOutput = "clipboard" | "stdout" | "file";
export type CopyFormat = "prompt" | "raw";
export type CheckFormat = "text" | "table";
export type FailOn = "never" | "error" | "warning";
export type ScriptBlockKind = "instance" | "module" | "script";
export type RegressionRisk = "low" | "medium" | "high" | "critical";

export interface FixableSummary {
  autoFixable: number;
  aiFixable: number;
  manualRequired: number;
}

export interface RuleDocs {
  summary?: string;
  whyItMatters?: string;
  safeFix?: string;
  // documentation link surfaced as the SARIF helpUri
  url?: string;
}

export type PluginSource = "local" | "package";

// a plugin is a published package (svelte-doctor-plugin-*) or a local rule folder
// that contributes one or more custom Rule objects to the scan
export interface SvelteDoctorPlugin {
  name: string;
  version?: string;
  description?: string;
  homepage?: string;
  rules: Rule[];
  // set by the loader; never trust author-provided values for provenance
  meta?: PluginMeta;
}

// provenance metadata attached by the loader (not authored by the plugin)
export interface PluginMeta {
  // resolved package name for npm plugins, "local" for project rule folders
  packageName: string;
  // namespace used to build rule ids (package name or "local")
  namespace: string;
  source: PluginSource;
  // absolute path to the entry file that was executed
  entry: string;
  // true when loaded because autoDiscoverNpm scanned node_modules
  autoDiscovered: boolean;
}

// metadata about a plugin discovered and loaded for a project scan
export interface LoadedPlugin {
  name: string;
  // the namespace prefix used in rule ids (e.g. the npm package name)
  namespace: string;
  version: string | null;
  description: string | null;
  homepage: string | null;
  source: PluginSource;
  path: string;
  // npm package name when sourced from node_modules (null for local rules)
  packageName?: string;
  // true when this plugin was auto-loaded from node_modules (supply-chain surface)
  autoDiscovered: boolean;
  rules: Rule[];
}

export interface PluginConfig {
  // when false, disable every plugin and local rule (built-ins only)
  enabled?: boolean;
  // explicit npm plugin package names to load. This is the only way to run
  // third-party code by default: node_modules is NOT scanned automatically.
  include?: string[];
  // plugin package names to disable entirely
  exclude?: string[];
  // when true, every svelte-doctor-plugin-* dependency is executed. Off by
  // default because it runs arbitrary third-party code during your scan.
  autoDiscoverNpm?: boolean;
  // globs for runtime-loadable local rule files (default: svelte-doctor.rules/**\/*.{mjs,js,cjs})
  local?: string[];
}

export interface RuleLoadResult {
  rules: Rule[];
  plugins: LoadedPlugin[];
  warnings: string[];
}

export interface ScriptAstContext {
  filePath: string;
  source: string;
  startLine: number;
  endLine: number;
  isTypeScript: boolean;
  kind: ScriptBlockKind;
  sourceFile: any;
}

export interface Diagnostic {
  filePath: string;
  rule: string;
  severity: Severity;
  message: string;
  help: string;
  line: number;
  column: number;
  category: RuleCategory;
  weight?: number;
  fingerprint?: string;
  fixable?: boolean;
  suggestedFix?: string;
  workspace?: string;
  // origin plugin name when the diagnostic was produced by a custom rule
  plugin?: string;
}

export interface ProjectInfo {
  rootDirectory: string;
  projectName: string;
  svelteVersion: string | null;
  framework: Framework;
  hasTypeScript: boolean;
  hasPreprocess: boolean;
  sourceFileCount: number;
  usesRunes: boolean;
}

export interface ProjectFileManifest {
  svelteFiles: string[];
  scriptFiles: string[];
  sourceFileCount: number;
}

export interface ScoreResult {
  score: number;
  label: string;
  totalPenalty: number;
  categoryBreakdown: Partial<
    Record<
      RuleCategory,
      {
        count: number;
        errors: number;
        warnings: number;
        penalty: number;
      }
    >
  >;
}

export interface RuleTiming {
  // cumulative wall clock across all files, in ms
  totalMs: number;
  diagnostics: number;
}

export interface ScanMeta {
  totalDiagnostics: number;
  suppressedCount: number;
  fixableCount: number;
  totalFiles: number;
  affectedFiles: number;
  elapsedMs: number;
  baselineApplied: boolean;
  targetMode: "full" | "subset";
  // per-phase wall clock durations in ms (discovery, lint, deadCode, artifacts)
  phaseTimings?: Record<string, number>;
  // per-rule cumulative durations; only populated with --time-rules
  // (cache hits contribute no timings)
  ruleTimings?: Record<string, RuleTiming>;
}

export interface ScanResult {
  diagnostics: Diagnostic[];
  scoreResult: ScoreResult;
  meta: ScanMeta;
}

export interface ScanOptions {
  lint?: boolean;
  deadCode?: boolean;
  deadCodeMode?: DeadCodeMode;
  cache?: boolean;
  incremental?: boolean;
  scoreOnly?: boolean;
  json?: boolean;
  format?: CheckFormat;
  quiet?: boolean;
  targetFiles?: string[];
  // scan scope: CLI flags win over config when both are present
  rules?: string[];
  categories?: RuleCategory[];
  severities?: Severity[];
  baseline?: boolean;
  failOn?: FailOn;
  minScore?: number;
  jobs?: number;
  timeRules?: boolean;
}

export interface PackageJson {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  workspaces?: string[] | { packages: string[] };
}

// bundle/time budgets in kilobytes; a missing key disables that check
export interface BudgetConfig {
  javascript?: number;
  css?: number;
  chunk?: number;
  // measure gzip instead of raw bytes
  gzip?: boolean;
}

// i18n catalog discovery and comparison settings
export interface I18nConfig {
  // glob roots to search for locale catalogs (defaults cover common layouts)
  dirs?: string[];
  // locale the catalogs are compared against (default: first locale in config or "en")
  baseLocale?: string;
}

export interface SvelteDoctorConfig {
  ignore?: {
    rules?: string[];
    files?: string[];
  };
  plugins?: PluginConfig | boolean;
  lint?: boolean;
  deadCode?: boolean;
  cache?: boolean;
  budgets?: BudgetConfig;
  i18n?: I18nConfig;
  // per-rule severity remap applied while loading rules, plus an optional
  // category allowlist that limits which rules run during scans
  rules?: {
    severity?: Record<string, Severity>;
    categories?: RuleCategory[];
  };
  // default CI exit policy; explicit CLI flags take precedence
  ci?: {
    failOn?: FailOn;
    minScore?: number;
    maxErrors?: number;
    maxWarnings?: number;
  };
  watch?: {
    deadCode?: DeadCodeMode;
    // auto-apply deterministic fixes when a file is saved in watch mode
    fix?: boolean | { rules?: string[] };
  };
  fix?: {
    verifyLevel?: VerificationLevel;
    maxFiles?: number;
  };
  reports?: {
    html?: string;
    junit?: string;
    markdown?: string;
  };
}

export interface ScoreHistoryEntry {
  timestamp: string;
  score: number;
  label: string;
  errors: number;
  warnings: number;
  filesScanned: number;
  filesAffected: number;
}

export interface RuleContextMeta {
  hasScript: boolean;
  hasStyle: boolean;
  isServerOnly: boolean;
  isUniversal: boolean;
}

export interface RuleContext {
  filePath: string;
  projectRoot: string;
  source: string;
  compiledSource?: string;
  lines: string[];
  fileKind: FileKind;
  ast: any;
  scriptBlocks: ScriptAstContext[];
  projectInfo: ProjectInfo;
  analysisMeta: RuleContextMeta;
}

export interface Rule {
  name: string;
  // fully-qualified id: bare for built-ins, "<namespace>/<name>" for plugin/local rules.
  // set by the loader; built-in rules keep id === name.
  id?: string;
  category: RuleCategory;
  severity: Severity;
  message: string;
  help: string;
  appliesTo?: RuleAppliesTo[];
  requiresAst?: boolean;
  cost?: RuleCost;
  autofixable?: boolean;
  docs?: RuleDocs;
  // set automatically by the loader for rules contributed by a plugin
  plugin?: string;
  check: (ctx: RuleContext) => Diagnostic[];
  fix?: (source: string, diagnostic: Diagnostic) => string;
}

export interface AgentInfo {
  name: string;
  command: string;
  /** CLI flag value for --agent (defaults to command when omitted) */
  id?: string;
  /** Extra CLI args for the selected execution mode */
  getSpawnArgs?: (cwd: string, mode: "safe" | "unsafe") => string[];
  /** If true, pass prompt as last CLI arg instead of stdin (Cursor does not read stdin) */
  usePromptAsArg?: boolean;
  /** Format raw streaming output (e.g. JSONL) into readable lines; return null to skip */
  formatStreamingOutput?: (line: string) => string | null;
  available: boolean;
}

export interface ScanCacheEntry {
  filePath: string;
  mtimeMs: number;
  size: number;
  diagnostics: Diagnostic[];
}

export interface ScanCacheData {
  version: number;
  // identity of the CLI version + rule set that produced this cache;
  // a mismatch invalidates the whole cache so rule changes never serve stale hits
  rulesSignature?: string;
  files: Record<string, ScanCacheEntry>;
  deadCode?: {
    diagnostics: Diagnostic[];
    sourceSignature: string;
  };
}

export interface UpdateOptions {
  checkOnly?: boolean;
  dryRun?: boolean;
  manager?: PackageManager;
  tag?: "latest";
  json?: boolean;
}

export interface UpdateResult {
  packageName: string;
  currentVersion: string;
  latestVersion: string;
  manager: PackageManager;
  installCommand: string[];
  updated: boolean;
  alreadyLatest: boolean;
  dryRun: boolean;
}

export interface CopyOptions {
  enabled?: boolean;
  output?: CopyOutput;
  filePath?: string;
  maxDiagnostics?: number;
  errorsOnly?: boolean;
  format?: CopyFormat;
}

export interface CopyResult {
  copied: boolean;
  output: CopyOutput | "stdout-fallback";
  filePath?: string;
  diagnosticsIncluded: number;
}

export interface BaselineEntry {
  fingerprint: string;
  rule: string;
  severity: Severity;
  category: RuleCategory;
  filePath: string;
  line: number;
  column: number;
  message: string;
}

export interface BaselineFile {
  version: number;
  generatedAt: string;
  entries: BaselineEntry[];
}

export interface WorkspaceInfo {
  name: string;
  directory: string;
  relativePath: string;
}

export interface ApplyOptions {
  dryRun?: boolean;
  json?: boolean;
  rules?: string[];
  write?: boolean;
  targetFiles?: string[];
  // limit candidates to error-severity diagnostics (--errors-only)
  errorsOnly?: boolean;
}

export interface WatchFixOptions {
  // auto-apply deterministic fixes to saved files
  enabled: boolean;
  // restrict auto-fixes to specific rules (rule names or namespaced ids)
  rules?: string[];
}

export interface WatchOptions {
  deadCode?: DeadCodeMode;
  fix?: WatchFixOptions;
  incremental?: boolean;
  targetFiles?: string[];
  // scan scope for the watch session (CLI flags win over config)
  rules?: string[];
  categories?: RuleCategory[];
  severities?: Severity[];
}

// confidence tier of a deterministic fix:
// auto-safe = mechanical rewrite (import swaps, attribute adds, state unwraps)
// review-needed = semantic transform or third-party fix worth eyeballing
// manual = diagnostic marked fixable but no deterministic fixer exists
export type FixConfidence = "auto-safe" | "review-needed" | "manual";

export interface ApplyFileChange {
  filePath: string;
  changed: boolean;
  appliedRules: string[];
  // worst tier among the applied rules (only set when changed)
  confidence?: FixConfidence;
  diff?: string;
}

export interface ApplyPlanEntry {
  filePath: string;
  line: number;
  rule: string;
  severity: Diagnostic["severity"];
  confidence: FixConfidence;
  estimatedMinutes: number;
}

export interface ApplyResult {
  changedFiles: number;
  evaluatedFiles: number;
  appliedRules: string[];
  files: ApplyFileChange[];
  diagnosticsConsidered: number;
  // candidate diagnostics grouped by fix confidence tier
  fixConfidence: Record<FixConfidence, number>;
  // per-diagnostic fix plan, sorted by severity, confidence, file and line
  plan: ApplyPlanEntry[];
  write: boolean;
}
