// Reads 1Password vaults through 1Password's own `op` CLI (opt-in, read-only).
//
// The service-account token reaches the child process through its environment only: never argv,
// never process.env, never a returned message or a log line. Every call is bounded (timeout and
// maxBuffer) and started with an argument array, never a shell.
import { execFile, type ExecFileException } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/** Where to get the CLI when `op` isn't installed. */
export const ONEPASSWORD_CLI_URL = "https://developer.1password.com/docs/cli/get-started/";

const OP_TIMEOUT_MS = 20_000;
const OP_MAX_BUFFER = 16 << 20;
/** A pull reads one item at a time, so a vault this big would spend the service account's read limit. */
const MAX_PULL_ITEMS = 500;
/** The categories a pull maps into Vault logins; anything else is counted and skipped. */
const IMPORTED_CATEGORIES = new Set(["LOGIN", "PASSWORD", "API_CREDENTIAL"]);

export interface OnePasswordVault { id: string; name: string }
export interface PulledLogin { type: "login"; title: string; websites: string[]; username: string; password: string; hints: string; botCanRead: false }
/** What a pull read: the logins to import, and how many items it left alone. */
export interface PullResult { items: PulledLogin[]; ignored: number }

export interface OpOptions {
  token: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
}

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key ? env[key] : undefined;
}

/** The `op` binary: `op.exe` or a package shim on Windows, `op` everywhere else. */
export function findOp(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const names = platform === "win32" ? ["op.exe", "op.cmd", "op.bat", "op"] : ["op"];
  for (const dir of (envValue(env, "PATH") ?? "").split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const file = path.join(dir.replace(/^"|"$/g, ""), name);
      try {
        if (existsSync(file)) return file;
      } catch {
        // A folder this process can't read is the same as a missing one.
      }
    }
  }
  return null;
}

/** Windows starts .cmd/.bat shims only through cmd.exe; the arguments stay a quoted array, never a shell string. */
export function opCommand(bin: string, args: string[], platform: NodeJS.Platform = process.platform): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(bin)) {
    const quote = (value: string) => `"${value.replace(/"/g, '""')}"`;
    // cmd.exe strips the outer pair it sees when the line starts with a quote, so the line carries one.
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${[bin, ...args].map(quote).join(" ")}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: bin, args };
}

/** Keeps a secret out of anything a person, a log or an app might read. */
function redact(text: unknown, secrets: string[]): string {
  let out = typeof text === "string" ? text : "";
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("•••");
  }
  return out.replace(/\s+/g, " ").trim().slice(0, 400);
}

function notInstalled(): Error {
  return httpError(503, `1Password CLI (op) isn't installed on this machine, or isn't on PATH. Install it from ${ONEPASSWORD_CLI_URL}, then try again.`);
}

/** Our own message for a failed call: never the child's stdout, and its stderr only after redaction. */
function opFailure(error: ExecFileException, stderr: string, secrets: string[]): Error {
  const code = (error as NodeJS.ErrnoException).code as string | number | undefined;
  if (code === "ENOENT") return notInstalled();
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return httpError(502, "That vault returned more data than one pull reads. Try pulling a smaller vault.");
  }
  if (error.killed || error.signal) {
    return httpError(504, "1Password CLI didn't answer in time. Try again, or pull a smaller vault.");
  }
  const detail = redact(stderr || error.stderr || error.message, secrets);
  if (/\b401\b|unauthori[sz]ed|invalid (?:service )?(?:account )?token|token (?:is )?(?:invalid|expired|revoked)/i.test(detail)) {
    return httpError(400, "1Password rejected this service-account token. Check it in 1Password (it may have expired or been revoked), then paste a current one.");
  }
  if (/\b429\b|rate.?limit|too many requests|read limit/i.test(detail)) {
    return httpError(429, "1Password's read limit for this service account was reached. Wait for it to reset, then pull again.");
  }
  if (/no (?:item|vault)s? (?:found|match)|not found/i.test(detail)) {
    return httpError(404, "1Password couldn't find that vault. List vaults again and pick one this token can read.");
  }
  // The CLI's own line, with the token taken out: it names the problem ("vault not found", "not signed in").
  const reason = detail ? `: ${detail}` : "";
  return httpError(502, `1Password CLI failed${typeof code === "number" ? ` (exit ${code})` : ""}${reason}. Check that the token can read this vault, then try again.`);
}

async function runOp(args: string[], { token, env = process.env, platform = process.platform, timeoutMs = OP_TIMEOUT_MS }: OpOptions): Promise<string> {
  const bin = findOp(env, platform);
  if (!bin) throw notInstalled();
  const child = opCommand(bin, args, platform);
  return await new Promise<string>((resolve, reject) => {
    execFile(
      child.command,
      child.args,
      {
        // The token is a child environment variable: not an argument, and never set on this process.
        env: { ...env, OP_SERVICE_ACCOUNT_TOKEN: token },
        timeout: timeoutMs,
        maxBuffer: OP_MAX_BUFFER,
        windowsHide: true,
        encoding: "utf8",
        ...(child.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      },
      (error, stdout, stderr) => {
        if (error) reject(opFailure(error, String(stderr ?? ""), [token]));
        else resolve(String(stdout ?? ""));
      },
    );
  });
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw httpError(502, `1Password CLI returned something Threebot couldn't read as ${what}. Check that "op" is up to date.`);
  }
}

/**
 * The vaults a token can read. `op vault list --format=json` gives ids and names only, so nothing
 * secret is ever fetched to fill the picker.
 */
export async function listVaults(options: OpOptions): Promise<OnePasswordVault[]> {
  const output = await runOp(["vault", "list", "--format=json"], options);
  const rows = parseJson(output, "a vault list");
  if (!Array.isArray(rows)) throw httpError(502, "1Password CLI returned an unexpected vault list.");
  return rows
    .filter((row): row is { id: string; name?: unknown } => Boolean(row) && typeof row === "object" && typeof (row as { id?: unknown }).id === "string")
    .map((row) => ({ id: row.id, name: typeof row.name === "string" && row.name ? row.name : row.id }));
}

type OpField = { id?: unknown; label?: unknown; purpose?: unknown; value?: unknown; type?: unknown };
type OpItem = {
  id?: unknown; title?: unknown; category?: unknown;
  urls?: Array<{ href?: unknown; primary?: unknown }>;
  fields?: OpField[];
};

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function fieldValue(fields: OpField[], purpose: string, labels: string[]): string {
  const byPurpose = fields.find((field) => text(field.purpose).toUpperCase() === purpose);
  if (byPurpose) return text(byPurpose.value);
  const lower = labels.map((label) => label.toLowerCase());
  const byLabel = fields.find((field) => lower.includes(text(field.label).toLowerCase()));
  return byLabel ? text(byLabel.value) : "";
}

/** A URL field an API credential keeps its host in, when the item carries no urls[] of its own. */
function fieldUrls(fields: OpField[]): string[] {
  return fields
    .filter((field) => /^(?:hostname|url|website|server)$/i.test(text(field.label)) && /^https?:\/\//i.test(text(field.value)))
    .map((field) => text(field.value));
}

/** The item's URLs, primary first, without duplicates. */
function websitesOf(item: OpItem, fields: OpField[]): string[] {
  const urls = Array.isArray(item.urls) ? item.urls : [];
  const ordered = [...urls.filter((url) => url?.primary === true), ...urls.filter((url) => url?.primary !== true)];
  const values = [...ordered.map((url) => text(url?.href)), ...fieldUrls(fields)];
  return [...new Set(values.filter(Boolean))];
}

/**
 * One 1Password item as a Vault login. An empty password is kept as empty: a password cleared in
 * 1Password must clear here too. `botCanRead` stays false — a pulled website password is never
 * something a Bot may read.
 */
export function mapItem(item: OpItem): PulledLogin | null {
  const fields = Array.isArray(item.fields) ? item.fields : [];
  const websites = websitesOf(item, fields);
  const title = text(item.title);
  if (!websites.length && !title) return null;
  return {
    type: "login",
    title,
    websites,
    username: fieldValue(fields, "USERNAME", ["username", "user name"]),
    password: fieldValue(fields, "PASSWORD", ["password"]),
    hints: fieldValue(fields, "NOTES", ["notesPlain", "notes"]),
    botCanRead: false,
  };
}

/** Reads one vault: every item it lists, one `op item get` each, mapped to Vault logins. */
export async function pullVault({ vaultId, ...options }: OpOptions & { vaultId: string }): Promise<PullResult> {
  if (!vaultId || vaultId.startsWith("-") || !/^[\w-]+$/.test(vaultId)) throw httpError(400, "That isn't a 1Password vault id.");
  const listed = parseJson(await runOp(["item", "list", "--vault", vaultId, "--format=json"], options), "an item list");
  if (!Array.isArray(listed)) throw httpError(502, "1Password CLI returned an unexpected item list.");
  const candidates = listed.filter((row): row is OpItem & { id: string; category?: unknown } => Boolean(row) && typeof row === "object" && typeof (row as { id?: unknown }).id === "string");
  const wanted = candidates.filter((row) => IMPORTED_CATEGORIES.has(text(row.category).toUpperCase()));
  if (wanted.length > MAX_PULL_ITEMS) {
    throw httpError(400, `That vault holds ${wanted.length} logins, more than one pull reads (${MAX_PULL_ITEMS}). Pick a smaller vault.`);
  }
  const items: PulledLogin[] = [];
  let ignored = candidates.length - wanted.length;
  for (const row of wanted) {
    const id = String(row.id);
    if (id.startsWith("-")) {
      ignored++;
      continue;
    }
    const item = parseJson(await runOp(["item", "get", id, "--format=json"], options), "an item");
    const login = item && typeof item === "object" ? mapItem(item as OpItem) : null;
    if (login) items.push(login);
    else ignored++;
  }
  return { items, ignored };
}
