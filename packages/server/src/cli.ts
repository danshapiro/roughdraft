import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type RfmDiagnostic,
  validateRoughdraftMarkdown,
} from "@roughdraft/rfm";
import {
  ROUGHDRAFT_BIND_HOST,
  ROUGHDRAFT_DEFAULT_PORT,
  ROUGHDRAFT_LOOPBACK_HOSTS,
  ROUGHDRAFT_PUBLIC_HOST,
} from "./network.js";
import { findAvailablePort } from "./ports.js";
import { logServerEvent } from "./diagnostics.js";
import {
  COMPARISON_COMMANDS,
  isComparisonCommand,
  printComparisonHelp,
  runComparisonCommand,
} from "./comparison-cli.js";
import { resolveUpdateStatus, type UpdateStatus } from "./update-status.js";

const AGENT_SETUP_URL = "https://roughdraft.md/setup.md";
const ROUGHDRAFT_FLAVORED_MARKDOWN_SPEC_URL =
  "https://roughdraft.md/spec/roughdraft-flavored-markdown.md";
const AGENT_SETUP_PROMPT = `Install Roughdraft for me using \`npm i -g roughdraft\`, then read ${AGENT_SETUP_URL} and set yourself up to use it.`;
const STATUS_PATH = "/api/status";
const STATUS_TIMEOUT_MS = 750;
const SERVER_WAIT_ATTEMPTS = 40;
const SERVER_WAIT_DELAY_MS = 150;
const PROCESS_WAIT_ATTEMPTS = 20;
const PROCESS_WAIT_DELAY_MS = 150;
const USAGE_ERROR = 2;
const KNOWN_COMMANDS = [
  ...COMPARISON_COMMANDS,
  "open",
  "start",
  "status",
  "stop",
  "watch",
  "mcp",
  "doctor",
  "help",
  "agent-setup",
  "criticmarkup",
  "source-service",
] as const;

export interface RoughdraftServerState {
  port: number;
  pid: number;
  startedAt: string;
  url: string;
}

interface StatusPayload {
  backend?: string;
  pid?: number;
  projectDir?: string;
  serverRoot?: string;
  port?: number;
}

interface DevFrontendState {
  apiPort: number | null;
  appPort: number;
  mode?: "full-dev" | "preview-web";
  repoRoot: string;
  startedAt: string;
  url: string;
}

interface LiveDevFrontend {
  frontendUrl: string;
  apiUrl: string | null;
}

export interface SpawnedServer {
  pid: number;
}

export interface CliDependencies {
  env: NodeJS.ProcessEnv;
  cwd: string;
  fetchImpl: typeof fetch;
  findAvailablePortImpl: typeof findAvailablePort;
  sleepImpl: (ms: number) => Promise<void>;
  spawnServerProcess: (options: {
    port: number;
    projectDir: string;
  }) => Promise<SpawnedServer> | SpawnedServer;
  isProcessRunning: (pid: number) => boolean;
  stopProcess: (pid: number) => Promise<void>;
  openUrl: (url: string) => OpenMode;
  resolveUpdateStatus: () => Promise<UpdateStatus>;
  log: (message: string) => void;
  error: (message: string) => void;
}

type OpenMode = "browser" | "chrome-app" | "disabled" | "none";

interface EnsureRunningResult {
  server: {
    port: number;
    url: string;
    tracked: boolean;
    pid: number | null;
    startedAt: string | null;
  };
  reused: boolean;
  portChanged: boolean;
}

interface ReusableServer {
  port: number;
  url: string;
  tracked: boolean;
  pid: number | null;
  startedAt: string | null;
}

type KnownCommand = (typeof KNOWN_COMMANDS)[number];

interface ParsedGlobalFlags {
  help: boolean;
  json: boolean;
  noColor: boolean;
  version: boolean;
}

interface ParsedCli {
  command: string | null;
  global: ParsedGlobalFlags;
  rest: string[];
}

interface ParsedCommandOptions {
  all: boolean;
  help: boolean;
  json: boolean;
  port?: string;
  stateDir?: string;
  stateFile?: string;
  positionals: string[];
}

const currentServerRoot = path.resolve(
  fileURLToPath(new URL("../../..", import.meta.url)),
);

function readPackageVersion(): string {
  try {
    const packageJsonPath = path.join(currentServerRoot, "package.json");
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {}

  return "0.0.0";
}

function emitJson(log: (message: string) => void, value: unknown) {
  log(JSON.stringify(value, null, 2));
}

function parseGlobalArgs(args: string[]): ParsedCli {
  const global: ParsedGlobalFlags = {
    help: false,
    json: false,
    noColor: false,
    version: false,
  };
  const rest = [...args];
  const commandParts: string[] = [];

  while (rest.length > 0) {
    const arg = rest.shift();
    if (!arg) break;

    if (arg === "--") {
      commandParts.push(...rest);
      break;
    }

    if (arg === "-h" || arg === "--help") {
      global.help = true;
      continue;
    }

    if (arg === "--version") {
      global.version = true;
      continue;
    }

    if (arg === "--json") {
      global.json = true;
      continue;
    }

    if (arg === "--no-color") {
      global.noColor = true;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    }

    commandParts.push(arg, ...rest);
    break;
  }

  const [command, ...commandRest] = commandParts;
  return {
    command: command ?? null,
    global,
    rest: commandRest,
  };
}

function takeFlagValue(
  args: string[],
  index: number,
  flag: string,
): { value: string; nextIndex: number } {
  const value = args[index + 1];
  if (!value || value.startsWith("-")) {
    throw new Error(`${flag} requires a value.`);
  }

  return { value, nextIndex: index + 1 };
}

function parseCommandOptions(
  args: string[],
  options: {
    allowAll?: boolean;
    allowPort?: boolean;
  },
): ParsedCommandOptions {
  const parsed: ParsedCommandOptions = {
    all: false,
    help: false,
    json: false,
    positionals: [],
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--") {
      parsed.positionals.push(...args.slice(index + 1));
      break;
    }

    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      continue;
    }

    if (arg === "--json") {
      parsed.json = true;
      continue;
    }

    if (arg === "--all") {
      if (!options.allowAll) throw new Error(`Unknown flag: ${arg}`);
      parsed.all = true;
      continue;
    }

    if (arg === "--port") {
      if (!options.allowPort) throw new Error(`Unknown flag: ${arg}`);
      const next = takeFlagValue(args, index, arg);
      parsed.port = next.value;
      index = next.nextIndex;
      continue;
    }

    if (arg.startsWith("--port=")) {
      if (!options.allowPort) throw new Error(`Unknown flag: --port`);
      parsed.port = arg.slice("--port=".length);
      continue;
    }

    if (arg === "--state-file") {
      const next = takeFlagValue(args, index, arg);
      parsed.stateFile = next.value;
      index = next.nextIndex;
      continue;
    }

    if (arg.startsWith("--state-file=")) {
      parsed.stateFile = arg.slice("--state-file=".length);
      continue;
    }

    if (arg === "--state-dir") {
      const next = takeFlagValue(args, index, arg);
      parsed.stateDir = next.value;
      index = next.nextIndex;
      continue;
    }

    if (arg.startsWith("--state-dir=")) {
      parsed.stateDir = arg.slice("--state-dir=".length);
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    }

    parsed.positionals.push(arg);
  }

  return parsed;
}

function applyCliEnvOverrides(
  deps: CliDependencies,
  options: ParsedCommandOptions,
): CliDependencies {
  return {
    ...deps,
    env: {
      ...deps.env,
      ...(options.port ? { ROUGHDRAFT_PORT: options.port } : {}),
      ...(options.stateDir ? { ROUGHDRAFT_STATE_DIR: options.stateDir } : {}),
      ...(options.stateFile
        ? { ROUGHDRAFT_STATE_FILE: options.stateFile }
        : {}),
    },
  };
}

function isKnownCommand(value: string): value is KnownCommand {
  return (KNOWN_COMMANDS as readonly string[]).includes(value);
}

function isPathLikeInput(value: string): boolean {
  return (
    value.toLowerCase().endsWith(".md") ||
    value.startsWith(".") ||
    value.startsWith("/") ||
    value.startsWith("~") ||
    /^[a-zA-Z]:[\\/]/.test(value) ||
    value.includes("/") ||
    value.includes("\\")
  );
}

function levenshteinDistance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  const current = Array.from({ length: b.length + 1 }, () => 0);

  for (let aIndex = 1; aIndex <= a.length; aIndex += 1) {
    current[0] = aIndex;
    for (let bIndex = 1; bIndex <= b.length; bIndex += 1) {
      current[bIndex] = Math.min(
        previous[bIndex] + 1,
        current[bIndex - 1] + 1,
        previous[bIndex - 1] + (a[aIndex - 1] === b[bIndex - 1] ? 0 : 1),
      );
    }
    previous.splice(0, previous.length, ...current);
  }

  return previous[b.length] ?? 0;
}

function suggestCommand(command: string): string | null {
  const suggestion = KNOWN_COMMANDS.map((candidate) => ({
    candidate,
    distance: levenshteinDistance(command, candidate),
  })).sort((left, right) => left.distance - right.distance)[0];

  return suggestion && suggestion.distance <= 3 ? suggestion.candidate : null;
}

type SpawnSyncCommand = typeof spawnSync;
type OpenDetachedCommand = typeof openDetached;

function hasChromeAppMode(
  platform: NodeJS.Platform = process.platform,
  spawnSyncCommand: SpawnSyncCommand = spawnSync,
) {
  if (platform !== "darwin") return false;
  return (
    spawnSyncCommand("open", ["-Ra", "Google Chrome"], {
      stdio: "ignore",
    }).status === 0
  );
}

function openDetached(command: string, args: string[]) {
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

function resolveDefaultBrowserBundleId(
  platform: NodeJS.Platform = process.platform,
  spawnSyncCommand: SpawnSyncCommand = spawnSync,
): string | null {
  if (platform !== "darwin") return null;

  const result = spawnSyncCommand(
    "plutil",
    [
      "-extract",
      "LSHandlers",
      "json",
      "-o",
      "-",
      path.join(
        os.homedir(),
        "Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist",
      ),
    ],
    {
      encoding: "utf8",
      windowsHide: true,
    },
  );

  if (result.status !== 0) return null;

  try {
    const handlers = JSON.parse(result.stdout) as Array<{
      LSHandlerRoleAll?: string;
      LSHandlerURLScheme?: string;
    }>;
    return (
      handlers
        .find((handler) => handler.LSHandlerURLScheme === "http")
        ?.LSHandlerRoleAll?.trim()
        .toLowerCase() ?? null
    );
  } catch {
    return null;
  }
}

function isChromeBundleId(bundleId: string | null): boolean {
  return bundleId === "com.google.chrome";
}

export function createDefaultOpenUrl({
  env = process.env,
  platform = process.platform,
  spawnSyncCommand = spawnSync,
  openDetachedCommand = openDetached,
}: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  spawnSyncCommand?: SpawnSyncCommand;
  openDetachedCommand?: OpenDetachedCommand;
} = {}): (url: string) => OpenMode {
  return (url: string) => {
    if (env.ROUGHDRAFT_NO_OPEN === "1") {
      return "disabled";
    }

    if (
      isChromeBundleId(
        resolveDefaultBrowserBundleId(platform, spawnSyncCommand),
      )
    ) {
      if (hasChromeAppMode(platform, spawnSyncCommand)) {
        openDetachedCommand("open", [
          "-na",
          "Google Chrome",
          "--args",
          `--app=${url}`,
        ]);
        return "chrome-app";
      }
    }

    if (platform === "darwin") {
      openDetachedCommand("open", [url]);
      return "browser";
    }

    if (platform === "linux") {
      openDetachedCommand("xdg-open", [url]);
      return "browser";
    }

    if (platform === "win32") {
      openDetachedCommand("cmd", ["/c", "start", "", url]);
      return "browser";
    }

    return "none";
  };
}

function defaultOpenUrl(url: string): OpenMode {
  return createDefaultOpenUrl()(url);
}

function defaultIsProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

async function defaultStopProcess(pid: number): Promise<void> {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") {
      throw error;
    }
    return;
  }

  for (let attempt = 0; attempt < PROCESS_WAIT_ATTEMPTS; attempt += 1) {
    if (!defaultIsProcessRunning(pid)) {
      return;
    }
    await sleep(PROCESS_WAIT_DELAY_MS);
  }

  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") {
      throw error;
    }
  }
}

function defaultSpawnServerProcess(options: {
  port: number;
  projectDir: string;
}): SpawnedServer {
  const serverEntryPath = fileURLToPath(new URL("./child.js", import.meta.url));
  const child = spawn(
    process.execPath,
    [
      serverEntryPath,
      "--port",
      String(options.port),
      "--project-dir",
      options.projectDir,
    ],
    {
      cwd: options.projectDir,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: process.env,
    },
  );

  child.unref();

  if (!child.pid) {
    throw new Error("Failed to start Roughdraft in the background.");
  }

  return { pid: child.pid };
}

export function createCliDependencies(
  overrides: Partial<CliDependencies> = {},
): CliDependencies {
  const fetchImpl = overrides.fetchImpl ?? fetch;

  return {
    env: overrides.env ?? process.env,
    cwd: overrides.cwd ?? process.cwd(),
    fetchImpl,
    findAvailablePortImpl: overrides.findAvailablePortImpl ?? findAvailablePort,
    sleepImpl: overrides.sleepImpl ?? ((ms) => sleep(ms)),
    spawnServerProcess:
      overrides.spawnServerProcess ?? defaultSpawnServerProcess,
    isProcessRunning: overrides.isProcessRunning ?? defaultIsProcessRunning,
    stopProcess: overrides.stopProcess ?? defaultStopProcess,
    openUrl: overrides.openUrl ?? defaultOpenUrl,
    resolveUpdateStatus:
      overrides.resolveUpdateStatus ??
      (() => resolveUpdateStatus({ fetchImpl })),
    log: overrides.log ?? ((message) => console.log(message)),
    error: overrides.error ?? ((message) => console.error(message)),
  };
}

async function printUpdateNoticeIfAvailable(deps: CliDependencies) {
  try {
    const updateStatus = await deps.resolveUpdateStatus();
    if (!updateStatus.updateAvailable) return;

    deps.log(
      `Roughdraft update available: ${updateStatus.currentVersion} -> ${updateStatus.latestVersion}. Run \`${updateStatus.updateCommand}\` to update.`,
    );
  } catch {}
}

function printHelp(log: (message: string) => void) {
  log("Roughdraft is a local Markdown review app for AI-assisted workflows.");
  log("");
  log("Usage:");
  log("  roughdraft [flags] <command> [args]");
  log("  roughdraft <path>  (same as edit <path>)");
  log("");
  log("Commands:");
  log(
    "  edit FILE          Open or create a named Markdown file with autosave",
  );
  log(
    "  propose TARGET --after CANDIDATE  Review edits before writing the target",
  );
  log("  review TARGET --before SNAPSHOT  Keep or revert changes already made");
  log(
    "  compare BEFORE AFTER             Compare frozen versions without writing",
  );
  log("  comparison ID                    Resume a saved comparison review");
  log("  snapshot FILE --out SNAPSHOT      Save an exact copy before editing");
  log("  start              Start or reuse the background server");
  log("  status             Show server status");
  log("  stop               Stop the managed background server");
  log(
    "  source-service --config CONFIG    Serve authorized originals over a private local socket",
  );
  log("  mcp                Start the experimental stdio MCP server");
  log("  doctor [path]      Diagnose setup or validate Markdown");
  log("  help agent         Print the agent setup prompt");
  log("  help criticmarkup  Show CriticMarkup examples");
  log("  agent-setup        Print the agent setup prompt");
  log("  criticmarkup       Show CriticMarkup examples");
  log("");
  log("Flags:");
  log("  -h, --help         Show help");
  log("  --version          Print version");
  log("  --json             Print JSON for supported commands");
  log("  --no-color         Disable color");
  log("");
  log("Examples:");
  log("  roughdraft edit ./draft.md --autosave none");
  log("  roughdraft edit ./draft.md --json");
  log('  roughdraft comparison "FULL_REVIEW_URL" --read --json');
  log("  roughdraft status --json");
  log("");
  log(
    "Markdown format: CommonMark + GFM (tables, task lists, strikethrough, fenced code, autolinks), YAML frontmatter, [^note] endnotes, and CriticMarkup.",
  );
  log(
    "Separate prose paragraphs with a blank line (a single newline stays in the same paragraph).",
  );
  log("");
  log(`Agent setup: ${AGENT_SETUP_URL}`);
  log("Use `roughdraft help agent` for a copyable setup prompt.");
}

function retiredCommandMessage(command: "open" | "watch"): string {
  return command === "open"
    ? "The legacy `roughdraft open` workflow has been removed. Use `roughdraft edit FILE --autosave FILE` to edit a file, or `--autosave none` for a saved review without writing the source."
    : 'The legacy `roughdraft watch` workflow has been removed. Read saved feedback with `roughdraft comparison "FULL_REVIEW_URL" --read --json`, or explicitly wait with `roughdraft comparison "FULL_REVIEW_URL" --watch`.';
}

function printCommandHelp(
  command: KnownCommand,
  log: (message: string) => void,
) {
  if (isComparisonCommand(command)) {
    printComparisonHelp(command, log);
    return;
  }
  if (command === "open" || command === "watch") {
    log(retiredCommandMessage(command));
    return;
  }

  if (command === "start") {
    log("Usage:");
    log("  roughdraft start [--port <port>] [--json]");
    log("");
    log("Starts or reuses the background Roughdraft server.");
    log("");
    log("Flags:");
    log("  --json               Print machine-readable output");
    log("  --port <port>        Preferred server port");
    log("  --state-file <path>  Server state file");
    log("  --state-dir <dir>    Directory containing server.json");
    return;
  }

  if (command === "status") {
    log("Usage:");
    log("  roughdraft status [--json]");
    log("");
    log("Shows whether Roughdraft is running.");
    log("");
    log("Flags:");
    log("  --json               Print machine-readable output");
    log("  --state-file <path>  Server state file");
    log("  --state-dir <dir>    Directory containing server.json");
    return;
  }

  if (command === "stop") {
    log("Usage:");
    log("  roughdraft stop [--all]");
    log("");
    log("Stops the managed background Roughdraft server.");
    log("");
    log("Flags:");
    log(
      "  --all                Also stop a confidently detected unmanaged server",
    );
    log("  --state-file <path>  Server state file");
    log("  --state-dir <dir>    Directory containing server.json");
    return;
  }

  if (command === "mcp") {
    log("Usage:");
    log("  roughdraft mcp");
    log("");
    log("Starts Roughdraft's experimental stdio MCP server.");
    return;
  }

  if (command === "doctor") {
    log("Usage:");
    log("  roughdraft doctor [path] [--json]");
    log("");
    log(
      "Diagnoses local Roughdraft setup and server state, or validates one Markdown file.",
    );
    log("");
    log("Flags:");
    log("  --json               Print machine-readable output");
    log("  --state-file <path>  Server state file");
    log("  --state-dir <dir>    Directory containing server.json");
    return;
  }

  if (command === "help") {
    printHelp(log);
    return;
  }

  if (command === "agent-setup") {
    printAgentHelp(log);
    return;
  }

  printCriticMarkupHelp(log);
}

function printAgentHelp(log: (message: string) => void) {
  log("To set up your coding agent, paste this into it:");
  log("");
  log(AGENT_SETUP_PROMPT);
  log("");
  log(
    "For edit FILE --autosave none, comparison FULL_REVIEW_URL --read --json returns saved feedback and reports source drift in targetChanged/liveSourceChanged. Read the current source file too before making further edits.",
  );
  log("");
  log(`Live setup instructions: ${AGENT_SETUP_URL}`);
  log("");
  log(
    "This command only prints setup text. It does not edit agent instruction files.",
  );
}

function printCriticMarkupHelp(log: (message: string) => void) {
  log("CriticMarkup reference:");
  log("  {>>comment<<}       Comment");
  log("  {++new text++}      Insertion");
  log("  {--old text--}      Deletion");
  log("  {~~old~>new~~}      Substitution");
  log("  {==text==}          Highlight");
  log("");
  log("Examples:");
  log("  The intro {~~is vague~>needs a tighter claim~~}.");
  log("  Add {>>one concrete example here<<} before the conclusion.");
  log("");
  log("When adding new review feedback:");
  log(
    "  Prefer compact references like {>>Comment<<}{#c1} with metadata in final YAML endmatter.",
  );
  log(
    "  Use `c1`, `c2`, etc. for comment ids and `s1`, `s2`, etc. for suggested-change ids.",
  );
  log(
    "  Set `by` to your agent or author label and `at` to the current ISO timestamp.",
  );
  log("");
  log("Anchored comment with id:");
  log("  Review {==this sentence==}{>>Needs a source<<}{#c1}.");
  log("  ---");
  log("  comments:");
  log("    c1:");
  log("      by: AI");
  log('      at: "2026-04-28T12:00:00.000Z"');
  log("");
  log("Suggested changes with ids:");
  log("  Add {++one concrete example++}{#s1}.");
  log("  Replace {~~vague phrasing~>specific wording~~}{#s2}.");
  log("  ---");
  log("  suggestions:");
  log("    s1:");
  log("      by: AI");
  log('      at: "2026-04-28T12:10:00.000Z"');
  log("    s2:");
  log("      by: AI");
  log('      at: "2026-04-28T12:11:00.000Z"');
  log("");
  log("Reply to an existing comment:");
  log("  Store replies in `comments.<id>.body` with `re: <parent-id>`.");
  log("");
  log("Reply guidance:");
  log(
    "  Existing inline attribute metadata is still accepted for compatibility.",
  );
  log(
    "  Comment ids are document-local and usually look like `c1`, `c2`, `c3`.",
  );
  log("");
  log("Code blocks:");
  log(
    "  Treat CriticMarkup inside fenced code blocks as literal example text.",
  );
  log("");
  log("Full spec:");
  log(`  ${ROUGHDRAFT_FLAVORED_MARKDOWN_SPEC_URL}`);
}

function parsePort(value: string | undefined): number {
  const parsed = Number.parseInt(value || "", 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : ROUGHDRAFT_DEFAULT_PORT;
}

function getPreferredPort(env: NodeJS.ProcessEnv): number {
  return parsePort(env.ROUGHDRAFT_PORT || env.PORT);
}

function buildPublicBaseUrl(port: number): string {
  return `http://${ROUGHDRAFT_PUBLIC_HOST}:${port}`;
}

function getDevFrontendStateFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicitFile = env.ROUGHDRAFT_DEV_FRONTEND_STATE_FILE?.trim();
  if (explicitFile) {
    return path.resolve(explicitFile);
  }

  return path.join(currentServerRoot, ".context", "dev-frontend.json");
}

function buildLoopbackUrl(host: string, port: number, pathname = "/"): URL {
  const baseHost = host.includes(":") ? `[${host}]` : host;
  return new URL(`http://${baseHost}:${port}${pathname}`);
}

export function getServerStateFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicitFile = env.ROUGHDRAFT_STATE_FILE?.trim();
  if (explicitFile) {
    return path.resolve(explicitFile);
  }

  const explicitDir = env.ROUGHDRAFT_STATE_DIR?.trim();
  if (explicitDir) {
    return path.join(path.resolve(explicitDir), "server.json");
  }

  return path.join(os.homedir(), ".roughdraft", "server.json");
}

function isValidServerState(value: unknown): value is RoughdraftServerState {
  if (!value || typeof value !== "object") return false;

  const candidate = value as Partial<RoughdraftServerState>;
  return (
    typeof candidate.port === "number" &&
    Number.isFinite(candidate.port) &&
    typeof candidate.pid === "number" &&
    Number.isFinite(candidate.pid) &&
    typeof candidate.startedAt === "string" &&
    candidate.startedAt.length > 0 &&
    typeof candidate.url === "string" &&
    candidate.url.length > 0
  );
}

function isValidDevFrontendState(value: unknown): value is DevFrontendState {
  if (!value || typeof value !== "object") return false;

  const candidate = value as Partial<DevFrontendState>;
  return (
    (candidate.apiPort === null ||
      (typeof candidate.apiPort === "number" &&
        Number.isFinite(candidate.apiPort))) &&
    typeof candidate.appPort === "number" &&
    Number.isFinite(candidate.appPort) &&
    (candidate.mode === undefined ||
      candidate.mode === "full-dev" ||
      candidate.mode === "preview-web") &&
    typeof candidate.repoRoot === "string" &&
    candidate.repoRoot.length > 0 &&
    typeof candidate.startedAt === "string" &&
    candidate.startedAt.length > 0 &&
    typeof candidate.url === "string" &&
    candidate.url.length > 0
  );
}

function readServerStateFromDisk(
  stateFilePath: string,
): RoughdraftServerState | null {
  try {
    const raw = fs.readFileSync(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (isValidServerState(parsed)) {
      return parsed;
    }
  } catch {}

  if (fs.existsSync(stateFilePath)) {
    removeServerStateFile(stateFilePath);
  }

  return null;
}

function readDevFrontendStateFromDisk(
  stateFilePath: string,
): DevFrontendState | null {
  try {
    const raw = fs.readFileSync(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (isValidDevFrontendState(parsed)) {
      return parsed;
    }
  } catch {}

  return null;
}

function writeServerStateToDisk(
  stateFilePath: string,
  state: RoughdraftServerState,
) {
  fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
  fs.writeFileSync(stateFilePath, `${JSON.stringify(state, null, 2)}\n`);
}

function removeServerStateFile(stateFilePath: string) {
  try {
    fs.rmSync(stateFilePath, { force: true });
  } catch {}
}

async function getStatusPayload(
  port: number,
  deps: CliDependencies,
): Promise<StatusPayload | null> {
  for (const host of [ROUGHDRAFT_BIND_HOST, ...ROUGHDRAFT_LOOPBACK_HOSTS]) {
    try {
      const response = await deps.fetchImpl(
        buildLoopbackUrl(host, port, STATUS_PATH),
        {
          signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
        },
      );

      if (!response.ok) {
        continue;
      }

      const payload = (await response.json()) as StatusPayload;
      if (payload.backend === "local-files") {
        return payload;
      }
    } catch {}
  }

  return null;
}

async function waitForServer(port: number, deps: CliDependencies) {
  for (let attempt = 0; attempt < SERVER_WAIT_ATTEMPTS; attempt += 1) {
    const payload = await getStatusPayload(port, deps);
    if (payload) {
      return payload;
    }
    await deps.sleepImpl(SERVER_WAIT_DELAY_MS);
  }

  throw new Error("Timed out waiting for Roughdraft to start.");
}

async function waitForServerToStop(
  port: number,
  deps: CliDependencies,
): Promise<boolean> {
  for (let attempt = 0; attempt < PROCESS_WAIT_ATTEMPTS; attempt += 1) {
    const payload = await getStatusPayload(port, deps);
    if (!payload) {
      return true;
    }

    await deps.sleepImpl(PROCESS_WAIT_DELAY_MS);
  }

  return false;
}

async function resolveLiveDevFrontendBaseUrl(
  deps: CliDependencies,
): Promise<LiveDevFrontend | null> {
  const state = readDevFrontendStateFromDisk(
    getDevFrontendStateFilePath(deps.env),
  );
  if (!state) {
    return null;
  }

  if (path.resolve(state.repoRoot) !== currentServerRoot) {
    return null;
  }

  try {
    const frontendUrl = new URL(state.url);
    const mode =
      state.mode ?? (state.apiPort === null ? "preview-web" : "full-dev");

    if (mode === "preview-web") {
      const response = await deps.fetchImpl(frontendUrl, {
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      });

      if (!response.ok) {
        return null;
      }
    } else {
      const statusUrl = new URL("/api/status", frontendUrl);
      const response = await deps.fetchImpl(statusUrl, {
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      });

      if (!response.ok) {
        return null;
      }

      const payload = (await response.json()) as StatusPayload;
      if (payload.backend !== "local-files") {
        return null;
      }

      if (
        !payload.serverRoot ||
        path.resolve(payload.serverRoot) !== currentServerRoot
      ) {
        return null;
      }

      if (
        typeof payload.port === "number" &&
        state.apiPort !== null &&
        payload.port !== state.apiPort
      ) {
        return null;
      }
    }

    frontendUrl.pathname = "/";
    frontendUrl.search = "";
    frontendUrl.hash = "";
    return {
      frontendUrl: frontendUrl.toString(),
      apiUrl:
        mode === "full-dev" && state.apiPort !== null
          ? buildPublicBaseUrl(state.apiPort)
          : null,
    };
  } catch {
    return null;
  }
}

async function normalizeTrackedState(
  persistedState: RoughdraftServerState,
  stateFilePath: string,
): Promise<RoughdraftServerState> {
  const normalizedState = {
    ...persistedState,
    url: buildPublicBaseUrl(persistedState.port),
  };

  if (normalizedState.url !== persistedState.url) {
    writeServerStateToDisk(stateFilePath, normalizedState);
  }

  return normalizedState;
}

async function findReusableServer(
  deps: CliDependencies,
  options: { serverRoot?: string } = {},
): Promise<ReusableServer | null> {
  const stateFilePath = getServerStateFilePath(deps.env);
  const persistedState = readServerStateFromDisk(stateFilePath);
  const preferredPort = getPreferredPort(deps.env);
  const expectedServerRoot = path.resolve(
    options.serverRoot ?? currentServerRoot,
  );

  const matchesServerRoot = (payload: StatusPayload | null) =>
    payload?.serverRoot
      ? path.resolve(payload.serverRoot) === expectedServerRoot
      : false;

  if (persistedState) {
    const pidRunning = deps.isProcessRunning(persistedState.pid);
    const statusPayload = await getStatusPayload(persistedState.port, deps);

    if (
      pidRunning &&
      statusPayload?.pid === persistedState.pid &&
      matchesServerRoot(statusPayload)
    ) {
      const normalizedState = await normalizeTrackedState(
        persistedState,
        stateFilePath,
      );
      return {
        port: normalizedState.port,
        url: normalizedState.url,
        tracked: true,
        pid: normalizedState.pid,
        startedAt: normalizedState.startedAt,
      };
    }

    removeServerStateFile(stateFilePath);

    if (statusPayload && matchesServerRoot(statusPayload)) {
      return {
        port: persistedState.port,
        url: buildPublicBaseUrl(persistedState.port),
        tracked: false,
        pid: null,
        startedAt: null,
      };
    }
  }

  const preferredStatus = await getStatusPayload(preferredPort, deps);
  if (!preferredStatus || !matchesServerRoot(preferredStatus)) {
    return null;
  }

  return {
    port: preferredPort,
    url: buildPublicBaseUrl(preferredPort),
    tracked: false,
    pid: null,
    startedAt: null,
  };
}

export async function readRunningServerState(
  deps: CliDependencies,
): Promise<RoughdraftServerState | null> {
  const reusableServer = await findReusableServer(deps, {
    serverRoot: currentServerRoot,
  });
  if (
    !reusableServer?.tracked ||
    reusableServer.pid === null ||
    reusableServer.startedAt === null
  ) {
    return null;
  }

  return {
    port: reusableServer.port,
    pid: reusableServer.pid,
    startedAt: reusableServer.startedAt,
    url: reusableServer.url,
  };
}

export async function ensureServerRunning(
  deps: CliDependencies,
  options: { projectDir?: string } = {},
): Promise<EnsureRunningResult> {
  const reusableServer = await findReusableServer(deps, {
    serverRoot: currentServerRoot,
  });
  if (reusableServer) {
    return { server: reusableServer, reused: true, portChanged: false };
  }

  const preferredPort = getPreferredPort(deps.env);
  const port = await deps.findAvailablePortImpl(preferredPort);
  const projectDir = path.resolve(options.projectDir ?? deps.cwd);
  const spawned = await deps.spawnServerProcess({
    port,
    projectDir,
  });

  try {
    await waitForServer(port, deps);
  } catch (error) {
    await deps.stopProcess(spawned.pid);
    throw error;
  }

  const state: RoughdraftServerState = {
    port,
    pid: spawned.pid,
    startedAt: new Date().toISOString(),
    url: buildPublicBaseUrl(port),
  };
  writeServerStateToDisk(getServerStateFilePath(deps.env), state);

  return {
    server: {
      port: state.port,
      url: state.url,
      tracked: true,
      pid: state.pid,
      startedAt: state.startedAt,
    },
    reused: false,
    portChanged: port !== preferredPort,
  };
}

function buildServerStatusJson(
  server: ReusableServer | null,
  stateFilePath: string,
) {
  if (!server) {
    return {
      running: false,
      stateFile: stateFilePath,
    };
  }

  return {
    running: true,
    url: server.url,
    port: server.port,
    pid: server.pid,
    startedAt: server.startedAt,
    stateFile: stateFilePath,
    managed: server.tracked,
  };
}

async function stopTrackedServer(deps: CliDependencies): Promise<{
  persistedState: RoughdraftServerState | null;
  stopped: boolean;
  portIsQuiet: boolean;
  failedPid: number | null;
}> {
  const stateFilePath = getServerStateFilePath(deps.env);
  const persistedState = readServerStateFromDisk(stateFilePath);

  if (!persistedState) {
    return {
      failedPid: null,
      persistedState: null,
      portIsQuiet: true,
      stopped: false,
    };
  }

  if (deps.isProcessRunning(persistedState.pid)) {
    const status = await getStatusPayload(persistedState.port, deps);
    if (!status) {
      logServerEvent(
        "cli",
        "server-stop.ownership-unavailable",
        {
          pid: persistedState.pid,
        },
        "warn",
      );
      return {
        failedPid: persistedState.pid,
        persistedState,
        portIsQuiet: false,
        stopped: false,
      };
    }
    if (
      status.pid !== persistedState.pid ||
      !status.serverRoot ||
      path.resolve(status.serverRoot) !== currentServerRoot
    ) {
      // A state file outlives a crashed process, and its PID may be reused.
      // A different listener does not establish ownership of this process.
      logServerEvent(
        "cli",
        "server-stop.stale-state",
        { pid: persistedState.pid, listenerPid: status.pid ?? null },
        "warn",
      );
      removeServerStateFile(stateFilePath);
      return {
        failedPid: null,
        persistedState: null,
        portIsQuiet: false,
        stopped: false,
      };
    }
    await deps.stopProcess(persistedState.pid);
  }

  const trackedPidStillRunning = deps.isProcessRunning(persistedState.pid);
  const portIsQuiet = await waitForServerToStop(persistedState.port, deps);

  if (trackedPidStillRunning) {
    writeServerStateToDisk(stateFilePath, {
      ...persistedState,
      url: buildPublicBaseUrl(persistedState.port),
    });
    return {
      failedPid: persistedState.pid,
      persistedState,
      portIsQuiet,
      stopped: false,
    };
  }

  removeServerStateFile(stateFilePath);
  return {
    failedPid: null,
    persistedState,
    portIsQuiet,
    stopped: true,
  };
}

async function runDoctor(
  deps: CliDependencies,
  json: boolean,
): Promise<number> {
  const stateFilePath = getServerStateFilePath(deps.env);
  const persistedState = readServerStateFromDisk(stateFilePath);
  const preferredPort = getPreferredPort(deps.env);
  const preferredStatus = await getStatusPayload(preferredPort, deps);
  const trackedStatus = persistedState
    ? await getStatusPayload(persistedState.port, deps)
    : null;
  const cwdReadable = (() => {
    try {
      fs.accessSync(deps.cwd, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  })();
  const managedPidRunning = persistedState
    ? deps.isProcessRunning(persistedState.pid)
    : false;
  const serverRootMatches =
    trackedStatus?.serverRoot !== undefined
      ? path.resolve(trackedStatus.serverRoot) === currentServerRoot
      : false;
  const commandPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
  const devStateDir = deps.env.ROUGHDRAFT_STATE_DIR?.includes(
    `${path.sep}.roughdraft${path.sep}dev${path.sep}`,
  )
    ? path.resolve(deps.env.ROUGHDRAFT_STATE_DIR)
    : null;
  const devWrapperName = deps.env.ROUGHDRAFT_DEV_WRAPPER_NAME?.trim() || null;
  const devWrapperPath = deps.env.ROUGHDRAFT_DEV_WRAPPER_PATH?.trim()
    ? path.resolve(deps.env.ROUGHDRAFT_DEV_WRAPPER_PATH)
    : null;
  const devWrapperRepoRoot =
    deps.env.ROUGHDRAFT_DEV_WRAPPER_REPO_ROOT?.trim() || null;

  const report = {
    packageVersion: readPackageVersion(),
    nodeVersion: process.version,
    commandPath,
    stateFile: stateFilePath,
    stateFileExists: fs.existsSync(stateFilePath),
    managedPid: persistedState?.pid ?? null,
    managedPidRunning,
    recordedPort: persistedState?.port ?? null,
    recordedPortResponds: Boolean(trackedStatus),
    preferredPort,
    preferredPortResponds: Boolean(preferredStatus),
    serverRoot: trackedStatus?.serverRoot ?? null,
    serverRootMatches,
    browserOpeningDisabled: deps.env.ROUGHDRAFT_NO_OPEN === "1",
    cwd: deps.cwd,
    cwdReadable,
    devWrapper:
      devStateDir || devWrapperName || devWrapperPath || devWrapperRepoRoot
        ? {
            commandName: devWrapperName,
            path: devWrapperPath,
            repoRoot: devWrapperRepoRoot,
            repoRootMatches: devWrapperRepoRoot
              ? path.resolve(devWrapperRepoRoot) === currentServerRoot
              : null,
            stateDir: devStateDir,
          }
        : null,
  };

  if (json) {
    emitJson(deps.log, report);
    return 0;
  }

  deps.log(`Package version: ${report.packageVersion}`);
  deps.log(`Node version: ${report.nodeVersion}`);
  deps.log(`Command path: ${report.commandPath ?? "unknown"}`);
  deps.log(`State file: ${report.stateFile}`);
  deps.log(`State file exists: ${report.stateFileExists ? "yes" : "no"}`);
  deps.log(
    `Managed PID: ${
      report.managedPid === null
        ? "none"
        : `${report.managedPid} (${report.managedPidRunning ? "running" : "not running"})`
    }`,
  );
  deps.log(
    `Recorded port: ${
      report.recordedPort === null
        ? "none"
        : `${report.recordedPort} (${report.recordedPortResponds ? "responding" : "not responding"})`
    }`,
  );
  deps.log(
    `Preferred port: ${report.preferredPort} (${report.preferredPortResponds ? "responding" : "not responding"})`,
  );
  deps.log(
    `Server root matches checkout: ${report.serverRootMatches ? "yes" : "no"}`,
  );
  deps.log(
    `Browser opening disabled: ${report.browserOpeningDisabled ? "yes" : "no"}`,
  );
  deps.log(`Current directory readable: ${report.cwdReadable ? "yes" : "no"}`);
  if (report.devWrapper) {
    deps.log(
      `Dev wrapper command: ${report.devWrapper.commandName ?? "unknown"}`,
    );
    deps.log(`Dev wrapper path: ${report.devWrapper.path ?? "unknown"}`);
    deps.log(
      `Dev wrapper repo root: ${report.devWrapper.repoRoot ?? "unknown"}`,
    );
    deps.log(`Dev state dir: ${report.devWrapper.stateDir ?? "unknown"}`);
  }

  return 0;
}

async function runMarkdownDoctor(
  deps: CliDependencies,
  targetPath: string,
  json: boolean,
): Promise<number> {
  if (!isMarkdownPath(targetPath)) {
    deps.error(`Roughdraft doctor can only validate .md files: ${targetPath}`);
    return USAGE_ERROR;
  }

  const absolutePath = path.resolve(deps.cwd, targetPath);
  let markdown: string;

  try {
    const stat = fs.statSync(absolutePath);
    if (!stat.isFile()) {
      deps.error(`Path is not a file: ${absolutePath}`);
      return USAGE_ERROR;
    }
    markdown = fs.readFileSync(absolutePath, "utf8");
  } catch (error) {
    const code =
      error instanceof Error && "code" in error
        ? String((error as NodeJS.ErrnoException).code)
        : "";
    deps.error(
      code === "ENOENT"
        ? `Path not found: ${absolutePath}`
        : `Could not read path: ${absolutePath}`,
    );
    return USAGE_ERROR;
  }

  const validation = validateRoughdraftMarkdown(markdown);
  const payload = {
    kind: "markdown" as const,
    path: absolutePath,
    format: validation.format,
    version: validation.version,
    ok: validation.ok,
    errors: validation.errors,
    warnings: validation.warnings,
    summary: validation.summary,
  };

  if (json) {
    emitJson(deps.log, payload);
    return validation.ok ? 0 : 1;
  }

  const displayPath = relativeDisplayPath(deps.cwd, absolutePath);
  deps.log(`Roughdraft Markdown doctor: ${displayPath}`);
  deps.log(`Status: ${validation.ok ? "passed" : "failed"}`);

  if (validation.errors.length > 0) {
    deps.log("");
    deps.log("Errors:");
    for (const diagnostic of validation.errors) {
      deps.log(formatMarkdownDiagnostic(diagnostic));
    }
  }

  if (validation.warnings.length > 0) {
    deps.log("");
    deps.log("Warnings:");
    for (const diagnostic of validation.warnings) {
      deps.log(formatMarkdownDiagnostic(diagnostic));
    }
  }

  if (validation.errors.length === 0 && validation.warnings.length === 0) {
    deps.log("");
    deps.log(
      `Found ${validation.summary.comments} comment(s) and ${validation.summary.suggestions} suggestion(s).`,
    );
  }

  return validation.ok ? 0 : 1;
}

function isMarkdownPath(targetPath: string): boolean {
  const extension = path.extname(targetPath).toLowerCase();
  return extension === ".md";
}

function relativeDisplayPath(cwd: string, absolutePath: string): string {
  const relativePath = path.relative(cwd, absolutePath);
  return relativePath && !relativePath.startsWith("..")
    ? relativePath
    : absolutePath;
}

function formatMarkdownDiagnostic(diagnostic: RfmDiagnostic): string {
  return `  ${diagnostic.line}:${diagnostic.column}  ${diagnostic.message}`;
}

function getConfidentStopCandidate(
  payload: StatusPayload | null,
): number | null {
  if (
    typeof payload?.pid !== "number" ||
    !Number.isFinite(payload.pid) ||
    payload.pid <= 0 ||
    !payload.serverRoot ||
    path.resolve(payload.serverRoot) !== currentServerRoot
  ) {
    return null;
  }

  return payload.pid;
}

async function runCliInternal(
  args: string[],
  overrides: Partial<CliDependencies> = {},
): Promise<number> {
  let deps = createCliDependencies(overrides);
  let parsed: ParsedCli;
  let shouldPrintUpdateNotice = false;

  try {
    try {
      parsed = parseGlobalArgs(args);
    } catch (error) {
      deps.error(error instanceof Error ? error.message : "Invalid usage.");
      return USAGE_ERROR;
    }

    if (parsed.global.version) {
      deps.log(readPackageVersion());
      return 0;
    }

    if (!parsed.command) {
      printHelp(deps.log);
      return 0;
    }

    if (parsed.command === "help") {
      const [topic, ...extra] = parsed.rest;
      if (extra.length > 0) {
        deps.error("Usage: roughdraft help [agent|criticmarkup|command]");
        return USAGE_ERROR;
      }

      if (!topic) {
        printHelp(deps.log);
        return 0;
      }

      if (topic === "agent") {
        printAgentHelp(deps.log);
        return 0;
      }

      if (topic === "criticmarkup") {
        printCriticMarkupHelp(deps.log);
        return 0;
      }

      if (isKnownCommand(topic)) {
        printCommandHelp(topic, deps.log);
        return 0;
      }

      deps.error(`Unknown help topic: ${topic}`);
      return USAGE_ERROR;
    }

    let command = parsed.command;
    let rest = parsed.rest;

    if (!isKnownCommand(command)) {
      if (isPathLikeInput(command)) {
        rest = [command, ...rest];
        command = "edit";
      } else {
        const suggestion = suggestCommand(command);
        deps.error(
          `Unknown command: ${command}.${suggestion ? ` Did you mean ${suggestion}?` : ""}`,
        );
        return USAGE_ERROR;
      }
    }

    if (command === "open" || command === "watch") {
      deps.error(retiredCommandMessage(command));
      return USAGE_ERROR;
    }
    if (command === "source-service") {
      if (parsed.global.help || rest.includes("--help")) {
        deps.log("roughdraft source-service --config /absolute/config.json");
        return 0;
      }
      const { runSourceFileServiceCli } = await import(
        "./source-file-service-cli.js"
      );
      await runSourceFileServiceCli(rest);
      return 0;
    }

    if (parsed.global.help) {
      printCommandHelp(command as KnownCommand, deps.log);
      return 0;
    }

    if (isComparisonCommand(command)) {
      return runComparisonCommand(
        command,
        rest,
        deps,
        parsed.global.json,
        async (effectiveDeps) => {
          const frontend = await resolveLiveDevFrontendBaseUrl(effectiveDeps);
          if (frontend?.apiUrl) {
            return {
              apiUrl: frontend.apiUrl,
              frontendUrl: frontend.frontendUrl,
            };
          }
          const result = await ensureServerRunning(effectiveDeps);
          const preferredPort = getPreferredPort(effectiveDeps.env);
          const portChanged = result.server.port !== preferredPort;
          if (portChanged)
            effectiveDeps.error(
              `Preferred port ${preferredPort} is busy or unavailable for this checkout, using ${result.server.port}. Use --server URL to require an exact existing server.`,
            );
          return {
            apiUrl: result.server.url,
            frontendUrl: frontend?.frontendUrl ?? result.server.url,
            preferredPort,
            portChanged,
          };
        },
      );
    }

    if (command === "criticmarkup") {
      shouldPrintUpdateNotice = true;
      printCriticMarkupHelp(deps.log);
      return 0;
    }

    if (command === "agent-setup") {
      shouldPrintUpdateNotice = true;
      printAgentHelp(deps.log);
      return 0;
    }

    if (command === "start") {
      let options: ParsedCommandOptions;
      try {
        options = parseCommandOptions(rest, { allowPort: true });
      } catch (error) {
        deps.error(error instanceof Error ? error.message : "Invalid usage.");
        return USAGE_ERROR;
      }

      if (options.help) {
        printCommandHelp("start", deps.log);
        return 0;
      }

      if (options.positionals.length > 0) {
        deps.error("Usage: roughdraft start [--port <port>] [--json]");
        return USAGE_ERROR;
      }

      deps = applyCliEnvOverrides(deps, options);
      const json = parsed.global.json || options.json;
      shouldPrintUpdateNotice = !json;
      const result = await ensureServerRunning(deps);
      if (json) {
        emitJson(deps.log, {
          ...buildServerStatusJson(
            result.server,
            getServerStateFilePath(deps.env),
          ),
          reused: result.reused,
          portChanged: result.portChanged,
        });
        return 0;
      }

      if (result.reused) {
        if (result.server.tracked) {
          deps.log(`Roughdraft is already running at ${result.server.url}`);
        } else {
          deps.log(
            `Roughdraft is already running at ${result.server.url}, but it is not managed by ${getServerStateFilePath(deps.env)}.`,
          );
        }
        return 0;
      }

      if (result.portChanged) {
        deps.log(
          `Preferred port ${getPreferredPort(deps.env)} is busy, using ${result.server.port}.`,
        );
      }

      deps.log(`Roughdraft running at ${result.server.url}`);
      return 0;
    }

    if (command === "status") {
      let options: ParsedCommandOptions;
      try {
        options = parseCommandOptions(rest, {});
      } catch (error) {
        deps.error(error instanceof Error ? error.message : "Invalid usage.");
        return USAGE_ERROR;
      }

      if (options.help) {
        printCommandHelp("status", deps.log);
        return 0;
      }

      if (options.positionals.length > 0) {
        deps.error("Usage: roughdraft status [--json]");
        return USAGE_ERROR;
      }

      deps = applyCliEnvOverrides(deps, options);
      const json = parsed.global.json || options.json;
      shouldPrintUpdateNotice = !json;
      const server = await findReusableServer(deps);
      if (!server) {
        if (json) {
          emitJson(
            deps.log,
            buildServerStatusJson(null, getServerStateFilePath(deps.env)),
          );
          return 0;
        }

        deps.log(
          "Roughdraft is not running. Start it with `roughdraft start`.",
        );
        return 1;
      }

      if (json) {
        emitJson(
          deps.log,
          buildServerStatusJson(server, getServerStateFilePath(deps.env)),
        );
        return 0;
      }

      deps.log(`Roughdraft is running at ${server.url}`);
      if (server.tracked && server.pid !== null && server.startedAt !== null) {
        deps.log(`PID: ${server.pid}`);
        deps.log(`Started: ${server.startedAt}`);
        deps.log(`State file: ${getServerStateFilePath(deps.env)}`);
      } else {
        deps.log(
          `This server is not managed by ${getServerStateFilePath(deps.env)}.`,
        );
      }
      return 0;
    }

    if (command === "stop") {
      let options: ParsedCommandOptions;
      try {
        options = parseCommandOptions(rest, { allowAll: true });
      } catch (error) {
        deps.error(error instanceof Error ? error.message : "Invalid usage.");
        return USAGE_ERROR;
      }

      if (options.help) {
        printCommandHelp("stop", deps.log);
        return 0;
      }

      if (options.positionals.length > 0) {
        deps.error("Usage: roughdraft stop [--all]");
        return USAGE_ERROR;
      }

      deps = applyCliEnvOverrides(deps, options);
      const json = parsed.global.json || options.json;
      shouldPrintUpdateNotice = !json;
      const stateFilePath = getServerStateFilePath(deps.env);
      const stopResult = await stopTrackedServer(deps);

      if (!stopResult.persistedState) {
        const preferredPort = getPreferredPort(deps.env);
        const unmanagedServer = await getStatusPayload(preferredPort, deps);
        if (unmanagedServer) {
          const candidatePid = options.all
            ? getConfidentStopCandidate(unmanagedServer)
            : null;
          if (candidatePid !== null) {
            await deps.stopProcess(candidatePid);
            const stopped = await waitForServerToStop(preferredPort, deps);
            if (stopped) {
              if (json) {
                emitJson(deps.log, {
                  stopped: true,
                  managed: false,
                  pid: candidatePid,
                  url: buildPublicBaseUrl(preferredPort),
                  stateFile: stateFilePath,
                });
                return 0;
              }

              deps.log(
                `Stopped unmanaged Roughdraft at ${buildPublicBaseUrl(preferredPort)}.`,
              );
              return 0;
            }
          }

          if (json) {
            emitJson(deps.log, {
              stopped: false,
              managed: false,
              url: buildPublicBaseUrl(preferredPort),
              ...(options.all
                ? { reason: "No confident unmanaged process candidate." }
                : {}),
              stateFile: stateFilePath,
            });
            return 1;
          }

          deps.error(
            options.all
              ? `Roughdraft is still running at ${buildPublicBaseUrl(preferredPort)}, but it could not be matched to a safe process candidate. Stop it manually.`
              : `Roughdraft is still running at ${buildPublicBaseUrl(preferredPort)}, but it is not managed by ${stateFilePath}. Stop it manually.`,
          );
          return 1;
        }

        if (json) {
          emitJson(deps.log, {
            stopped: false,
            running: false,
            stateFile: stateFilePath,
          });
          return 0;
        }

        deps.log("Roughdraft is not running.");
        return 0;
      }

      if (stopResult.failedPid !== null) {
        if (json) {
          emitJson(deps.log, {
            stopped: false,
            pid: stopResult.failedPid,
            stateFile: stateFilePath,
          });
          return 1;
        }

        deps.error(
          `Failed to stop Roughdraft process ${stopResult.failedPid}.`,
        );
        return 1;
      }

      if (!stopResult.portIsQuiet) {
        if (options.all) {
          const unmanagedServer = await getStatusPayload(
            stopResult.persistedState.port,
            deps,
          );
          const candidatePid = getConfidentStopCandidate(unmanagedServer);
          if (candidatePid !== null) {
            await deps.stopProcess(candidatePid);
            const stopped = await waitForServerToStop(
              stopResult.persistedState.port,
              deps,
            );
            if (stopped) {
              if (json) {
                emitJson(deps.log, {
                  stopped: true,
                  pid: stopResult.persistedState.pid,
                  unmanagedPid: candidatePid,
                  url: buildPublicBaseUrl(stopResult.persistedState.port),
                  stateFile: stateFilePath,
                });
                return 0;
              }

              deps.log(
                `Stopped Roughdraft at ${buildPublicBaseUrl(stopResult.persistedState.port)}.`,
              );
              deps.log(`Stopped unmanaged Roughdraft process ${candidatePid}.`);
              return 0;
            }
          }
        }

        if (json) {
          emitJson(deps.log, {
            stopped: true,
            pid: stopResult.persistedState.pid,
            url: buildPublicBaseUrl(stopResult.persistedState.port),
            anotherInstanceRunning: true,
            ...(options.all
              ? { reason: "No confident unmanaged process candidate." }
              : {}),
            stateFile: stateFilePath,
          });
          return 1;
        }

        deps.error(
          `Stopped tracked Roughdraft process ${stopResult.persistedState.pid}, but another Roughdraft instance is still running at ${buildPublicBaseUrl(stopResult.persistedState.port)}.`,
        );
        return 1;
      }

      if (json) {
        emitJson(deps.log, {
          stopped: true,
          pid: stopResult.persistedState.pid,
          url: buildPublicBaseUrl(stopResult.persistedState.port),
          stateFile: stateFilePath,
        });
        return 0;
      }

      deps.log(
        `Stopped Roughdraft at ${buildPublicBaseUrl(stopResult.persistedState.port)}.`,
      );
      return 0;
    }

    if (command === "mcp") {
      let options: ParsedCommandOptions;
      try {
        options = parseCommandOptions(rest, {});
      } catch (error) {
        deps.error(error instanceof Error ? error.message : "Invalid usage.");
        return USAGE_ERROR;
      }
      if (options.help) {
        printCommandHelp("mcp", deps.log);
        return 0;
      }
      if (options.positionals.length > 0) {
        deps.error("Usage: roughdraft mcp");
        return USAGE_ERROR;
      }

      const { startMcpServer } = await import("./mcp.js");
      startMcpServer();
      return new Promise<number>(() => {});
    }

    if (command === "doctor") {
      let options: ParsedCommandOptions;
      try {
        options = parseCommandOptions(rest, {});
      } catch (error) {
        deps.error(error instanceof Error ? error.message : "Invalid usage.");
        return USAGE_ERROR;
      }

      if (options.help) {
        printCommandHelp("doctor", deps.log);
        return 0;
      }

      if (options.positionals.length > 1) {
        deps.error("Usage: roughdraft doctor [path] [--json]");
        return USAGE_ERROR;
      }

      deps = applyCliEnvOverrides(deps, options);
      const json = parsed.global.json || options.json;
      if (options.positionals.length === 1) {
        return runMarkdownDoctor(deps, options.positionals[0] ?? "", json);
      }

      shouldPrintUpdateNotice = !json;
      return runDoctor(deps, json);
    }

    return USAGE_ERROR;
  } finally {
    if (shouldPrintUpdateNotice) {
      await printUpdateNoticeIfAvailable(deps);
    }
  }
}

/** Finish queued pipe writes before the executable calls process.exit(). */
export async function runCli(
  args: string[],
  overrides: Partial<CliDependencies> = {},
): Promise<number> {
  try {
    return await runCliInternal(args, overrides);
  } finally {
    const output: Promise<void>[] = [];
    if (!overrides.log) {
      output.push(
        new Promise<void>((resolve) =>
          process.stdout.write("", () => resolve()),
        ),
      );
    }
    if (!overrides.error) {
      output.push(
        new Promise<void>((resolve) =>
          process.stderr.write("", () => resolve()),
        ),
      );
    }
    await Promise.all(output);
  }
}
