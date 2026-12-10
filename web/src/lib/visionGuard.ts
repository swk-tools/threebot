import { getDisplayModelName, selectionForModel } from "./modelTraits.ts";
import type { ModelSelection, Provider, ProviderModel, ProviderOptionDescriptor } from "./types.ts";

export type VisionSupport = "supported" | "unsupported" | "unknown";
export type VisionInspectionSource = "metadata" | "heuristic" | "unknown";

/**
 * Structural superset of `ProviderModel` that also reads optional T3 modality
 * and vision capability fields without requiring changes to `lib/types.ts`.
 */
export type VisionInspectableModel = Pick<ProviderModel, "slug" | "name"> & {
  shortName?: string;
  subProvider?: string;
  isDefault?: boolean;
  inputModalities?: readonly string[];
  capabilities?: {
    inputModalities?: readonly string[];
    modalities?: readonly string[];
    vision?: boolean;
    supportsVision?: boolean;
    supportsImages?: boolean;
    imageInput?: boolean;
    optionDescriptors?: ProviderOptionDescriptor[];
  };
};

export type VisionInspectableProvider = Omit<Provider, "models"> & {
  models: ReadonlyArray<VisionInspectableModel>;
};

export type AttachmentLike =
  | {
      type?: string | null;
      mimeType?: string | null;
      name?: string | null;
    }
  | {
      attachment: {
        type?: string | null;
        mimeType?: string | null;
        name?: string | null;
      };
    };

export type ModelVisionInfo = {
  support: VisionSupport;
  source: VisionInspectionSource;
  modelSlug: string;
  modelName: string;
  reason: string;
};

export type VisionAlternative = {
  instanceId: string;
  providerName: string;
  driver: string;
  model: VisionInspectableModel;
  displayName: string;
  selection: ModelSelection;
};

export type VisionGuardSwitchAction = {
  kind: "switch-model";
  label: "Switch model";
  suggestedModel: VisionAlternative | null;
};

export type VisionGuardSendAnywayAction = {
  kind: "send-anyway";
  label: "Send anyway";
};

export type VisionGuardWarning = {
  title: string;
  message: string;
  modelName: string;
  imageCount: number;
  imageNames: string[];
  source: VisionInspectionSource;
  actions: readonly [VisionGuardSwitchAction, VisionGuardSendAnywayAction];
  alternatives: VisionAlternative[];
};

export type VisionGuardResult = {
  shouldWarn: boolean;
  imageCount: number;
  imageNames: string[];
  model: ModelVisionInfo;
  warning: VisionGuardWarning | null;
};

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "heic", "heif", "tif", "tiff", "ico",
]);

const IMAGE_MODALITIES: ReadonlySet<string> = new Set([
  "image", "images", "image_url", "vision", "multimodal",
]);

const EXPLICIT_VISION_NAME = /(?:^|[\s._/-])(?:vision|vl|pixtral|llava|multimodal)(?:$|[\s._/-])/i;

const KNOWN_TEXT_ONLY_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s._/-])(?:text-only|no-vision)(?:$|[\s._/-])/i,
  /\bo1-(?:mini|preview)\b/i,
  /\bo3-mini\b/i,
  /\bgpt-3\.?5\b/i,
  /\btext-davinci\b/i,
  /\bcodex-mini\b/i,
  /\bdeepseek-(?:r1|reasoner|chat|v2(?:\.\d+)?|v3(?:\.\d+)?|coder)\b/i,
  /\bqwen[\w.-]*coder\b/i,
  /\bqwq\b/i,
  /\b(?:codestral|devstral|codellama|mixtral)\b/i,
  /\bmistral-7b\b/i,
  /\bllama-?3(?:\.[013])?(?:\b|-(?!.*vision))/i,
  /\bgemma-?2\b/i,
  /\bphi-?3-(?:mini|medium)\b/i,
];

const KNOWN_VISION_PATTERNS: readonly RegExp[] = [
  /\bclaude[\s._-]*(?:3(?:\.\d+)?|4(?:\.\d+)?|5(?:\.\d+)?|opus|sonnet|haiku|fable)\b/i,
  /\b(?:opus|sonnet|haiku|fable)[\s._-]*(?:3|4|5)\b/i,
  /\bgemini[\s._-]*(?:1\.5|2(?:\.\d+)?|3(?:\.\d+)?|4(?:\.\d+)?)\b/i,
  /\bgpt-4o\b/i,
  /\bgpt-4-turbo\b/i,
  /\bgpt-4\.[15]\b/i,
  /\bgpt-[56](?:\.\d+)?\b/i,
  /\bo1\b/i,
  /\bo3\b/i,
  /\bo4-mini\b/i,
  /\bgrok[\s._-]*(?:2-vision|3|4)\b/i,
  /\bllama-?4\b/i,
  /\bgemma-?3\b/i,
];

function unwrapAttachment(item: AttachmentLike) {
  return "attachment" in item ? item.attachment : item;
}

/** Returns true if an attachment represents an image (by type, MIME type, or file extension). */
export function isImageAttachment(item: AttachmentLike | null | undefined): boolean {
  if (!item || typeof item !== "object") return false;
  const att = unwrapAttachment(item);
  if (!att || typeof att !== "object") return false;
  if (typeof att.type === "string" && att.type.trim().toLowerCase() === "image") return true;
  if (typeof att.mimeType === "string" && att.mimeType.trim().toLowerCase().startsWith("image/")) return true;
  if (typeof att.name === "string") {
    const ext = /\.([a-z\d]{1,12})$/i.exec(att.name.trim())?.[1]?.toLowerCase();
    if (ext && IMAGE_EXTENSIONS.has(ext)) return true;
  }
  return false;
}

/** Filters a list of pending or sent attachments down to image attachments. */
export function findImageAttachments<T extends AttachmentLike>(attachments: ReadonlyArray<T> | null | undefined): T[] {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  return attachments.filter((item) => isImageAttachment(item));
}

function readModalities(model: VisionInspectableModel): string[] | null {
  const raw = model.inputModalities ?? model.capabilities?.inputModalities ?? model.capabilities?.modalities;
  if (!Array.isArray(raw)) return null;
  const cleaned = raw
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim().toLowerCase());
  return cleaned.length > 0 ? cleaned : null;
}

function readBooleanVisionCapability(model: VisionInspectableModel): boolean | null {
  const caps = model.capabilities;
  if (!caps) return null;
  for (const key of ["vision", "supportsVision", "supportsImages", "imageInput"] as const) {
    if (typeof caps[key] === "boolean") return caps[key];
  }
  return null;
}

/**
 * Inspects a selected model's metadata (`inputModalities` / capabilities) with
 * fallback name/slug heuristics to determine whether it can process image inputs.
 */
export function inspectModelVision(model: VisionInspectableModel | string | null | undefined): ModelVisionInfo {
  if (!model) {
    return {
      support: "unknown",
      source: "unknown",
      modelSlug: "",
      modelName: "The selected model",
      reason: "No model metadata available.",
    };
  }

  const normalized: VisionInspectableModel = typeof model === "string"
    ? { slug: model, name: model }
    : model;
  const modelSlug = normalized.slug.trim();
  const modelName = getDisplayModelName(normalized).trim() || modelSlug || "The selected model";

  // 1. Explicit inputModalities / modalities metadata wins over everything.
  const modalities = readModalities(normalized);
  if (modalities) {
    const hasImage = modalities.some((modality) => IMAGE_MODALITIES.has(modality));
    return hasImage
      ? { support: "supported", source: "metadata", modelSlug, modelName, reason: "Model metadata declares image input support." }
      : { support: "unsupported", source: "metadata", modelSlug, modelName, reason: `Model metadata declares text-only inputs (${modalities.join(", ")}).` };
  }

  // 2. Explicit boolean vision capability flags on provider model metadata.
  const capFlag = readBooleanVisionCapability(normalized);
  if (capFlag !== null) {
    return capFlag
      ? { support: "supported", source: "metadata", modelSlug, modelName, reason: "Model capabilities declare vision support." }
      : { support: "unsupported", source: "metadata", modelSlug, modelName, reason: "Model capabilities mark vision as unsupported." };
  }

  // 3. Fallback heuristics on slug + display name.
  const probe = `${modelSlug} ${normalized.name}`;
  if (EXPLICIT_VISION_NAME.test(probe)) {
    return { support: "supported", source: "heuristic", modelSlug, modelName, reason: "Model name indicates vision support." };
  }
  if (KNOWN_TEXT_ONLY_PATTERNS.some((pattern) => pattern.test(probe))) {
    return { support: "unsupported", source: "heuristic", modelSlug, modelName, reason: "Model matches a known text-only family." };
  }
  if (KNOWN_VISION_PATTERNS.some((pattern) => pattern.test(probe))) {
    return { support: "supported", source: "heuristic", modelSlug, modelName, reason: "Model matches a known vision-capable family." };
  }

  return {
    support: "unknown",
    source: "unknown",
    modelSlug,
    modelName,
    reason: "Model vision capability could not be determined.",
  };
}

/**
 * Returns enabled vision-capable alternative models so the user can switch in one click.
 * Prioritizes models from the current provider instance and default models first.
 */
export function findVisionAlternatives(
  providers: ReadonlyArray<VisionInspectableProvider> | null | undefined,
  currentSelection?: ModelSelection | null,
): VisionAlternative[] {
  if (!Array.isArray(providers) || providers.length === 0) return [];
  const candidates: Array<{ alt: VisionAlternative; sameProvider: boolean; isDefault: boolean; order: number }> = [];
  let order = 0;

  for (const provider of providers) {
    if (!provider.enabled) continue;
    for (const model of provider.models) {
      if (currentSelection && currentSelection.instanceId === provider.instanceId && currentSelection.model === model.slug) {
        continue;
      }
      if (inspectModelVision(model).support !== "supported") continue;
      candidates.push({
        alt: {
          instanceId: provider.instanceId,
          providerName: provider.displayName,
          driver: provider.driver,
          model,
          displayName: getDisplayModelName(model),
          selection: selectionForModel(provider.instanceId, model, model.slug, currentSelection?.options),
        },
        sameProvider: currentSelection?.instanceId === provider.instanceId,
        isDefault: model.isDefault === true,
        order: order++,
      });
    }
  }

  return candidates
    .sort((a, b) =>
      Number(b.sameProvider) - Number(a.sameProvider)
      || Number(b.isDefault) - Number(a.isDefault)
      || a.order - b.order,
    )
    .map((entry) => entry.alt);
}

export type EvaluateVisionGuardInput = {
  /** Active model selection (used to resolve metadata from `providers` if `model` is omitted). */
  selection?: ModelSelection | null;
  /** Directly supplied model metadata, if already resolved. */
  model?: VisionInspectableModel | null;
  /** Configured T3 providers, used for metadata lookup and suggesting vision alternatives. */
  providers?: ReadonlyArray<VisionInspectableProvider> | null;
  /** Pending attachments about to be sent. */
  attachments: ReadonlyArray<AttachmentLike> | null | undefined;
  /** When true, also warns if the model's vision capability is unknown (default false). */
  warnOnUnknown?: boolean;
};

/**
 * Evaluates whether sending `attachments` to the selected model should pause with
 * a blind-model warning offering "Switch model" and "Send anyway".
 */
export function evaluateVisionGuard(input: EvaluateVisionGuardInput): VisionGuardResult {
  const images = findImageAttachments(input.attachments);
  const imageNames = images.map((item) => {
    const name = unwrapAttachment(item).name;
    return typeof name === "string" && name.trim() ? name.trim() : "Image";
  });

  let resolvedModel: VisionInspectableModel | string | null = input.model ?? null;
  if (!resolvedModel && input.selection) {
    const provider = input.providers?.find((p) => p.instanceId === input.selection?.instanceId);
    resolvedModel = provider?.models.find((m) => m.slug === input.selection?.model) ?? input.selection.model;
  }

  const vision = inspectModelVision(resolvedModel);

  if (images.length === 0) {
    return {
      shouldWarn: false,
      imageCount: 0,
      imageNames: [],
      model: vision,
      warning: null,
    };
  }

  const blocked = vision.support === "unsupported" || (input.warnOnUnknown === true && vision.support === "unknown");
  if (!blocked) {
    return {
      shouldWarn: false,
      imageCount: images.length,
      imageNames,
      model: vision,
      warning: null,
    };
  }

  const alternatives = findVisionAlternatives(input.providers, input.selection);
  const suggestedModel = alternatives[0] ?? null;
  const noun = images.length === 1 ? "an image" : `${images.length} images`;
  const pronoun = images.length === 1 ? "it" : "them";

  const warning: VisionGuardWarning = {
    title: `${vision.modelName} can't view images`,
    message: vision.support === "unsupported"
      ? `You attached ${noun}, but ${vision.modelName} is text-only and won't be able to see ${pronoun}.`
      : `You attached ${noun}, and it's unclear whether ${vision.modelName} supports image inputs.`,
    modelName: vision.modelName,
    imageCount: images.length,
    imageNames,
    source: vision.source,
    actions: [
      { kind: "switch-model", label: "Switch model", suggestedModel },
      { kind: "send-anyway", label: "Send anyway" },
    ],
    alternatives,
  };

  return {
    shouldWarn: true,
    imageCount: images.length,
    imageNames,
    model: vision,
    warning,
  };
}
