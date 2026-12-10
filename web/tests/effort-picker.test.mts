import assert from "node:assert/strict";
import { test } from "node:test";
import { effortDescriptor, effortIndex, fastSwitch, permissionIndex, PERMISSION_STEPS, selectionWithEffort, sliderHue, withOption } from "../src/lib/effortPicker.ts";
import type { ProviderModel } from "../src/lib/types.ts";

const efforts = ["low", "medium", "high", "xhigh", "max", "ultra"];
const model = (slug: string, extra: ProviderModel["capabilities"] = {}): ProviderModel => ({
  slug,
  name: slug,
  capabilities: {
    optionDescriptors: [
      { id: "reasoningEffort", label: "Reasoning", type: "select", options: efforts.map((id) => ({ id, label: id, isDefault: id === "medium" })) },
      { id: "fastMode", label: "Fast", type: "boolean" },
      ...(extra.optionDescriptors ?? []),
    ],
  },
} as ProviderModel);

test("effort resolves to the provider's own stops and default", () => {
  const descriptor = effortDescriptor(model("sol"), []);
  assert.equal(descriptor?.id, "reasoningEffort");
  assert.deepEqual(descriptor?.options.map((o) => o.id), efforts);
  assert.equal(effortIndex(descriptor), 1);
  assert.equal(effortIndex(effortDescriptor(model("sol"), [{ id: "reasoningEffort", value: "max" }])), 4);
});

test("a model without a real effort choice has no effort control", () => {
  const plain = { slug: "plain", name: "plain", capabilities: { optionDescriptors: [{ id: "effort", label: "Effort", type: "select", options: [{ id: "only", label: "Only" }] }] } } as ProviderModel;
  assert.equal(effortDescriptor(plain, []), null);
  assert.equal(effortIndex(null), -1);
});

test("one click picks the model at the clicked effort and keeps shared options", () => {
  const previous = { instanceId: "codex", model: "sol", options: [{ id: "fastMode", value: true }, { id: "reasoningEffort", value: "low" }] };
  const picked = selectionWithEffort("codex", model("astra"), previous, "high");
  assert.equal(picked.model, "astra");
  assert.deepEqual(picked.options, [{ id: "fastMode", value: true }, { id: "reasoningEffort", value: "high" }]);
});

test("a plain click carries the effort within a provider but not across providers", () => {
  const previous = { instanceId: "codex", model: "sol", options: [{ id: "reasoningEffort", value: "max" }] };
  assert.deepEqual(selectionWithEffort("codex", model("astra"), previous, null).options, [{ id: "reasoningEffort", value: "max" }]);
  assert.deepEqual(selectionWithEffort("claude", model("opus"), previous, null).options, []);
});

test("an effort the model does not offer is ignored", () => {
  const picked = selectionWithEffort("codex", model("astra"), null, "ludicrous");
  assert.deepEqual(picked.options, []);
});

test("withOption replaces one option and fast mode is found", () => {
  const next = withOption({ instanceId: "codex", model: "sol", options: [{ id: "fastMode", value: false }] }, "fastMode", true);
  assert.deepEqual(next.options, [{ id: "fastMode", value: true }]);
  assert.equal(fastSwitch(model("sol"), next.options)?.on, true);
  // Codex says Fast with its service tier.
  const tiered = { slug: "luna", name: "luna", capabilities: { optionDescriptors: [{ id: "serviceTier", label: "Speed", type: "select", options: [{ id: "default", label: "Standard" }, { id: "priority", label: "Fast" }] }] } } as ProviderModel;
  assert.deepEqual(fastSwitch(tiered, [{ id: "serviceTier", value: "priority" }]), { id: "serviceTier", on: true, onValue: "priority", offValue: "default" });
  assert.equal(fastSwitch(tiered, [])?.on, false);
});

test("permissions run from least to most access", () => {
  assert.deepEqual(PERMISSION_STEPS.map((s) => s.mode), ["approval-required", "auto-accept-edits", "auto", "full-access"]);
  assert.equal(permissionIndex("auto"), 2);
  assert.equal(permissionIndex("read-only"), -1);
  assert.equal(permissionIndex(undefined), -1);
});

test("the slider warms from indigo through violet to orange, never green", () => {
  assert.equal(sliderHue(0, 6), 245);
  assert.equal(sliderHue(5, 6), 25);
  for (let i = 0; i < 6; i++) { const hue = sliderHue(i, 6); assert.ok(hue >= 245 || hue <= 25, `${i}: ${hue}`); }
});
