import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateVisionGuard,
  findImageAttachments,
  findVisionAlternatives,
  inspectModelVision,
  isImageAttachment,
  type VisionInspectableProvider,
} from "../src/lib/visionGuard.ts";

const PROVIDERS: VisionInspectableProvider[] = [
  {
    instanceId: "p-deepseek",
    driver: "openai",
    displayName: "DeepSeek",
    enabled: true,
    status: "ready",
    models: [
      { slug: "deepseek-r1", name: "DeepSeek R1", capabilities: { inputModalities: ["text"] } },
      { slug: "deepseek-vl2", name: "DeepSeek VL2", inputModalities: ["text", "image"] },
    ],
  },
  {
    instanceId: "p-anthropic",
    driver: "claudeAgent",
    displayName: "Claude",
    enabled: true,
    status: "ready",
    models: [
      { slug: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", isDefault: true },
    ],
  },
  {
    instanceId: "p-disabled",
    driver: "codex",
    displayName: "Disabled",
    enabled: false,
    status: "disabled",
    models: [
      { slug: "gpt-4o", name: "GPT-4o", inputModalities: ["text", "image"], isDefault: true },
    ],
  },
];

test("isImageAttachment and findImageAttachments detect images by type, MIME, extension, and wrapped pending items", () => {
  assert.equal(isImageAttachment({ type: "image", name: "clip" }), true);
  assert.equal(isImageAttachment({ type: "file", mimeType: "IMAGE/PNG", name: "shot" }), true);
  assert.equal(isImageAttachment({ type: "file", mimeType: "application/octet-stream", name: "diagram.webp" }), true);
  assert.equal(isImageAttachment({ attachment: { type: "file", mimeType: "image/jpeg", name: "photo.jpg" } }), true);

  assert.equal(isImageAttachment({ type: "file", mimeType: "application/pdf", name: "spec.pdf" }), false);
  assert.equal(isImageAttachment({ type: "file", mimeType: "text/csv", name: "data.csv" }), false);
  assert.equal(isImageAttachment(null), false);

  const images = findImageAttachments([
    { type: "file", mimeType: "text/plain", name: "notes.txt" },
    { type: "image", mimeType: "image/png", name: "bug.png" },
    { attachment: { type: "file", name: "mockup.heic" } },
  ]);
  assert.equal(images.length, 2);
});

test("inspectModelVision prioritizes explicit inputModalities and boolean capabilities over heuristics", () => {
  // Explicit metadata overrides heuristics in both directions
  const overriddenVision = inspectModelVision({
    slug: "deepseek-r1",
    name: "DeepSeek R1 Multimodal",
    inputModalities: ["text", "image"],
  });
  assert.equal(overriddenVision.support, "supported");
  assert.equal(overriddenVision.source, "metadata");

  const overriddenBlind = inspectModelVision({
    slug: "claude-opus-5-5",
    name: "Claude Opus 5.5 Text Profile",
    capabilities: { inputModalities: ["text"] },
  });
  assert.equal(overriddenBlind.support, "unsupported");
  assert.equal(overriddenBlind.source, "metadata");

  const capFalse = inspectModelVision({
    slug: "custom-model",
    name: "Custom Model",
    capabilities: { vision: false },
  });
  assert.equal(capFalse.support, "unsupported");
  assert.equal(capFalse.source, "metadata");

  const capTrue = inspectModelVision({
    slug: "custom-model",
    name: "Custom Model",
    capabilities: { supportsImages: true },
  });
  assert.equal(capTrue.support, "supported");
  assert.equal(capTrue.source, "metadata");
});

test("inspectModelVision falls back cleanly to heuristics for text-only, vision, and unknown models", () => {
  assert.equal(inspectModelVision({ slug: "deepseek-r1", name: "DeepSeek R1" }).support, "unsupported");
  assert.equal(inspectModelVision({ slug: "o3-mini", name: "o3-mini" }).support, "unsupported");
  assert.equal(inspectModelVision({ slug: "qwen2.5-coder-32b", name: "Qwen2.5 Coder" }).support, "unsupported");
  assert.equal(inspectModelVision({ slug: "codestral-latest", name: "Codestral" }).support, "unsupported");
  assert.equal(inspectModelVision({ slug: "llama-3.3-70b", name: "Llama 3.3 70B" }).support, "unsupported");

  assert.equal(inspectModelVision({ slug: "claude-opus-5-5", name: "Claude Opus 5.5" }).support, "supported");
  assert.equal(inspectModelVision({ slug: "gemini-4-neon", name: "Gemini 4 Neon" }).support, "supported");
  assert.equal(inspectModelVision({ slug: "gpt-4o", name: "GPT-4o" }).support, "supported");
  assert.equal(inspectModelVision({ slug: "qwen2.5-vl-72b", name: "Qwen2.5 VL" }).support, "supported");
  assert.equal(inspectModelVision({ slug: "llama-3.2-11b-vision", name: "Llama 3.2 Vision" }).support, "supported");

  const mystery = inspectModelVision({ slug: "acme-internal-x1", name: "Acme X1" });
  assert.equal(mystery.support, "unknown");
  assert.equal(mystery.source, "unknown");
});

test("evaluateVisionGuard warns before sending images to text-only models and offers Switch model or Send anyway", () => {
  const result = evaluateVisionGuard({
    selection: { instanceId: "p-deepseek", model: "deepseek-r1" },
    providers: PROVIDERS,
    attachments: [
      { type: "image", mimeType: "image/png", name: "error-screen.png" },
      { type: "file", mimeType: "text/plain", name: "trace.log" },
    ],
  });

  assert.equal(result.shouldWarn, true);
  assert.equal(result.imageCount, 1);
  assert.deepEqual(result.imageNames, ["error-screen.png"]);
  assert.ok(result.warning);
  assert.equal(result.warning.title, "DeepSeek R1 can't view images");
  assert.match(result.warning.message, /text-only/);
  assert.equal(result.warning.actions[0].kind, "switch-model");
  assert.equal(result.warning.actions[0].label, "Switch model");
  assert.equal(result.warning.actions[0].suggestedModel?.model.slug, "deepseek-vl2", "prefers same-provider vision model first");
  assert.equal(result.warning.actions[1].kind, "send-anyway");
  assert.equal(result.warning.actions[1].label, "Send anyway");

  // Disabled provider models are never suggested.
  assert.ok(!result.warning.alternatives.some((alt) => alt.instanceId === "p-disabled"));
  assert.deepEqual(result.warning.alternatives.map((alt) => alt.model.slug), ["deepseek-vl2", "claude-sonnet-4-5"]);
});

test("evaluateVisionGuard stays silent for non-image attachments, vision-capable models, and unknown models by default", () => {
  const textOnlyAttachment = evaluateVisionGuard({
    selection: { instanceId: "p-deepseek", model: "deepseek-r1" },
    providers: PROVIDERS,
    attachments: [{ type: "file", mimeType: "application/pdf", name: "report.pdf" }],
  });
  assert.equal(textOnlyAttachment.shouldWarn, false);
  assert.equal(textOnlyAttachment.warning, null);

  const visionModel = evaluateVisionGuard({
    selection: { instanceId: "p-anthropic", model: "claude-sonnet-4-5" },
    providers: PROVIDERS,
    attachments: [{ type: "image", mimeType: "image/png", name: "ui.png" }],
  });
  assert.equal(visionModel.shouldWarn, false);
  assert.equal(visionModel.imageCount, 1);
  assert.equal(visionModel.warning, null);

  const unknownDefault = evaluateVisionGuard({
    model: { slug: "internal-beta", name: "Internal Beta" },
    attachments: [{ type: "image", name: "shot.png" }],
  });
  assert.equal(unknownDefault.shouldWarn, false);

  const unknownStrict = evaluateVisionGuard({
    model: { slug: "internal-beta", name: "Internal Beta" },
    attachments: [{ type: "image", name: "shot.png" }],
    warnOnUnknown: true,
  });
  assert.equal(unknownStrict.shouldWarn, true);
  assert.match(unknownStrict.warning?.message ?? "", /unclear whether Internal Beta supports image inputs/);

  assert.equal(findVisionAlternatives(PROVIDERS, { instanceId: "p-anthropic", model: "claude-sonnet-4-5" }).length, 1);
});
