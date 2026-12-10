// Server-side secret collection and gateway masking engine.
// Collects known secret values from Vault, environment variables, and configured token files,
// and exposes full-surface masking helpers (text, deep objects, streaming ring-buffer deltas,
// and short-lived single-use owner reveal tokens).
import { randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import {
  createRevealStore,
  createSecretMasker,
  createStreamMasker,
  DEFAULT_MASK_PLACEHOLDER,
  DEFAULT_MIN_SECRET_LENGTH,
  DEFAULT_REVEAL_TTL_MS,
  maskObject,
  maskText,
  normalizeKnownSecrets,
  SECRET_PATTERNS,
  type MaskMatchInfo,
  type RevealedSecret,
  type RevealIssueMeta,
  type RevealStore,
  type RevealStoreOptions,
  type RevealTokenRecord,
  type SecretMasker,
  type SecretMaskerOptions,
  type SecretPatternSpec,
  type StreamMasker,
  type StreamMaskerOptions,
} from "../shared/secret-mask.mts";

export {
  createRevealStore,
  createSecretMasker,
  createStreamMasker,
  DEFAULT_MASK_PLACEHOLDER,
  DEFAULT_MIN_SECRET_LENGTH,
  DEFAULT_REVEAL_TTL_MS,
  maskObject,
  maskText,
  normalizeKnownSecrets,
  SECRET_PATTERNS,
};

export type {
  MaskMatchInfo,
  RevealedSecret,
  RevealIssueMeta,
  RevealStore,
  RevealStoreOptions,
  RevealTokenRecord,
  SecretMasker,
  SecretMaskerOptions,
  SecretPatternSpec,
  StreamMasker,
  StreamMaskerOptions,
};

const MAX_TOKEN_FILE_BYTES = 16 * 1024;

// Env var names that hold secret values rather than file paths, flags, or hostnames.
const SECRET_ENV_NAME =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PASS|API_KEY|ACCESS_KEY|PRIVATE_KEY|SIGNING_KEY|AUTH_KEY|CLIENT_SECRET|CREDENTIAL|CREDENTIALS|COOKIE|JWT)(?:$|_)/i;

const NON_SECRET_ENV_SUFFIX =
  /(?:_FILE|_PATH|_DIR|_URL|_URI|_HOST|_PORT|_ORG|_AUD|_DOMAIN|_EMAIL|_EMAILS|_BACKEND|_MODE|_ENABLED|_DISABLED|_TTL|_MS|_SECONDS|_TIMEOUT|_LIMIT|_COUNT|_MAX|_MIN|_SOCK|_NAME|_USER|_USERS|_LABEL|_ID)$/i;

const URL_WITH_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:([^@\s/]+)@/i;

/** Minimal subset of server/vault.mts's Vault needed to harvest saved secret values. */
export interface VaultSecretSource {
  list(): Promise<Array<{ id: string; type: string; hasPassword?: boolean }>>;
  get(id: string, options?: { reveal?: boolean }): Promise<{ password?: string } | null>;
}

export interface CollectEnvSecretsOptions {
  minLength?: number;
  /** Additional explicit env variable names to treat as secrets regardless of naming convention. */
  includeNames?: Iterable<string>;
  /** Env variable names to never collect. */
  excludeNames?: Iterable<string>;
}

/**
 * Collect secret values from environment variables using name heuristics plus URL-embedded
 * credentials, enforcing the minimum length guard so short/generic values never cause false positives.
 */
export function collectEnvSecrets(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: CollectEnvSecretsOptions = {},
): string[] {
  const minLength = Math.max(1, Math.floor(options.minLength ?? DEFAULT_MIN_SECRET_LENGTH));
  const forced = new Set<string>(options.includeNames ?? []);
  const excluded = new Set<string>(options.excludeNames ?? []);
  const found: string[] = [];

  for (const [name, rawValue] of Object.entries(env)) {
    if (excluded.has(name) || typeof rawValue !== "string") continue;
    const value = rawValue.trim();
    if (!value) continue;

    if (forced.has(name)) {
      if (value.length >= minLength) found.push(value);
      continue;
    }

    // Extract embedded credentials from URLs (e.g. DATABASE_URL=postgres://user:pass@host/db).
    if (/(?:^|_)(?:URL|URI|DSN)$/i.test(name)) {
      const urlMatch = URL_WITH_PASSWORD.exec(value);
      if (urlMatch?.[1]) {
        const rawPass = urlMatch[1];
        if (rawPass.length >= minLength) found.push(rawPass);
        try {
          const decoded = decodeURIComponent(rawPass);
          if (decoded !== rawPass && decoded.length >= minLength) found.push(decoded);
        } catch {
          // Ignore malformed percent-encoding.
        }
      }
      continue;
    }

    if (NON_SECRET_ENV_SUFFIX.test(name)) continue;
    if (SECRET_ENV_NAME.test(name) && value.length >= minLength) {
      found.push(value);
    }
  }

  return normalizeKnownSecrets(found, { minLength, includeUrlEncoded: false });
}

export interface CollectVaultSecretsOptions {
  minLength?: number;
  /** Ignore locked/unreadable vault errors instead of throwing. Defaults to true. */
  ignoreErrors?: boolean;
}

/**
 * Collect saved login passwords and API tokens from the encrypted Vault.
 * Only values meeting the minimum length guard are returned.
 */
export async function collectVaultSecrets(
  vault: VaultSecretSource | null | undefined,
  options: CollectVaultSecretsOptions = {},
): Promise<string[]> {
  if (!vault) return [];
  const minLength = Math.max(1, Math.floor(options.minLength ?? DEFAULT_MIN_SECRET_LENGTH));
  const ignoreErrors = options.ignoreErrors ?? true;
  try {
    const items = await vault.list();
    const values: string[] = [];
    for (const item of items) {
      if (item.type !== "login" || item.hasPassword === false) continue;
      const revealed = await vault.get(item.id, { reveal: true });
      if (typeof revealed?.password === "string" && revealed.password.length >= minLength) {
        values.push(revealed.password);
      }
    }
    return normalizeKnownSecrets(values, { minLength, includeUrlEncoded: false });
  } catch (error) {
    if (ignoreErrors) return [];
    throw error;
  }
}

export interface CollectTokenFileSecretsOptions {
  minLength?: number;
  maxBytes?: number;
}

/**
 * Safely read secret values from configured token files (e.g. .bot-mcp-token, session-secret,
 * t3-token, EXECUTOR_TOKEN_FILE). Missing, directory, symlinked, or oversized files are skipped.
 */
export async function collectTokenFileSecrets(
  files: Iterable<string | null | undefined>,
  options: CollectTokenFileSecretsOptions = {},
): Promise<string[]> {
  const minLength = Math.max(1, Math.floor(options.minLength ?? DEFAULT_MIN_SECRET_LENGTH));
  const maxBytes = Math.max(64, Math.floor(options.maxBytes ?? MAX_TOKEN_FILE_BYTES));
  const found: string[] = [];
  const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);

  for (const file of files) {
    if (typeof file !== "string" || !file.trim()) continue;
    let fh: fs.FileHandle | undefined;
    try {
      fh = await fs.open(file, flags);
      const stat = await fh.stat();
      if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) continue;
      const content = (await fh.readFile("utf8")).trim();
      if (content.length >= minLength) found.push(content);
    } catch {
      // Missing, unreadable, or symlinked token files are skipped cleanly.
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  return normalizeKnownSecrets(found, { minLength, includeUrlEncoded: false });
}

/** Create a server-side RevealStore backed by Node's crypto.randomBytes (10s default TTL, single-use). */
export function createServerRevealStore(options: RevealStoreOptions = {}): RevealStore {
  return createRevealStore({
    ttlMs: DEFAULT_REVEAL_TTL_MS,
    generateToken: () => `tb_rev_${randomBytes(18).toString("base64url")}`,
    ...options,
  });
}

export interface GatewaySecretMaskerOptions extends Omit<SecretMaskerOptions, "secrets"> {
  /** Environment object to inspect for secret values (pass null to disable). Defaults to process.env. */
  env?: Readonly<Record<string, string | undefined>> | null;
  /** Optional env collection overrides. */
  envOptions?: CollectEnvSecretsOptions;
  /** Optional Vault instance to harvest stored login secrets from during refresh(). */
  vault?: VaultSecretSource | null;
  /** Optional token file paths to harvest secrets from during refresh(). */
  tokenFiles?: Iterable<string | null | undefined>;
  /** Additional static or runtime-known secret values (e.g. per-bot HMAC tokens). */
  extraSecrets?: Iterable<string | null | undefined>;
  /** Reveal token TTL in ms when auto-creating a RevealStore. Defaults to 10s. */
  revealTtlMs?: number;
  /** Clock function forwarded to the default RevealStore. */
  now?: () => number;
}

export interface GatewaySecretMasker extends SecretMasker {
  /** Reload secrets from env, vault, token files, and dynamic additions. */
  refresh(): Promise<number>;
  /** Issue a short-lived single-use reveal token for an owner reveal action. */
  issueRevealToken(secret: string, meta?: RevealIssueMeta): RevealTokenRecord;
  /** Consume a reveal token once within its TTL; returns null if expired, unknown, or wrong owner. */
  revealToken(token: string, options?: { ownerId?: string }): RevealedSecret | null;
}

/**
 * Full-surface gateway secret masker ready to wrap chat deltas, rooms, routine history,
 * search results, and push notifications.
 */
export function createGatewaySecretMasker(options: GatewaySecretMaskerOptions = {}): GatewaySecretMasker {
  const minLength = Math.max(1, Math.floor(options.minLength ?? DEFAULT_MIN_SECRET_LENGTH));
  const envSource = options.env === undefined ? process.env : options.env;
  const tokenFileList = options.tokenFiles ? [...options.tokenFiles] : [];
  const dynamicSecrets = new Set<string>();

  if (options.extraSecrets) {
    for (const value of options.extraSecrets) {
      if (typeof value === "string" && value.length >= minLength && value.trim().length >= minLength) {
        dynamicSecrets.add(value);
      }
    }
  }

  const revealStore =
    options.revealStore === null
      ? null
      : (options.revealStore ?? createServerRevealStore({
          ttlMs: options.revealTtlMs ?? DEFAULT_REVEAL_TTL_MS,
          ...(options.now ? { now: options.now } : {}),
        }));

  const initialEnvSecrets = envSource
    ? collectEnvSecrets(envSource, { ...options.envOptions, minLength })
    : [];

  const masker = createSecretMasker({
    secrets: [...initialEnvSecrets, ...dynamicSecrets],
    minLength,
    includeUrlEncoded: options.includeUrlEncoded,
    patterns: options.patterns,
    placeholder: options.placeholder,
    revealStore,
    embedRevealTokens: options.embedRevealTokens,
    revealOwnerId: options.revealOwnerId,
    formatMask: options.formatMask,
    maxStreamBuffer: options.maxStreamBuffer,
  });

  async function refresh(): Promise<number> {
    const [vaultSecrets, fileSecrets] = await Promise.all([
      collectVaultSecrets(options.vault, { minLength }),
      collectTokenFileSecrets(tokenFileList, { minLength }),
    ]);
    const envSecrets = envSource
      ? collectEnvSecrets(envSource, { ...options.envOptions, minLength })
      : [];
    masker.updateSecrets([...envSecrets, ...vaultSecrets, ...fileSecrets, ...dynamicSecrets]);
    return masker.secretCount;
  }

  function addSecret(secret: string): boolean {
    if (typeof secret !== "string" || secret.length < minLength || secret.trim().length < minLength) return false;
    dynamicSecrets.add(secret);
    return masker.addSecret(secret);
  }

  function removeSecret(secret: string): boolean {
    dynamicSecrets.delete(secret);
    return masker.removeSecret(secret);
  }

  function issueRevealToken(secret: string, meta: RevealIssueMeta = {}): RevealTokenRecord {
    if (!revealStore) throw new Error("Reveal store is disabled on this secret masker.");
    return revealStore.issue(secret, meta);
  }

  function revealToken(token: string, opts: { ownerId?: string } = {}): RevealedSecret | null {
    if (!revealStore) return null;
    return revealStore.reveal(token, opts);
  }

  return {
    maskText: masker.maskText,
    maskObject: masker.maskObject,
    createStreamMasker: masker.createStreamMasker,
    updateSecrets: (secrets) => {
      dynamicSecrets.clear();
      for (const s of secrets) {
        if (typeof s === "string" && s.length >= minLength && s.trim().length >= minLength) {
          dynamicSecrets.add(s);
        }
      }
      masker.updateSecrets(secrets);
    },
    addSecret,
    removeSecret,
    get maxSecretLength() {
      return masker.maxSecretLength;
    },
    get secretCount() {
      return masker.secretCount;
    },
    revealStore,
    refresh,
    issueRevealToken,
    revealToken,
  };
}
