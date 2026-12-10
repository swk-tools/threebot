// Pure, zero-Node-dependency secret masking engine shared across server and web.
// Provides known-secret + pattern redaction, deep object masking, a streaming
// ring-buffer masker (preventing secrets split across streamed chunks from leaking),
// and a short-lived single-use reveal token store for owner-initiated unredaction.

export const DEFAULT_MIN_SECRET_LENGTH = 8;
export const DEFAULT_MASK_PLACEHOLDER = "[REDACTED]";
export const DEFAULT_REVEAL_TTL_MS = 10_000;
const DEFAULT_MAX_REVEAL_ENTRIES = 1_000;
const DEFAULT_MAX_STREAM_BUFFER = 8_192;
const PATTERN_PREFIX_HOLDBACK = 16;

export interface MaskMatchInfo {
  source: "known" | "pattern";
  label: string;
}

export interface SecretPatternSpec {
  name: string;
  /** Must be a valid RegExp; cloned internally with global flag when executed. */
  pattern: RegExp;
  /** Optional custom formatter (e.g. preserve `Bearer ` or URL scheme/user while masking secret). */
  format?: (raw: string, maskSecret: (secret: string) => string) => string;
}

export interface RevealIssueMeta {
  label?: string;
  ownerId?: string;
}

export interface RevealTokenRecord {
  token: string;
  label?: string;
  ownerId?: string;
  createdAt: number;
  expiresAt: number;
}

export interface RevealedSecret {
  secret: string;
  label?: string;
}

export interface RevealStoreOptions {
  /** Lifetime of a reveal token in milliseconds. Defaults to 10 seconds. */
  ttlMs?: number;
  /** Hard cap on concurrent unconsumed reveal tokens to prevent unbounded growth. */
  maxEntries?: number;
  /** Clock function for deterministic testing. */
  now?: () => number;
  /** Custom CSPRNG token generator (defaults to crypto.getRandomValues). */
  generateToken?: () => string;
}

export interface RevealStore {
  issue(secret: string, meta?: RevealIssueMeta): RevealTokenRecord;
  reveal(token: string, options?: { ownerId?: string }): RevealedSecret | null;
  has(token: string): boolean;
  revoke(token: string): boolean;
  prune(at?: number): number;
  clear(): void;
  size(): number;
}

export interface SecretMaskerOptions {
  /** Known secret literals to redact (e.g. Vault passwords, env tokens, brokered tokens). */
  secrets?: Iterable<string | null | undefined>;
  /** Minimum character length for known secrets to avoid false positives. Defaults to 8. */
  minLength?: number;
  /** Also register encodeURIComponent(secret) when it differs from the raw value. Defaults to true. */
  includeUrlEncoded?: boolean;
  /** Enable built-in high-confidence secret regex patterns, or pass custom specs. Defaults to true. */
  patterns?: boolean | readonly SecretPatternSpec[];
  /** Static replacement text used when formatMask is not provided. Defaults to "[REDACTED]". */
  placeholder?: string;
  /** Optional reveal store; when paired with embedRevealTokens, issues single-use reveal tokens. */
  revealStore?: RevealStore | null;
  /** When true and revealStore is set, replaces secrets with `[REDACTED:<token>]`. */
  embedRevealTokens?: boolean;
  /** Optional owner scope attached to reveal tokens issued by this masker. */
  revealOwnerId?: string;
  /** Custom formatter for each masked match. */
  formatMask?: (secret: string, info: MaskMatchInfo) => string;
  /** Upper bound on buffered chars in streaming mode for incomplete long patterns. Defaults to 8192. */
  maxStreamBuffer?: number;
}

export interface StreamMaskerOptions {
  /** Override max buffered chars for incomplete long patterns in this stream instance. */
  maxStreamBuffer?: number;
}

export interface StreamMasker {
  /** Push the next streamed text delta and receive the safe-to-emit masked prefix. */
  push(chunk: string): string;
  /** Flush remaining buffered characters at end-of-stream, masking any trailing secrets. */
  flush(): string;
  /** Discard buffered state so the stream masker can be reused. */
  reset(): void;
  /** Current number of characters held in the trailing lookback buffer. */
  readonly bufferedLength: number;
  /** Minimum holdback window (at least maxSecretLength - 1 for known secrets). */
  readonly holdbackLength: number;
}

export interface SecretMasker {
  maskText(text: string): string;
  maskObject<T>(value: T): T;
  createStreamMasker(options?: StreamMaskerOptions): StreamMasker;
  updateSecrets(secrets: Iterable<string | null | undefined>): void;
  addSecret(secret: string): boolean;
  removeSecret(secret: string): boolean;
  readonly maxSecretLength: number;
  readonly secretCount: number;
  readonly revealStore: RevealStore | null;
}

export const SECRET_PATTERNS: readonly SecretPatternSpec[] = [
  {
    name: "private-key",
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g,
  },
  {
    name: "github-token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  {
    name: "aws-access-key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    name: "slack-token",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    name: "api-secret-key",
    pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    name: "threebot-mcp-token",
    pattern: /\btb_mcp_[a-f0-9]{32,}\b/g,
  },
  {
    name: "google-api-key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    name: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  {
    name: "bearer-token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+\/-]{20,}=*/gi,
    format: (raw, maskSecret) => {
      const match = /^(\s*Bearer\s+)([\s\S]+)$/i.exec(raw);
      return match ? `${match[1]}${maskSecret(match[2])}` : maskSecret(raw);
    },
  },
  {
    name: "url-credentials",
    pattern: /\b(https?:\/\/)([^:\s/@]{1,128}):([^@\s/]{4,256})@/gi,
    format: (raw, maskSecret) => {
      const match = /^(https?:\/\/)([^:\s/@]{1,128}):([^@\s/]{4,256})@$/i.exec(raw);
      return match ? `${match[1]}${match[2]}:${maskSecret(match[3])}@` : maskSecret(raw);
    },
  },
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function defaultGenerateToken(): string {
  const bytes = new Uint8Array(18);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    throw new Error("crypto.getRandomValues is required to generate reveal tokens");
  }
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return `tb_rev_${hex}`;
}

/**
 * Normalize and deduplicate known secret literals, enforcing the minimum length guard
 * and sorting longest-first so a shorter secret never partially masks a longer one.
 */
export function normalizeKnownSecrets(
  values: Iterable<string | null | undefined>,
  options: { minLength?: number; includeUrlEncoded?: boolean } = {},
): string[] {
  const minLength = Math.max(1, Math.floor(options.minLength ?? DEFAULT_MIN_SECRET_LENGTH));
  const includeUrlEncoded = options.includeUrlEncoded ?? true;
  const set = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    if (raw.length < minLength || raw.trim().length < minLength) continue;
    set.add(raw);
    if (includeUrlEncoded) {
      try {
        const encoded = encodeURIComponent(raw);
        if (encoded !== raw && encoded.length >= minLength) set.add(encoded);
      } catch {
        // Ignore malformed surrogate pairs.
      }
    }
  }
  return [...set].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Short-lived (default 10s TTL), single-use reveal token store.
 * Lets the owner temporarily unredact a masked token without persisting plaintext secrets.
 */
export function createRevealStore(options: RevealStoreOptions = {}): RevealStore {
  const ttlMs = Math.max(1, Math.floor(options.ttlMs ?? DEFAULT_REVEAL_TTL_MS));
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_REVEAL_ENTRIES));
  const now = options.now ?? (() => Date.now());
  const generateToken = options.generateToken ?? defaultGenerateToken;

  interface StoredReveal extends RevealTokenRecord {
    secret: string;
  }

  const entries = new Map<string, StoredReveal>();

  function prune(at = now()): number {
    let removed = 0;
    for (const [tok, entry] of entries) {
      if (entry.expiresAt <= at) {
        entries.delete(tok);
        removed++;
      }
    }
    return removed;
  }

  function issue(secret: string, meta: RevealIssueMeta = {}): RevealTokenRecord {
    const at = now();
    prune(at);
    while (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    const token = generateToken();
    const record: StoredReveal = {
      token,
      secret,
      ...(meta.label ? { label: meta.label } : {}),
      ...(meta.ownerId ? { ownerId: meta.ownerId } : {}),
      createdAt: at,
      expiresAt: at + ttlMs,
    };
    entries.set(token, record);
    return {
      token: record.token,
      ...(record.label ? { label: record.label } : {}),
      ...(record.ownerId ? { ownerId: record.ownerId } : {}),
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  }

  function reveal(token: string, opts: { ownerId?: string } = {}): RevealedSecret | null {
    if (typeof token !== "string" || !token) return null;
    const entry = entries.get(token);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      entries.delete(token);
      return null;
    }
    if (entry.ownerId !== undefined && opts.ownerId !== entry.ownerId) {
      return null;
    }
    // Single-use: consume immediately upon valid reveal.
    entries.delete(token);
    return {
      secret: entry.secret,
      ...(entry.label ? { label: entry.label } : {}),
    };
  }

  function has(token: string): boolean {
    const entry = entries.get(token);
    if (!entry) return false;
    if (entry.expiresAt <= now()) {
      entries.delete(token);
      return false;
    }
    return true;
  }

  function revoke(token: string): boolean {
    return entries.delete(token);
  }

  function clear(): void {
    entries.clear();
  }

  function size(): number {
    prune();
    return entries.size;
  }

  return { issue, reveal, has, revoke, prune, clear, size };
}

interface CompiledPattern {
  spec: SecretPatternSpec;
  flags: string;
}

interface MatchHit {
  index: number;
  end: number;
  raw: string;
  source: "known" | "pattern";
  label: string;
  spec?: SecretPatternSpec;
}

const INCOMPLETE_TOKEN_PREFIX = /(?:^|[\s"'`(=:,;{\[])((?:gh[pousr]_|github_pat_|AKIA|ASIA|xox[baprs]-|sk-|tb_mcp_|AIza|eyJ)[A-Za-z0-9._~+\/-]*)$/;
const INCOMPLETE_BEARER = /\bBearer\s+[A-Za-z0-9._~+\/-]*$/i;
const INCOMPLETE_URL_CREDS = /\bhttps?:\/\/[^:\s/@]{1,128}:[^@\s/]*$/i;
const INCOMPLETE_PEM_HEADER = /-----BEGIN(?:\s+[A-Z0-9]+)*\s*(?:P(?:R(?:I(?:V(?:A(?:T(?:E(?:\s+(?:K(?:E(?:Y(?:-{0,5})?)?)?)?)?)?)?)?)?)?)?)?$/i;

function findIncompletePatternStart(text: string, fromIndex: number, maxBuffer: number): number {
  const windowStart = Math.max(fromIndex, text.length - maxBuffer);
  const tail = text.slice(windowStart);
  let earliest = text.length;

  // Partial PEM private key opening header right at the end of the tail.
  const partialPem = INCOMPLETE_PEM_HEADER.exec(tail);
  if (partialPem) {
    earliest = Math.min(earliest, windowStart + partialPem.index);
  }

  // Unclosed PEM private key block in tail.
  const pemBegin = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/gi;
  let lastBegin = -1;
  let m: RegExpExecArray | null;
  while ((m = pemBegin.exec(tail)) !== null) {
    lastBegin = m.index;
  }
  if (lastBegin >= 0) {
    const afterBegin = tail.slice(lastBegin);
    if (!/-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/i.test(afterBegin)) {
      earliest = Math.min(earliest, windowStart + lastBegin);
    }
  }

  const tokenMatch = INCOMPLETE_TOKEN_PREFIX.exec(tail);
  if (tokenMatch && tokenMatch[1]) {
    const tokenStart = tokenMatch.index + tokenMatch[0].length - tokenMatch[1].length;
    earliest = Math.min(earliest, windowStart + tokenStart);
  }

  const bearerMatch = INCOMPLETE_BEARER.exec(tail);
  if (bearerMatch) {
    earliest = Math.min(earliest, windowStart + bearerMatch.index);
  }

  const urlMatch = INCOMPLETE_URL_CREDS.exec(tail);
  if (urlMatch) {
    earliest = Math.min(earliest, windowStart + urlMatch.index);
  }

  return earliest;
}

/**
 * Create a reusable secret masker with known secrets, built-in/custom patterns,
 * deep object redaction, and ring-buffered streaming redaction.
 */
export function createSecretMasker(options: SecretMaskerOptions = {}): SecretMasker {
  const minLength = Math.max(1, Math.floor(options.minLength ?? DEFAULT_MIN_SECRET_LENGTH));
  const includeUrlEncoded = options.includeUrlEncoded ?? true;
  const placeholder = options.placeholder ?? DEFAULT_MASK_PLACEHOLDER;
  const revealStore = options.revealStore ?? null;
  const embedRevealTokens = options.embedRevealTokens ?? false;
  const revealOwnerId = options.revealOwnerId;
  const defaultMaxStreamBuffer = Math.max(64, Math.floor(options.maxStreamBuffer ?? DEFAULT_MAX_STREAM_BUFFER));

  const patternSpecs: readonly SecretPatternSpec[] =
    options.patterns === false
      ? []
      : Array.isArray(options.patterns)
        ? options.patterns
        : SECRET_PATTERNS;

  const compiledPatterns: CompiledPattern[] = patternSpecs.map((spec) => {
    const baseFlags = spec.pattern.flags.replace(/g/g, "");
    return { spec, flags: `${baseFlags}g` };
  });

  const rawSecrets = new Set<string>();
  let normalizedSecrets: string[] = [];
  let knownPatternSource: string | null = null;
  let maxSecretLen = 0;

  function rebuildKnown(): void {
    normalizedSecrets = normalizeKnownSecrets(rawSecrets, { minLength, includeUrlEncoded });
    maxSecretLen = normalizedSecrets.length > 0 ? normalizedSecrets[0].length : 0;
    knownPatternSource = normalizedSecrets.length > 0
      ? normalizedSecrets.map(escapeRegExp).join("|")
      : null;
  }

  if (options.secrets) {
    for (const secret of options.secrets) {
      if (typeof secret === "string" && secret.length >= minLength && secret.trim().length >= minLength) {
        rawSecrets.add(secret);
      }
    }
  }
  rebuildKnown();

  function formatSecret(secret: string, info: MaskMatchInfo): string {
    if (options.formatMask) return options.formatMask(secret, info);
    if (revealStore && embedRevealTokens) {
      const issued = revealStore.issue(secret, {
        label: info.label,
        ...(revealOwnerId ? { ownerId: revealOwnerId } : {}),
      });
      return `[REDACTED:${issued.token}]`;
    }
    return placeholder;
  }

  function findEarliestMatch(text: string, fromIndex: number): MatchHit | null {
    let best: MatchHit | null = null;

    if (knownPatternSource) {
      const re = new RegExp(knownPatternSource, "g");
      re.lastIndex = fromIndex;
      const m = re.exec(text);
      if (m && m[0].length > 0) {
        best = {
          index: m.index,
          end: m.index + m[0].length,
          raw: m[0],
          source: "known",
          label: "secret",
        };
      }
    }

    for (const { spec, flags } of compiledPatterns) {
      const re = new RegExp(spec.pattern.source, flags);
      re.lastIndex = fromIndex;
      const m = re.exec(text);
      if (!m || m[0].length === 0) continue;
      const end = m.index + m[0].length;
      if (
        !best ||
        m.index < best.index ||
        (m.index === best.index && end > best.end)
      ) {
        best = {
          index: m.index,
          end,
          raw: m[0],
          source: "pattern",
          label: spec.name,
          spec,
        };
      }
    }

    return best;
  }

  function renderHit(hit: MatchHit): string {
    const info: MaskMatchInfo = { source: hit.source, label: hit.label };
    if (hit.spec?.format) {
      return hit.spec.format(hit.raw, (secret) => formatSecret(secret, info));
    }
    return formatSecret(hit.raw, info);
  }

  function maskText(text: string): string {
    if (!text) return text;
    if (!knownPatternSource && compiledPatterns.length === 0) return text;

    let cursor = 0;
    let out = "";
    while (cursor < text.length) {
      const hit = findEarliestMatch(text, cursor);
      if (!hit) {
        out += cursor === 0 ? text : text.slice(cursor);
        break;
      }
      out += text.slice(cursor, hit.index);
      out += renderHit(hit);
      cursor = hit.end;
    }
    return out;
  }

  function maskObject<T>(value: T): T {
    const seen = new WeakMap<object, unknown>();

    const walk = (node: unknown): unknown => {
      if (typeof node === "string") return maskText(node);
      if (node === null || typeof node !== "object") return node;

      if (seen.has(node)) return seen.get(node);

      // Preserve binary / built-in value objects as-is.
      if (
        node instanceof Date ||
        node instanceof RegExp ||
        ArrayBuffer.isView(node) ||
        node instanceof ArrayBuffer
      ) {
        return node;
      }

      if (Array.isArray(node)) {
        const clone: unknown[] = new Array(node.length);
        seen.set(node, clone);
        for (let i = 0; i < node.length; i++) {
          clone[i] = walk(node[i]);
        }
        return clone;
      }

      if (node instanceof Map) {
        const clone = new Map<unknown, unknown>();
        seen.set(node, clone);
        for (const [k, v] of node.entries()) {
          clone.set(walk(k), walk(v));
        }
        return clone;
      }

      if (node instanceof Set) {
        const clone = new Set<unknown>();
        seen.set(node, clone);
        for (const item of node.values()) {
          clone.add(walk(item));
        }
        return clone;
      }

      const proto = Object.getPrototypeOf(node);
      if (proto !== Object.prototype && proto !== null) {
        // Non-plain class instances: only safely clone Error messages; return other instances untouched.
        if (node instanceof Error) {
          const maskedErr = new Error(maskText(node.message));
          maskedErr.name = node.name;
          if (node.stack) maskedErr.stack = maskText(node.stack);
          return maskedErr;
        }
        return node;
      }

      const clone: Record<string, unknown> = proto === null ? Object.create(null) : {};
      seen.set(node, clone);
      for (const [k, v] of Object.entries(node)) {
        const maskedKey = maskText(k);
        clone[maskedKey] = walk(v);
      }
      return clone;
    };

    return walk(value) as T;
  }

  function createStreamMasker(streamOptions: StreamMaskerOptions = {}): StreamMasker {
    const maxBuffer = Math.max(64, Math.floor(streamOptions.maxStreamBuffer ?? defaultMaxStreamBuffer));
    // Sliding ring-buffer holding trailing unconfirmed characters across streamed deltas.
    let pending = "";

    const computeHoldback = (): number => {
      const knownHoldback = maxSecretLen > 0 ? maxSecretLen - 1 : 0;
      const patternHoldback = compiledPatterns.length > 0 ? PATTERN_PREFIX_HOLDBACK : 0;
      return Math.max(knownHoldback, patternHoldback);
    };

    function push(chunk: string): string {
      if (!chunk) return "";
      if (!knownPatternSource && compiledPatterns.length === 0) return chunk;

      pending += chunk;
      const holdback = computeHoldback();
      const effectiveMaxBuffer = Math.max(maxBuffer, holdback + 1);
      let cursor = 0;
      let emitted = "";

      while (cursor < pending.length) {
        const hit = findEarliestMatch(pending, cursor);
        if (!hit) break;

        if (compiledPatterns.length > 0) {
          const incompleteAt = findIncompletePatternStart(pending, cursor, effectiveMaxBuffer);
          if (incompleteAt < hit.index && pending.length - incompleteAt < effectiveMaxBuffer) {
            const safeBeforeIncomplete = Math.max(cursor, Math.min(incompleteAt, pending.length - holdback));
            if (safeBeforeIncomplete > cursor) {
              emitted += pending.slice(cursor, safeBeforeIncomplete);
              cursor = safeBeforeIncomplete;
            }
            pending = pending.slice(cursor);
            return emitted;
          }
        }

        const remainingFromHit = pending.length - hit.index;
        const hitsEnd = hit.end === pending.length;
        const overCap = remainingFromHit >= effectiveMaxBuffer;

        // A shorter known secret must wait if a longer known secret starting at hit.index could still complete.
        const couldExtendKnown = maxSecretLen > 0 && hit.index + maxSecretLen > pending.length;
        // Pattern matches touching the end of the buffer could still grow with the next chunk (or break \b).
        const couldExtendPattern = compiledPatterns.length > 0 && hitsEnd;

        if (!overCap && (couldExtendKnown || couldExtendPattern)) {
          // Emit any guaranteed-safe text strictly before hit.index and wait for more bytes.
          const safeBeforeHit = Math.max(cursor, Math.min(hit.index, pending.length - holdback));
          if (safeBeforeHit > cursor) {
            emitted += pending.slice(cursor, safeBeforeHit);
            cursor = safeBeforeHit;
          }
          pending = pending.slice(cursor);
          return emitted;
        }

        emitted += pending.slice(cursor, hit.index);
        emitted += renderHit(hit);
        cursor = hit.end;
      }

      // No more committed matches. Keep at least `holdback` trailing chars (and any incomplete pattern start).
      let emitUpTo = Math.max(cursor, pending.length - holdback);
      if (compiledPatterns.length > 0 && pending.length - cursor < effectiveMaxBuffer) {
        const incompleteAt = findIncompletePatternStart(pending, cursor, effectiveMaxBuffer);
        emitUpTo = Math.min(emitUpTo, incompleteAt);
      }

      // Enforce upper bound so hostile unbounded prefixes cannot grow memory without limit.
      if (pending.length - emitUpTo > effectiveMaxBuffer) {
        emitUpTo = pending.length - holdback;
      }

      if (emitUpTo > cursor) {
        emitted += pending.slice(cursor, emitUpTo);
        cursor = emitUpTo;
      }
      pending = pending.slice(cursor);
      return emitted;
    }

    function flush(): string {
      if (!pending) return "";
      const tail = pending;
      pending = "";
      return maskText(tail);
    }

    function reset(): void {
      pending = "";
    }

    return {
      push,
      flush,
      reset,
      get bufferedLength() {
        return pending.length;
      },
      get holdbackLength() {
        return computeHoldback();
      },
    };
  }

  function updateSecrets(secrets: Iterable<string | null | undefined>): void {
    rawSecrets.clear();
    for (const secret of secrets) {
      if (typeof secret === "string" && secret.length >= minLength && secret.trim().length >= minLength) {
        rawSecrets.add(secret);
      }
    }
    rebuildKnown();
  }

  function addSecret(secret: string): boolean {
    if (typeof secret !== "string" || secret.length < minLength || secret.trim().length < minLength) return false;
    if (rawSecrets.has(secret)) return false;
    rawSecrets.add(secret);
    rebuildKnown();
    return true;
  }

  function removeSecret(secret: string): boolean {
    if (!rawSecrets.delete(secret)) return false;
    rebuildKnown();
    return true;
  }

  return {
    maskText,
    maskObject,
    createStreamMasker,
    updateSecrets,
    addSecret,
    removeSecret,
    get maxSecretLength() {
      return maxSecretLen;
    },
    get secretCount() {
      return rawSecrets.size;
    },
    revealStore,
  };
}

/** One-shot text masking convenience helper. */
export function maskText(text: string, options: SecretMaskerOptions = {}): string {
  return createSecretMasker(options).maskText(text);
}

/** One-shot recursive object/array masking convenience helper. */
export function maskObject<T>(value: T, options: SecretMaskerOptions = {}): T {
  return createSecretMasker(options).maskObject(value);
}

/** Standalone streaming ring-buffer masker factory. */
export function createStreamMasker(options: SecretMaskerOptions & StreamMaskerOptions = {}): StreamMasker {
  return createSecretMasker(options).createStreamMasker({ maxStreamBuffer: options.maxStreamBuffer });
}
