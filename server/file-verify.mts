// Fast, symlink-safe workspace file verification for "What I did" output checks.
// Every claimed path is resolved and verified to stay strictly inside the Bot's
// workspace root before fs.stat is read; paths outside the workspace, broken or
// escaping symlinks, and directories are reported as `{ exists: false, size: 0 }`.
import { promises as fs } from "node:fs";
import path from "node:path";

export type VerifiedFile = {
  /** Workspace-relative POSIX path (or sanitized original path when rejected). */
  path: string;
  /** True only when the resolved target is a regular file strictly inside the workspace. */
  exists: boolean;
  /** File size in bytes when `exists` is true, otherwise 0. */
  size: number;
};

export type VerifyWorkspaceFilesOptions = {
  /** Maximum number of distinct claimed paths to inspect per call (default 100). */
  maxPaths?: number;
};

const DEFAULT_MAX_PATHS = 100;
const MAX_PATH_LENGTH = 4096;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

const isWindowsPath = (value: string) =>
  process.platform === "win32" || /^[a-z]:[/\\]/i.test(value) || value.startsWith("\\\\");

/**
 * Returns true strictly when `candidate` is inside `root` (and not equal to `root` itself).
 * Handles Windows case-insensitivity and rejects prefix tricks such as `/ws-evil` for `/ws`.
 */
export function isPathWithinRoot(root: string, candidate: string): boolean {
  if (!root || !candidate) return false;
  const win = isWindowsPath(root) || isWindowsPath(candidate);
  const pathApi = win ? path.win32 : path.posix;
  const normRoot = pathApi.resolve(root);
  const normCandidate = pathApi.resolve(candidate);
  const a = win ? normRoot.toLowerCase() : normRoot;
  const b = win ? normCandidate.toLowerCase() : normCandidate;
  const rel = pathApi.relative(a, b);
  if (!rel || rel === "." || rel === "..") return false;
  if (rel.startsWith(`..${pathApi.sep}`) || rel.startsWith("../") || rel.startsWith("..\\")) return false;
  return !pathApi.isAbsolute(rel);
}

function toPosixRelative(relativePath: string): string {
  return relativePath.split(path.sep).join("/").replace(/^\.\//, "");
}

function sanitizeDisplayPath(raw: string): string {
  return raw.replace(CONTROL_CHARS, "").trim().slice(0, 512);
}

async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await fs.realpath(target);
  } catch {
    return null;
  }
}

type NormalizedClaim =
  | { kind: "valid"; displayPath: string; candidate: string }
  | { kind: "rejected"; displayPath: string };

function normalizeClaimedPath(realRoot: string, rawRoot: string, rawPath: string): NormalizedClaim | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) return null;
  if (CONTROL_CHARS.test(trimmed)) {
    const clean = sanitizeDisplayPath(trimmed);
    return clean ? { kind: "rejected", displayPath: clean } : null;
  }

  // Handle absolute paths: allow if lexically inside either the resolved or unresolved workspace root
  // (e.g. Windows 8.3 short temp paths like RUNNER~1 or macOS /var -> /private/var symlinks).
  // statClaim still enforces realpath containment strictly against realRoot.
  const looksAbsolute = path.isAbsolute(trimmed) || /^[a-z]:[/\\]/i.test(trimmed) || trimmed.startsWith("\\\\");
  if (looksAbsolute) {
    const resolvedAbs = path.resolve(trimmed);
    const base = isPathWithinRoot(realRoot, resolvedAbs)
      ? realRoot
      : (isPathWithinRoot(rawRoot, resolvedAbs) ? rawRoot : null);
    if (!base) {
      return { kind: "rejected", displayPath: sanitizeDisplayPath(trimmed) };
    }
    const rel = toPosixRelative(path.relative(base, resolvedAbs));
    return { kind: "valid", displayPath: rel, candidate: path.resolve(realRoot, rel) };
  }

  // Normalize POSIX/Windows separators for relative claims and block root escapes.
  const unified = trimmed.replaceAll("\\", "/");
  const candidate = path.resolve(realRoot, unified);
  if (!isPathWithinRoot(realRoot, candidate)) {
    return { kind: "rejected", displayPath: sanitizeDisplayPath(unified) };
  }
  const rel = toPosixRelative(path.relative(realRoot, candidate));
  return { kind: "valid", displayPath: rel, candidate };
}

async function statClaim(realRoot: string, claim: NormalizedClaim): Promise<VerifiedFile> {
  if (claim.kind === "rejected") {
    return { path: claim.displayPath, exists: false, size: 0 };
  }

  // Follow any file or parent directory symlinks and re-verify containment before stat.
  const realTarget = await realpathOrNull(claim.candidate);
  if (!realTarget || !isPathWithinRoot(realRoot, realTarget)) {
    return { path: claim.displayPath, exists: false, size: 0 };
  }

  const stat = await fs.stat(realTarget).catch(() => null);
  if (!stat?.isFile()) {
    return { path: claim.displayPath, exists: false, size: 0 };
  }

  return { path: claim.displayPath, exists: true, size: stat.size };
}

/**
 * Verifies a single claimed output file path inside `workspaceRoot`.
 */
export async function verifyWorkspaceFile(workspaceRoot: string, claimedPath: string): Promise<VerifiedFile> {
  const [result] = await verifyWorkspaceFiles(workspaceRoot, [claimedPath], { maxPaths: 1 });
  return result ?? { path: sanitizeDisplayPath(String(claimedPath ?? "")), exists: false, size: 0 };
}

/**
 * Fast, symlink-safe batch check of claimed output file paths inside `workspaceRoot`.
 * Deduplicates normalized paths in order and returns `{ path, exists, size }[]`.
 */
export async function verifyWorkspaceFiles(
  workspaceRoot: string,
  claimedPaths: readonly string[],
  options?: VerifyWorkspaceFilesOptions,
): Promise<VerifiedFile[]> {
  if (!Array.isArray(claimedPaths) || claimedPaths.length === 0) return [];

  const maxPaths = typeof options?.maxPaths === "number" && Number.isSafeInteger(options.maxPaths) && options.maxPaths > 0
    ? options.maxPaths
    : DEFAULT_MAX_PATHS;

  const rawRoot = typeof workspaceRoot === "string" && workspaceRoot.trim() ? path.resolve(workspaceRoot) : "";
  const realRoot = rawRoot ? await realpathOrNull(rawRoot) : null;
  const rootStat = realRoot ? await fs.stat(realRoot).catch(() => null) : null;
  const validRoot = realRoot && rootStat?.isDirectory() ? realRoot : null;

  if (!validRoot) {
    const out: VerifiedFile[] = [];
    const seen = new Set<string>();
    for (const raw of claimedPaths) {
      if (out.length >= maxPaths) break;
      if (typeof raw !== "string") continue;
      const clean = sanitizeDisplayPath(raw.replaceAll("\\", "/")).replace(/^\.\//, "");
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push({ path: clean, exists: false, size: 0 });
    }
    return out;
  }

  const claims: NormalizedClaim[] = [];
  const seen = new Set<string>();
  for (const raw of claimedPaths) {
    if (claims.length >= maxPaths) break;
    const normalized = normalizeClaimedPath(validRoot, rawRoot, raw);
    if (!normalized) continue;
    const dedupeKey = isWindowsPath(validRoot) ? normalized.displayPath.toLowerCase() : normalized.displayPath;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    claims.push(normalized);
  }

  return Promise.all(claims.map((claim) => statClaim(validRoot, claim)));
}
