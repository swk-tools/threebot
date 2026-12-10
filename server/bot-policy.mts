// Gateway-owned per-bot security policy store with HMAC-SHA256 integrity.
// Stores security-sensitive fields (`executorApproval`, `accessLevel`, `trustedModel`,
// `alwaysRules`, `neverRules`) outside bots' writable workspaces (e.g. ~/.threebot/bot-policies.json),
// with one-time fallback migration from `.bot/bot.json`, so a bot editing its own `.bot/bot.json`
// can never escalate permissions or strip guardrails (Kinbot #197).
import { createHmac, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { withFileLock } from "./file-lock.mts";
import { isPathInside, writeInside } from "./fs-safe.mts";
import { safeEqual } from "./safe-equal.mts";

export const BOT_POLICY_FIELDS = [
  "executorApproval",
  "accessLevel",
  "trustedModel",
  "alwaysRules",
  "neverRules",
] as const;

export type BotPolicyField = (typeof BOT_POLICY_FIELDS)[number];

export const BOT_ACCESS_LEVELS = ["restricted", "standard", "elevated", "full"] as const;
export type BotAccessLevel = (typeof BOT_ACCESS_LEVELS)[number];

export type ExecutorApproval = "ask" | "automatic";

export interface TrustedModelSelection {
  instanceId?: string;
  model: string;
  options?: Array<{ id: string; value: unknown }>;
}

export type TrustedModel = string | TrustedModelSelection;

export interface BotPolicy {
  executorApproval?: ExecutorApproval;
  accessLevel?: BotAccessLevel;
  trustedModel?: TrustedModel;
  alwaysRules?: string[];
  neverRules?: string[];
  updatedAt?: string;
}

export interface BotPolicyPatch {
  executorApproval?: ExecutorApproval | null;
  accessLevel?: BotAccessLevel | null;
  trustedModel?: TrustedModel | null;
  alwaysRules?: string[] | null;
  neverRules?: string[] | null;
}

interface StoredPolicyEnvelope {
  version: 1;
  policies: Record<string, BotPolicy>;
  updatedAt: string;
  mac: string;
}

export class BotPolicyIntegrityError extends Error {
  readonly code = "POLICY_INTEGRITY_ERROR";
  readonly status = 500;

  constructor(message: string) {
    super(message);
    this.name = "BotPolicyIntegrityError";
  }
}

export class BotPolicyValidationError extends Error {
  readonly code = "POLICY_VALIDATION_ERROR";
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = "BotPolicyValidationError";
  }
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const POLICY_FIELD_SET = new Set<string>(BOT_POLICY_FIELDS);
const MAX_RULES = 200;
const MAX_RULE_LENGTH = 1_000;
const HMAC_DOMAIN = "threebot-bot-policy:v1\n";

function assertSlug(slug: unknown): string {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
    throw new BotPolicyValidationError("Invalid bot slug.");
  }
  return slug;
}

/** Deterministic JSON serialization (recursively sorted keys) for stable HMAC signing. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function deriveSigningKey(rawKey: string | Buffer): Buffer {
  return createHmac("sha256", rawKey).update("threebot:bot-policy-mac").digest();
}

function computeMac(signingKey: Buffer, payload: Omit<StoredPolicyEnvelope, "mac">): string {
  return createHmac("sha256", signingKey)
    .update(HMAC_DOMAIN)
    .update(canonicalJson(payload))
    .digest("hex");
}

function normalizeRules(value: unknown, fieldName: string, strict: boolean): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    if (strict) throw new BotPolicyValidationError(`${fieldName} must be an array of strings.`);
    return undefined;
  }
  if (strict && value.length > MAX_RULES) {
    throw new BotPolicyValidationError(`${fieldName} may contain at most ${MAX_RULES} rules.`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, MAX_RULES)) {
    if (typeof item !== "string") {
      if (strict) throw new BotPolicyValidationError(`${fieldName} entries must be strings.`);
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_RULE_LENGTH) {
      if (strict) throw new BotPolicyValidationError(`${fieldName} entry exceeds ${MAX_RULE_LENGTH} characters.`);
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function normalizeTrustedModel(value: unknown, strict: boolean): TrustedModel | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 256 || /[\u0000-\u001f]/.test(trimmed)) {
      if (strict) throw new BotPolicyValidationError("trustedModel must be a non-empty string without control characters.");
      return undefined;
    }
    return trimmed;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.model !== "string" || !obj.model.trim() || obj.model.length > 256) {
      if (strict) throw new BotPolicyValidationError("trustedModel.model must be a non-empty string.");
      return undefined;
    }
    const normalized: TrustedModelSelection = { model: obj.model.trim() };
    if (obj.instanceId !== undefined) {
      if (typeof obj.instanceId !== "string" || !obj.instanceId.trim() || obj.instanceId.length > 128) {
        if (strict) throw new BotPolicyValidationError("trustedModel.instanceId must be a non-empty string.");
        return undefined;
      }
      normalized.instanceId = obj.instanceId.trim();
    }
    if (obj.options !== undefined) {
      if (!Array.isArray(obj.options) || obj.options.length > 32) {
        if (strict) throw new BotPolicyValidationError("trustedModel.options must be an array.");
        return undefined;
      }
      const opts: Array<{ id: string; value: unknown }> = [];
      for (const opt of obj.options) {
        if (!opt || typeof opt !== "object" || Array.isArray(opt)) {
          if (strict) throw new BotPolicyValidationError("trustedModel.options entries must be objects.");
          continue;
        }
        const entry = opt as Record<string, unknown>;
        if (typeof entry.id !== "string" || !entry.id.trim()) {
          if (strict) throw new BotPolicyValidationError("trustedModel.options[].id must be a string.");
          continue;
        }
        opts.push({ id: entry.id.trim(), value: entry.value });
      }
      normalized.options = opts;
    }
    return normalized;
  }
  if (strict) throw new BotPolicyValidationError("trustedModel must be a model string or selection object.");
  return undefined;
}

function normalizePolicyInput(
  input: Record<string, unknown> | null | undefined,
  options: { strict: boolean; existing?: BotPolicy | null },
): BotPolicy {
  const strict = options.strict;
  const next: BotPolicy = options.existing ? structuredClone(options.existing) : {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return next;

  if ("executorApproval" in input) {
    const val = input.executorApproval;
    if (val === null || val === undefined) {
      delete next.executorApproval;
    } else if (val === "ask" || val === "automatic") {
      next.executorApproval = val;
    } else if (strict) {
      throw new BotPolicyValidationError('executorApproval must be "ask" or "automatic".');
    }
  }

  if ("accessLevel" in input) {
    const val = input.accessLevel;
    if (val === null || val === undefined) {
      delete next.accessLevel;
    } else if (typeof val === "string" && (BOT_ACCESS_LEVELS as readonly string[]).includes(val)) {
      next.accessLevel = val as BotAccessLevel;
    } else if (strict) {
      throw new BotPolicyValidationError(`accessLevel must be one of: ${BOT_ACCESS_LEVELS.join(", ")}.`);
    }
  }

  if ("trustedModel" in input) {
    const val = input.trustedModel;
    if (val === null || val === undefined) {
      delete next.trustedModel;
    } else {
      const parsed = normalizeTrustedModel(val, strict);
      if (parsed !== undefined) next.trustedModel = parsed;
    }
  }

  if ("alwaysRules" in input) {
    const val = input.alwaysRules;
    if (val === null || val === undefined) {
      delete next.alwaysRules;
    } else {
      const parsed = normalizeRules(val, "alwaysRules", strict);
      if (parsed !== undefined) next.alwaysRules = parsed;
    }
  }

  if ("neverRules" in input) {
    const val = input.neverRules;
    if (val === null || val === undefined) {
      delete next.neverRules;
    } else {
      const parsed = normalizeRules(val, "neverRules", strict);
      if (parsed !== undefined) next.neverRules = parsed;
    }
  }

  return next;
}

async function loadOrCreatePolicyKey(keyFile: string, options: { create: boolean }): Promise<Buffer> {
  try {
    const bytes = await fs.readFile(keyFile);
    if (bytes.length < 16) {
      throw new BotPolicyIntegrityError("Bot policy key file is too short or damaged.");
    }
    return deriveSigningKey(bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!options.create) {
    throw new BotPolicyIntegrityError("Bot policy key file is missing while bot-policies.json exists.");
  }
  await fs.mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  const raw = randomBytes(32);
  try {
    await fs.writeFile(keyFile, raw, { mode: 0o600, flag: "wx" });
    return deriveSigningKey(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return loadOrCreatePolicyKey(keyFile, { create: false });
    }
    throw error;
  }
}

/** Return the list of protected fields in `.bot/bot.json` that diverge from the gateway-owned policy. */
export function detectBotJsonTampering(
  gatewayPolicy: BotPolicy,
  botJsonMeta: Record<string, unknown> | null | undefined,
): BotPolicyField[] {
  if (!botJsonMeta || typeof botJsonMeta !== "object" || Array.isArray(botJsonMeta)) return [];
  const tampered: BotPolicyField[] = [];
  for (const field of BOT_POLICY_FIELDS) {
    if (!(field in botJsonMeta) || botJsonMeta[field] === undefined) continue;
    const expected = gatewayPolicy[field];
    const actual = botJsonMeta[field];
    if (canonicalJson(actual) !== canonicalJson(expected)) {
      tampered.push(field);
    }
  }
  return tampered;
}

/** Strip all gateway-protected security fields before writing `.bot/bot.json`. */
export function stripBotPolicyFields<T extends Record<string, unknown>>(meta: T): Omit<T, BotPolicyField> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (!POLICY_FIELD_SET.has(key)) out[key] = value;
  }
  return out as Omit<T, BotPolicyField>;
}

/**
 * Overlay authoritative gateway-owned policy onto a Bot object loaded from `.bot/bot.json`.
 * Any bot-edited protected fields in `.bot/bot.json` are stripped before the gateway policy is applied.
 */
export function applyBotPolicy<T extends Record<string, unknown>>(
  bot: T,
  policy: BotPolicy | null | undefined,
): T {
  const clean = stripBotPolicyFields(bot) as Record<string, unknown>;
  if (policy) {
    for (const field of BOT_POLICY_FIELDS) {
      if (policy[field] !== undefined) {
        clean[field] = structuredClone(policy[field]);
      }
    }
  }
  return clean as T;
}

/** Split an owner-authorized bot patch into non-security metadata vs. gateway-owned policy fields. */
export function splitBotPatch(patch: Record<string, unknown>): {
  metadataPatch: Record<string, unknown>;
  policyPatch: BotPolicyPatch;
  hasPolicyChanges: boolean;
} {
  const metadataPatch: Record<string, unknown> = {};
  const policyPatch: Record<string, unknown> = {};
  let hasPolicyChanges = false;
  for (const [key, value] of Object.entries(patch)) {
    if (POLICY_FIELD_SET.has(key)) {
      policyPatch[key] = value;
      hasPolicyChanges = true;
    } else {
      metadataPatch[key] = value;
    }
  }
  return {
    metadataPatch,
    policyPatch: policyPatch as BotPolicyPatch,
    hasPolicyChanges,
  };
}

/** Default path outside any bot workspace (`~/.threebot/bot-policies.json`). */
export function defaultBotPoliciesFile(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const root = env.THREEBOT_HOME?.trim() || path.join(homedir(), ".threebot");
  return path.join(root, "bot-policies.json");
}

export interface BotPolicyStoreOptions {
  /** Path to `bot-policies.json` (must live outside botsRoot). Defaults to `~/.threebot/bot-policies.json`. */
  file?: string;
  /** Optional botsRoot guard: throws if `file` resolves inside `botsRoot`. */
  botsRoot?: string;
  /** Explicit HMAC secret (e.g. gateway session secret). When omitted, uses `keyFile`. */
  hmacKey?: string | Buffer;
  /** Dedicated 32-byte key file used when `hmacKey` is not provided. Defaults to `<dir>/.bot-policy-key`. */
  keyFile?: string;
  /** Clock for deterministic testing. */
  now?: () => Date;
  /** Call fsync on policy writes. Defaults to true (pass false under Node --permission fixtures). */
  fsync?: boolean;
}

export interface ResolveBotPolicyResult {
  policy: BotPolicy;
  migrated: boolean;
  tamperedFields: BotPolicyField[];
}

export type BotPolicyStore = ReturnType<typeof createBotPolicyStore>;

/**
 * Create the gateway-owned per-bot security policy store with HMAC integrity and
 * one-time fallback migration from legacy `.bot/bot.json` files.
 */
export function createBotPolicyStore(options: BotPolicyStoreOptions = {}) {
  const file = path.resolve(options.file ?? defaultBotPoliciesFile());
  if (options.botsRoot && isPathInside(options.botsRoot, file, { allowRoot: true })) {
    throw new BotPolicyValidationError(
      "Bot policy storage file must live outside botsRoot so bots cannot modify it.",
    );
  }
  const keyFile = path.resolve(options.keyFile ?? path.join(path.dirname(file), ".bot-policy-key"));
  const now = options.now ?? (() => new Date());
  const fsync = options.fsync ?? true;

  let signingKey: Buffer | null = options.hmacKey !== undefined ? deriveSigningKey(options.hmacKey) : null;
  let cache: Record<string, BotPolicy> | null = null;

  async function resolveKey(allowCreate: boolean): Promise<Buffer> {
    if (signingKey) return signingKey;
    signingKey = await loadOrCreatePolicyKey(keyFile, { create: allowCreate });
    return signingKey;
  }

  async function loadUnlocked(): Promise<Record<string, BotPolicy>> {
    if (cache) return cache;
    let raw: string | null = null;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const key = await resolveKey(raw === null);
    if (raw === null) {
      cache = Object.create(null) as Record<string, BotPolicy>;
      return cache;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BotPolicyIntegrityError("bot-policies.json is not valid JSON.");
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new BotPolicyIntegrityError("bot-policies.json must be a JSON object.");
    }

    const env = parsed as Partial<StoredPolicyEnvelope>;
    if (env.version !== 1 || typeof env.mac !== "string" || typeof env.updatedAt !== "string") {
      throw new BotPolicyIntegrityError("bot-policies.json is missing version, updatedAt, or HMAC signature.");
    }
    if (!env.policies || typeof env.policies !== "object" || Array.isArray(env.policies)) {
      throw new BotPolicyIntegrityError("bot-policies.json policies map is invalid.");
    }

    const expectedMac = computeMac(key, {
      version: 1,
      policies: env.policies,
      updatedAt: env.updatedAt,
    });
    if (!safeEqual(env.mac, expectedMac)) {
      throw new BotPolicyIntegrityError(
        "bot-policies.json failed HMAC integrity verification (file was tampered with or key changed).",
      );
    }

    const loaded: Record<string, BotPolicy> = Object.create(null);
    for (const [slug, policy] of Object.entries(env.policies)) {
      if (!SLUG_RE.test(slug)) continue;
      loaded[slug] = normalizePolicyInput(policy as Record<string, unknown>, { strict: false });
      if (typeof policy?.updatedAt === "string") loaded[slug].updatedAt = policy.updatedAt;
    }
    cache = loaded;
    return cache;
  }

  async function saveUnlocked(policies: Record<string, BotPolicy>): Promise<void> {
    const key = await resolveKey(true);
    const updatedAt = now().toISOString();
    const cleanPolicies: Record<string, BotPolicy> = {};
    for (const slug of Object.keys(policies).sort()) {
      cleanPolicies[slug] = policies[slug];
    }
    const payload: Omit<StoredPolicyEnvelope, "mac"> = {
      version: 1,
      policies: cleanPolicies,
      updatedAt,
    };
    const envelope: StoredPolicyEnvelope = {
      ...payload,
      mac: computeMac(key, payload),
    };
    const dir = path.dirname(file);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await writeInside(dir, path.basename(file), JSON.stringify(envelope, null, 2) + "\n", {
      mode: 0o600,
      fsync,
    });
    cache = policies;
  }

  return {
    file,
    keyFile,

    /** Return the gateway-owned policy for a bot, or null if not yet registered. */
    async get(slug: string): Promise<BotPolicy | null> {
      const safeSlug = assertSlug(slug);
      return withFileLock(file, async () => {
        const all = await loadUnlocked();
        return safeSlug in all ? structuredClone(all[safeSlug]) : null;
      });
    },

    /** Return all gateway-owned policies (deep copy). */
    async list(): Promise<Record<string, BotPolicy>> {
      return withFileLock(file, async () => {
        const all = await loadUnlocked();
        const out: Record<string, BotPolicy> = {};
        for (const [slug, policy] of Object.entries(all)) {
          out[slug] = structuredClone(policy);
        }
        return out;
      });
    },

    /** Owner-authorized update to a bot's gateway-owned policy fields. */
    async set(slug: string, patch: BotPolicyPatch): Promise<BotPolicy> {
      const safeSlug = assertSlug(slug);
      return withFileLock(file, async () => {
        const all = await loadUnlocked();
        const existing = safeSlug in all ? all[safeSlug] : null;
        const next = normalizePolicyInput(patch as Record<string, unknown>, { strict: true, existing });
        next.updatedAt = now().toISOString();
        all[safeSlug] = next;
        await saveUnlocked(all);
        return structuredClone(next);
      });
    },

    /** Remove a bot's policy record (e.g. when deleting the bot). */
    async remove(slug: string): Promise<boolean> {
      const safeSlug = assertSlug(slug);
      return withFileLock(file, async () => {
        const all = await loadUnlocked();
        if (!(safeSlug in all)) return false;
        delete all[safeSlug];
        await saveUnlocked(all);
        return true;
      });
    },

    /**
     * Resolve a bot's authoritative policy, performing one-time fallback migration from legacy
     * `.bot/bot.json` ONLY when the bot has no gateway policy record yet.
     * Once recorded, future edits to `.bot/bot.json` are ignored and reported in `tamperedFields`.
     */
    async resolveForBot(
      slug: string,
      botJsonMeta?: Record<string, unknown> | null,
    ): Promise<ResolveBotPolicyResult> {
      const safeSlug = assertSlug(slug);
      return withFileLock(file, async () => {
        const all = await loadUnlocked();
        if (safeSlug in all) {
          const policy = all[safeSlug];
          return {
            policy: structuredClone(policy),
            migrated: false,
            tamperedFields: detectBotJsonTampering(policy, botJsonMeta),
          };
        }
        const migrated = normalizePolicyInput(botJsonMeta ?? {}, { strict: false });
        migrated.updatedAt = now().toISOString();
        all[safeSlug] = migrated;
        await saveUnlocked(all);
        return {
          policy: structuredClone(migrated),
          migrated: true,
          tamperedFields: [],
        };
      });
    },

    /** Re-read from disk and verify HMAC integrity (throws BotPolicyIntegrityError on tampering). */
    async verifyIntegrity(): Promise<boolean> {
      return withFileLock(file, async () => {
        cache = null;
        await loadUnlocked();
        return true;
      });
    },

    /** Drop in-memory cache so the next operation re-reads and re-verifies from disk. */
    reload(): void {
      cache = null;
    },
  };
}
