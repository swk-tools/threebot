// A routine's advanced run options, shared by the gateway (which checks them) and the app (which edits them):
//
// - Fallback models: when the routine's model is out of quota or down, T3 tries these in order. Up to 6
//   models from up to 3 provider families, never the routine's own model twice.
// - Gate script: a shell script T3 runs before waking the model. Exit 1 skips the run at 0 tokens; exit 0
//   wakes the model. Anything else (a crash, a timeout) wakes it too, so a broken gate never hides work.
//   `T3_GATE_STATE_FILE` names a file the script may keep between runs (say, the last commit it saw).

export const MAX_FALLBACK_MODELS = 6;
export const MAX_FALLBACK_FAMILIES = 3;
export const MAX_GATE_SCRIPT_BYTES = 16 * 1024;
export const MIN_GATE_TIMEOUT_SECONDS = 1;
export const MAX_GATE_TIMEOUT_SECONDS = 600;
export const DEFAULT_GATE_TIMEOUT_SECONDS = 30;
export const GATE_STATE_ENV = "T3_GATE_STATE_FILE";
/** The exit code that means "nothing changed, skip this run". */
export const GATE_SKIP_EXIT_CODE = 1;

export type RoutineModelRef = { instanceId: string; model: string };
export type RoutineProviderRef = { instanceId: string; driver?: string };

export type RoutineAdvanced = {
  fallbackModels: RoutineModelRef[];
  gateScript: string | null;
  gateTimeoutSeconds: number;
};

export type RoutineAdvancedCheck = { value: RoutineAdvanced; errors: string[] };

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const cleanId = (value: unknown) => typeof value === "string" ? value.trim().slice(0, 200) : "";
const keyOf = (ref: RoutineModelRef) => `${ref.instanceId}\u0000${ref.model}`;

/** A model's provider family: its provider's driver (two Codex accounts are one family), else its instance. */
export function providerFamily(ref: RoutineModelRef, providers: readonly RoutineProviderRef[] = []): string {
  const provider = providers.find((candidate) => candidate.instanceId === ref.instanceId);
  return provider?.driver?.trim() || ref.instanceId;
}

/**
 * The fallback list as T3 should store it: blanks dropped, duplicates (and the routine's own model)
 * removed, order kept. Errors say what the user must change; the value is still the cleaned list.
 */
export function normalizeFallbackModels(
  raw: unknown,
  context: { primary?: RoutineModelRef | null; providers?: readonly RoutineProviderRef[] } = {},
): { value: RoutineModelRef[]; errors: string[] } {
  const errors: string[] = [];
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) return { value: [], errors: ["Fallback models must be a list."] };
  const seen = new Set<string>(context.primary ? [keyOf(context.primary)] : []);
  const value: RoutineModelRef[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!isRecord(entry)) { errors.push("Each fallback model needs a provider and a model."); continue; }
    const ref = { instanceId: cleanId(entry.instanceId), model: cleanId(entry.model) };
    if (!ref.instanceId || !ref.model) { errors.push("Each fallback model needs a provider and a model."); continue; }
    if (seen.has(keyOf(ref))) continue;
    seen.add(keyOf(ref));
    value.push(ref);
  }
  if (value.length > MAX_FALLBACK_MODELS) errors.push(`Choose up to ${MAX_FALLBACK_MODELS} fallback models.`);
  const families = new Set(value.map((ref) => providerFamily(ref, context.providers)));
  if (families.size > MAX_FALLBACK_FAMILIES) errors.push(`Fallback models can come from up to ${MAX_FALLBACK_FAMILIES} providers.`);
  return { value, errors };
}

/** A gate script and its time limit, checked. An empty script means "no gate". */
export function normalizeGate(rawScript: unknown, rawTimeout: unknown): { gateScript: string | null; gateTimeoutSeconds: number; errors: string[] } {
  const errors: string[] = [];
  let gateScript: string | null = null;
  if (rawScript !== undefined && rawScript !== null) {
    if (typeof rawScript !== "string") errors.push("The gate script must be text.");
    else {
      const script = rawScript.replace(/\r\n/g, "\n");
      if (script.includes("\u0000")) errors.push("The gate script can't contain a NUL character.");
      if (new TextEncoder().encode(script).byteLength > MAX_GATE_SCRIPT_BYTES) errors.push(`Keep the gate script under ${MAX_GATE_SCRIPT_BYTES / 1024} KB.`);
      gateScript = script.trim() ? script : null;
    }
  }
  let gateTimeoutSeconds = DEFAULT_GATE_TIMEOUT_SECONDS;
  if (rawTimeout !== undefined && rawTimeout !== null && rawTimeout !== "") {
    const seconds = typeof rawTimeout === "number" ? rawTimeout : Number(rawTimeout);
    if (!Number.isInteger(seconds) || seconds < MIN_GATE_TIMEOUT_SECONDS || seconds > MAX_GATE_TIMEOUT_SECONDS) {
      errors.push(`The gate time limit is a whole number of seconds from ${MIN_GATE_TIMEOUT_SECONDS} to ${MAX_GATE_TIMEOUT_SECONDS}.`);
    } else gateTimeoutSeconds = seconds;
  }
  return { gateScript, gateTimeoutSeconds, errors };
}

/** Every advanced field, checked together. */
export function normalizeRoutineAdvanced(
  raw: unknown,
  context: { primary?: RoutineModelRef | null; providers?: readonly RoutineProviderRef[] } = {},
): RoutineAdvancedCheck {
  const source = isRecord(raw) ? raw : {};
  const fallback = normalizeFallbackModels(source.fallbackModels, context);
  const gate = normalizeGate(source.gateScript, source.gateTimeoutSeconds);
  return {
    value: { fallbackModels: fallback.value, gateScript: gate.gateScript, gateTimeoutSeconds: gate.gateTimeoutSeconds },
    errors: [...fallback.errors, ...gate.errors],
  };
}

/** What a gate's exit means for the run. A gate that crashed or ran out of time fails open. */
export function gateDecision(result: { exitCode: number | null; timedOut?: boolean }): "skip" | "run" {
  if (result.timedOut) return "run";
  return result.exitCode === GATE_SKIP_EXIT_CODE ? "skip" : "run";
}

/** A ready-to-edit example: skip the run unless the repository has a new commit since the last one. */
export const GATE_SCRIPT_EXAMPLE = `#!/bin/sh
# Exit 1 to skip this run (0 tokens). Exit 0 to wake the model.
# $${GATE_STATE_ENV} is a file this script keeps between runs.
head=$(git rev-parse HEAD 2>/dev/null) || exit 0
last=$(cat "$${GATE_STATE_ENV}" 2>/dev/null)
[ "$head" = "$last" ] && exit 1
printf '%s' "$head" > "$${GATE_STATE_ENV}"
exit 0
`;
