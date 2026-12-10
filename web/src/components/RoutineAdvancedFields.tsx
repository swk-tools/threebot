// A routine's advanced options: fallback models (tried in order when the routine's model is out of quota)
// and a zero-token gate script (exit 1 skips the run without waking a model). Checked with the same rules
// the gateway uses (shared/routine-advanced.mts). Each part hides when T3 says it doesn't have it.
import { useId } from "react";
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import {
  DEFAULT_GATE_TIMEOUT_SECONDS, GATE_SCRIPT_EXAMPLE, GATE_SKIP_EXIT_CODE, GATE_STATE_ENV, MAX_FALLBACK_FAMILIES, MAX_FALLBACK_MODELS,
  MAX_GATE_TIMEOUT_SECONDS, MIN_GATE_TIMEOUT_SECONDS, normalizeRoutineAdvanced,
  type RoutineAdvanced, type RoutineModelRef,
} from "../../../shared/routine-advanced.mts";
import type { Provider } from "../lib/types";
import { useT3Features } from "../lib/t3Extensions";

export type { RoutineAdvanced } from "../../../shared/routine-advanced.mts";
export const EMPTY_ROUTINE_ADVANCED: RoutineAdvanced = { fallbackModels: [], gateScript: null, gateTimeoutSeconds: DEFAULT_GATE_TIMEOUT_SECONDS };

/** The checked value and what's wrong with it, for the form's Save button. */
export function checkRoutineAdvanced(value: RoutineAdvanced, providers: readonly Provider[], primary: RoutineModelRef | null) {
  return normalizeRoutineAdvanced(value, { primary, providers: providers.map((provider) => ({ instanceId: provider.instanceId, driver: provider.driver })) });
}

export function RoutineAdvancedFields({ value, onChange, providers, primary }: {
  value: RoutineAdvanced;
  onChange: (next: RoutineAdvanced) => void;
  providers: readonly Provider[];
  primary: RoutineModelRef | null;
}) {
  const { features } = useT3Features();
  const id = useId();
  const { errors } = checkRoutineAdvanced(value, providers, primary);
  const showFallbacks = features.routineFallbackModels === "supported" || value.fallbackModels.length > 0;
  const showGate = features.routineGateScript === "supported" || Boolean(value.gateScript);
  const usable = providers.filter((provider) => provider.enabled && provider.models.length);
  const setModels = (fallbackModels: RoutineModelRef[]) => onChange({ ...value, fallbackModels });
  const move = (index: number, by: number) => {
    const next = [...value.fallbackModels];
    const [item] = next.splice(index, 1);
    next.splice(Math.max(0, Math.min(next.length, index + by)), 0, item);
    setModels(next);
  };
  const keyOf = (ref: RoutineModelRef) => `${ref.instanceId}\u0000${ref.model}`;
  if (!showFallbacks && !showGate) return null;

  return (
    <div className="space-y-4" data-routine-advanced>
      {showFallbacks && (
        <fieldset className="space-y-2">
          <legend className="text-[13px] font-medium">Fallback models</legend>
          <p className="text-[12px] text-muted">If the routine's model is out of quota or down, these are tried in order. Up to {MAX_FALLBACK_MODELS} models from up to {MAX_FALLBACK_FAMILIES} providers.</p>
          {value.fallbackModels.map((ref, index) => (
            <div key={`${keyOf(ref)}-${index}`} className="flex items-center gap-1">
              <select aria-label={`Fallback ${index + 1}`} value={keyOf(ref)} className="min-w-0 flex-1 rounded-lg border border-line bg-transparent px-2 py-1 text-[13px]"
                onChange={(event) => {
                  const [instanceId, model] = event.target.value.split("\u0000");
                  setModels(value.fallbackModels.map((item, i) => i === index ? { instanceId, model } : item));
                }}>
                {!usable.some((provider) => provider.instanceId === ref.instanceId && provider.models.some((model) => model.slug === ref.model)) && <option value={keyOf(ref)}>{ref.model}</option>}
                {usable.map((provider) => (
                  <optgroup key={provider.instanceId} label={provider.displayName}>
                    {provider.models.map((model) => <option key={model.slug} value={keyOf({ instanceId: provider.instanceId, model: model.slug })}>{model.name}</option>)}
                  </optgroup>
                ))}
              </select>
              <button type="button" aria-label="Move up" disabled={index === 0} onClick={() => move(index, -1)} className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover disabled:opacity-30"><ArrowUp size={13} aria-hidden="true" /></button>
              <button type="button" aria-label="Move down" disabled={index === value.fallbackModels.length - 1} onClick={() => move(index, 1)} className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover disabled:opacity-30"><ArrowDown size={13} aria-hidden="true" /></button>
              <button type="button" aria-label="Remove" onClick={() => setModels(value.fallbackModels.filter((_, i) => i !== index))} className="grid size-7 place-items-center rounded-md text-muted hover:bg-hover"><X size={13} aria-hidden="true" /></button>
            </div>
          ))}
          {value.fallbackModels.length < MAX_FALLBACK_MODELS && usable.length > 0 && (
            <button type="button" className="inline-flex items-center gap-1 text-[13px] text-muted hover:text-fg"
              onClick={() => {
                const taken = new Set([...value.fallbackModels, ...(primary ? [primary] : [])].map(keyOf));
                const free = usable.flatMap((provider) => provider.models.map((model) => ({ instanceId: provider.instanceId, model: model.slug }))).find((ref) => !taken.has(keyOf(ref)));
                if (free) setModels([...value.fallbackModels, free]);
              }}>
              <Plus size={13} aria-hidden="true" />Add a fallback model
            </button>
          )}
        </fieldset>
      )}

      {showGate && (
        <fieldset className="space-y-2">
          <legend className="text-[13px] font-medium">Gate script</legend>
          <p className="text-[12px] text-muted" id={`${id}-gate-help`}>
            Runs before the routine wakes a model. Exit {GATE_SKIP_EXIT_CODE} to skip the run at 0 tokens when nothing changed; exit 0 to run.
            Any other exit, or running out of time, runs the routine anyway. <code>${GATE_STATE_ENV}</code> names a file the script can keep between runs.
          </p>
          <textarea aria-label="Gate script" aria-describedby={`${id}-gate-help`} rows={6} spellCheck={false} value={value.gateScript ?? ""} placeholder="#!/bin/sh"
            onChange={(event) => onChange({ ...value, gateScript: event.target.value || null })}
            className="w-full rounded-xl border border-line bg-transparent px-3 py-2 font-mono text-[12px] outline-none focus:border-line-strong" />
          <div className="flex flex-wrap items-center gap-3">
            {!value.gateScript && <button type="button" className="text-[12.5px] underline" onClick={() => onChange({ ...value, gateScript: GATE_SCRIPT_EXAMPLE })}>Use an example (skip unless there's a new commit)</button>}
            <label className="flex items-center gap-2 text-[12.5px] text-muted">
              Time limit
              <input type="number" min={MIN_GATE_TIMEOUT_SECONDS} max={MAX_GATE_TIMEOUT_SECONDS} step={1} value={value.gateTimeoutSeconds}
                onChange={(event) => onChange({ ...value, gateTimeoutSeconds: Number(event.target.value) })}
                className="w-20 rounded-lg border border-line bg-transparent px-2 py-1 text-[13px]" />
              seconds
            </label>
          </div>
        </fieldset>
      )}

      {errors.length > 0 && <ul className="space-y-1 text-[12.5px] text-danger" role="alert">{errors.map((error) => <li key={error}>{error}</li>)}</ul>}
    </div>
  );
}
