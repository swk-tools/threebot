// The composer's one-click model picker: which option is a model's effort, the selection a click on an
// effort bar makes, and the permission steps the permissions slider moves between.
import { getSelectedTraits, REASONING_SELECT_DESCRIPTOR_IDS, selectionForModel, type BooleanDescriptor, type SelectDescriptor } from "./modelTraits.ts";
import type { ModelSelection, ProviderModel, ProviderOptionSelection } from "./types";

/** The model's effort option (the first reasoning select with a real choice), with its current value resolved. */
export function effortDescriptor(model: ProviderModel | null | undefined, options?: ReadonlyArray<ProviderOptionSelection> | null): SelectDescriptor | null {
  const { selectDescriptors } = getSelectedTraits(model, options);
  return selectDescriptors.find((d) => REASONING_SELECT_DESCRIPTOR_IDS.has(d.id) && d.options.length > 1) ?? null;
}

export type FastSwitch = { id: string; on: boolean; onValue: string | boolean; offValue: string | boolean; description?: string };

/** The model's Fast switch, when it has one: a `fastMode` flag, or Codex's `serviceTier` with a Fast tier. */
export function fastSwitch(model: ProviderModel | null | undefined, options?: ReadonlyArray<ProviderOptionSelection> | null): FastSwitch | null {
  const { booleanDescriptors, selectDescriptors } = getSelectedTraits(model, options);
  const flag: BooleanDescriptor | undefined = booleanDescriptors.find((d) => d.id === "fastMode");
  if (flag) return { id: flag.id, on: flag.currentValue === true, onValue: true, offValue: false, description: flag.description };
  const tier = selectDescriptors.find((d) => d.id === "serviceTier");
  const fast = tier?.options.find((o) => o.label === "Fast");
  const standard = tier?.options.find((o) => o.id === "default") ?? tier?.options.find((o) => o.isDefault);
  if (!tier || !fast || !standard) return null;
  return { id: tier.id, on: (tier.currentValue ?? standard.id) !== standard.id, onValue: fast.id, offValue: standard.id };
}

/** Index of the effort the descriptor resolves to, or -1. */
export function effortIndex(descriptor: SelectDescriptor | null): number {
  if (!descriptor) return -1;
  const current = descriptor.currentValue ?? descriptor.options.find((o) => o.isDefault)?.id;
  return descriptor.options.findIndex((o) => o.id === current);
}

/**
 * The selection for picking `model` straight at one effort. Options the model shares with the
 * current selection carry over (as a plain pick does); the effort is then set to `effortId`.
 */
export function selectionWithEffort(
  instanceId: string,
  model: ProviderModel,
  previous: ModelSelection | null | undefined,
  effortId: string | null,
): ModelSelection {
  const carried = previous?.instanceId === instanceId ? previous.options : undefined;
  const base = selectionForModel(instanceId, model, model.slug, carried);
  const descriptor = effortDescriptor(model, base.options);
  if (!descriptor || effortId === null || !descriptor.options.some((o) => o.id === effortId)) return base;
  return { ...base, options: [...(base.options ?? []).filter((o) => o.id !== descriptor.id), { id: descriptor.id, value: effortId }] };
}

/** The same selection with one option replaced (or added). */
export function withOption(selection: ModelSelection, id: string, value: string | boolean): ModelSelection {
  return { ...selection, options: [...(selection.options ?? []).filter((o) => o.id !== id), { id, value }] };
}

export type PermissionMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access";

/** Least to most access: the order the permissions slider runs in. */
export const PERMISSION_STEPS: ReadonlyArray<{ mode: PermissionMode; label: string; description: string }> = [
  { mode: "approval-required", label: "Supervised", description: "Ask before commands and file changes." },
  { mode: "auto-accept-edits", label: "Auto-accept edits", description: "Allow file edits. Ask before other actions." },
  { mode: "auto", label: "Auto", description: "Supported providers approve routine actions; others still ask." },
  { mode: "full-access", label: "Full access", description: "Allow commands and edits without prompts." },
];

export function permissionIndex(mode: string | null | undefined): number {
  return PERMISSION_STEPS.findIndex((step) => step.mode === mode);
}

/** A hue from indigo (least) through violet to orange (most) for a slider at `index` of `count` stops. */
export function sliderHue(index: number, count: number): number {
  if (count <= 1 || index < 0) return 245;
  return Math.round(245 + (140 * index) / (count - 1)) % 360;
}
