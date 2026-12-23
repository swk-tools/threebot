// Settings → Permissions rules written by an approval card, and the one line a card and the
// gateway both match on.
//
// A rule is a single line, `<kind>: <target>`: kind is the approval's request kind ("command",
// "file-change", "permission", …) and target is the text the card shows — T3's prompt for the
// request, or its title when T3 sent no prompt. The card saves that line from "Always" / "Never",
// Settings keeps it as plain text, and the gateway answers a pending request only when its own
// line for the same request is equal to a saved one (threebot#597). Both sides derive the line
// here, so the rule a person saved from a card is exactly the rule that gets matched.
//
// Matching is equality, never a pattern: no prefixes, no tool families, no "close enough". A rule
// that doesn't parse as `<kind>: <target>` (the prose rules Settings has always accepted) is never
// matched, so it stays guidance for the Bot's instructions and nothing more.
import { redactSecrets } from "./secret-text.mts";

/** How much of the target an approval card keeps in its rule. A longer one is refused, never shortened. */
export const MAX_APPROVAL_RULE_TARGET = 160;

/**
 * Request kinds an approval card renders and can save a rule for. A pending request of any other
 * kind (a question, a secret, a link or move card) is never auto-approved.
 */
const APPROVAL_KINDS = new Set([
  "command",
  "file-change",
  "file_change",
  "file-read",
  "file_read",
  "permission",
  "mcp-elicitation",
  "mcp_elicitation",
  "approval",
]);

export function isApprovalRequestKind(kind: unknown): boolean {
  return typeof kind === "string" && APPROVAL_KINDS.has(kind);
}

/** Text as one line with runs of whitespace collapsed, which is how a card writes a target. Never shortened. */
export function collapseText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
}

/** A target a rule can hold: collapsed, and only when it fits. */
function ruleTarget(value: unknown): string {
  const text = collapseText(value);
  return text && text.length <= MAX_APPROVAL_RULE_TARGET ? text : "";
}

/** The text a card shows for an approval: T3's prompt, or its title when there is no prompt. */
export type ApprovalTextItem = { requestKind?: unknown; title?: unknown; prompt?: unknown };
export function approvalTarget(item: ApprovalTextItem): string {
  return collapseText(item.prompt) || collapseText(item.title);
}

// ---------- the command text T3 doesn't send ----------

/** A tool call or approval item, as far as pairing a command with its approval reads it. */
export type CommandTextItem = {
  id?: unknown;
  type?: unknown;
  runId?: unknown;
  title?: unknown;
  input?: unknown;
  nativeItemRef?: { driver?: unknown; nativeId?: unknown } | null;
};

/** One tool call: same run, same driver, same native id. A card must never borrow another call's command. */
export function commandKey(item: CommandTextItem): string | null {
  const ref = item.nativeItemRef;
  return typeof ref?.nativeId === "string" && ref.nativeId && typeof ref.driver === "string" && ref.driver
    ? JSON.stringify([typeof item.runId === "string" ? item.runId : null, ref.driver, ref.nativeId])
    : null;
}

/** The command behind each native tool call. `null` marks an ambiguous key (two command items for one call). */
export function commandTexts(items: readonly CommandTextItem[]): Map<string, { input: string; title: string | null } | null> {
  const found = new Map<string, { input: string; title: string | null } | null>();
  for (const item of items) {
    const key = commandKey(item);
    if (item.type !== "command_execution" || !key || typeof item.input !== "string" || !item.input.trim()) continue;
    found.set(key, found.has(key) ? null : { input: item.input, title: typeof item.title === "string" ? item.title : null });
  }
  return found;
}

/**
 * Some agents (Antigravity) send the command under a name T3 doesn't read, so the approval's prompt
 * is only the tool's title ("Ran command"). The command item for the same native tool call carries
 * the command as `input`; a card shows that instead, so a rule saved from that card holds it too.
 */
export function withCommandText<T extends ApprovalTextItem & CommandTextItem>(
  approval: T,
  commands: Map<string, { input: string; title: string | null } | null>,
): T {
  if (approval.requestKind !== "command" || approval.nativeItemRef?.driver !== "antigravity") return approval;
  const key = commandKey(approval);
  const tool = key ? commands.get(key) : undefined;
  const prompt = typeof approval.prompt === "string" ? approval.prompt : "";
  if (!tool || (prompt && prompt !== tool.title)) return approval;
  return { ...approval, prompt: tool.input };
}

// ---------- the rule line ----------

/** `<kind>: <target>`, or null when either side is missing or too long to hold. */
export function approvalRuleLine(requestKind: unknown, target: unknown): string | null {
  const kind = typeof requestKind === "string" ? requestKind.trim() : "";
  const text = ruleTarget(target);
  return kind && text ? `${kind}: ${text}` : null;
}

/**
 * A saved rule as `<kind>, <target>`, or null when it is prose, multiline, or otherwise not a
 * structured rule. Only structured rules are ever matched.
 */
export function parseApprovalRule(rule: unknown): { requestKind: string; target: string } | null {
  if (typeof rule !== "string" || /[\r\n]/.test(rule)) return null;
  // A card writes one space after the colon; more of it is not a different rule.
  const match = /^([a-z][a-z0-9_-]{0,31}):\s+(\S(?:.*\S)?)$/.exec(rule.trim());
  if (!match) return null;
  const requestKind = match[1]!;
  const target = ruleTarget(match[2]!);
  return target ? { requestKind, target } : null;
}

/** Whether a saved rule is exactly this request's line. */
export function matchesApprovalRule(rule: unknown, requestKind: unknown, target: unknown): boolean {
  const parsed = parseApprovalRule(rule);
  const kind = typeof requestKind === "string" ? requestKind.trim() : "";
  const text = ruleTarget(target);
  return !!parsed && !!kind && !!text && parsed.requestKind === kind && parsed.target === text;
}

/**
 * Why a rule can't be saved for this target, or null when it can. A rule is kept verbatim and
 * matched exactly, so one that would have to be shortened, or that copies a credential, a URL with
 * a token, or a message body out of a card, is refused instead of stored.
 */
export function approvalRuleRefusal(target: unknown): "empty" | "secret" | "too_long" | null {
  const raw = typeof target === "string" ? target : "";
  const text = collapseText(raw);
  if (!text) return "empty";
  if (approvalRuleHoldsSecret(raw)) return "secret";
  if (text.length > MAX_APPROVAL_RULE_TARGET) return "too_long";
  return null;
}

/** A credential, a URL carrying one, or a token-shaped value. */
export function approvalRuleHoldsSecret(text: string): boolean {
  if (!text) return false;
  if (redactSecrets(text).redacted) return true;
  // A URL with a user or password in it.
  if (/[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@/i.test(text)) return true;
  // A URL query or fragment carrying a credential.
  if (/[?&#](?:token|access_token|auth|key|api_key|apikey|secret|signature|sig|x-amz-signature)=[^\s&#]{8,}/i.test(text)) return true;
  return false;
}

/**
 * The rule that answers this pending approval, or null to leave it asking. An "always ask" rule
 * for the same line wins over any "allow without asking" rule, and a rule that isn't an exact
 * structured match never applies.
 */
export function decideApprovalRule({
  requestKind,
  target,
  alwaysAsk = [],
  allowWithoutAsking = [],
}: {
  requestKind: unknown;
  target: unknown;
  alwaysAsk?: readonly unknown[];
  allowWithoutAsking?: readonly unknown[];
}): { rule: string } | null {
  const kind = typeof requestKind === "string" ? requestKind.trim() : "";
  const text = ruleTarget(target);
  if (!kind || !text || !isApprovalRequestKind(kind)) return null;
  for (const rule of alwaysAsk) if (matchesApprovalRule(rule, kind, text)) return null;
  for (const rule of allowWithoutAsking) {
    if (typeof rule !== "string" || !matchesApprovalRule(rule, kind, text)) continue;
    // A rule saved before rules were checked for credentials is never acted on: ask, as before.
    if (approvalRuleHoldsSecret(rule)) return null;
    return { rule };
  }
  return null;
}

/** Saved rules as arrays of strings, whatever the settings file holds. */
export function readRules(rules: unknown): { alwaysAsk: string[]; allowWithoutAsking: string[] } {
  const source = (rules && typeof rules === "object" ? rules : {}) as { alwaysAsk?: unknown; allowWithoutAsking?: unknown };
  const list = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
  return { alwaysAsk: list(source.alwaysAsk), allowWithoutAsking: list(source.allowWithoutAsking) };
}
