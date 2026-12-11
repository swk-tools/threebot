// The model selector in a Bot's details: pick a model and its effort in one click (hover a model, click an
// effort bar), set effort on a slider, and toggle Fast, with every other option under "All options".
import clsx from "clsx";
import { ChevronRight, Search, SlidersHorizontal, Star, Zap } from "lucide-react";
import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { effortDescriptor, effortIndex, fastSwitch, selectionWithEffort, sliderHue, withOption } from "../lib/effortPicker";
import { getDisplayModelName, getTriggerDisplayModelName } from "../lib/modelTraits";
import type { ModelSelection, Provider, ProviderModel } from "../lib/types";
import { useMobileChat } from "../lib/useMobileChat";
import { useApp } from "../store";
import { listModelItems, ModelLabel, ModelPicker, readFavoriteKeys, writeFavoriteKeys } from "./ModelPicker";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

export function QuickModelPicker({ value, onModel }: {
  value: ModelSelection | null;
  onModel: (selection: ModelSelection) => void;
}) {
  const providers = useApp((s) => s.providers);
  const mobile = useMobileChat();
  const [open, setOpen] = useState(false);
  // Closing returns focus to the trigger, so keyboard users don't land on the page.
  const opener = useRef<HTMLButtonElement | null>(null);
  const close = () => { setOpen(false); opener.current?.focus({ preventScroll: true }); };

  useEffect(() => {
    if (!open) return;
    // The "All options" sheet on top handles its own Escape.
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !document.querySelector("[data-bot-modal]")) { event.stopPropagation(); close(); } };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [open]);

  return (
    <div className="relative w-full min-w-0">
      <button ref={opener} type="button" className="model-trigger" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((current) => !current)}>
        <ModelLabel value={value} />
        <ChevronRight size={15} className="go" />
      </button>
      {open && <>
        <div className="fixed inset-0 z-40" onClick={close} />
        <ModelPopover providers={providers} value={value} onModel={onModel} onClose={close} mobile={mobile} />
      </>}
    </div>
  );
}

function ModelPopover({ providers, value, onModel, onClose, mobile }: {
  providers: Provider[];
  value: ModelSelection | null;
  onModel: (selection: ModelSelection) => void;
  onClose: () => void;
  mobile: boolean;
}) {
  const preferences = useApp((s) => s.providerModelPreferences);
  const [activeTab, setActiveTab] = useState<string>(value?.instanceId ?? providers[0]?.instanceId ?? "favorites");
  const [query, setQuery] = useState("");
  const [favorites, setFavorites] = useState<Set<string>>(() => readFavoriteKeys());
  const search = useRef<HTMLInputElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  // The details scroll; bring the whole popover into view (on a phone it opens near the bottom).
  useEffect(() => {
    if (!mobile) search.current?.focus({ preventScroll: true });
    popover.current?.scrollIntoView({ block: "nearest" });
  }, [mobile]);

  const items = listModelItems(providers, preferences, activeTab, query, favorites);
  const currentProvider = providers.find((p) => p.instanceId === value?.instanceId);
  const currentModel = currentProvider?.models.find((m) => m.slug === value?.model);
  const effort = effortDescriptor(currentModel, value?.options);
  const fast = fastSwitch(currentModel, value?.options);

  const toggleFavorite = (key: string) => setFavorites((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    writeFavoriteKeys(next);
    return next;
  });
  const pick = (instanceId: string, model: ProviderModel, effortId: string | null) => {
    const selected = instanceId === value?.instanceId && model.slug === value?.model;
    const next = selected && effortId === null ? null : selectionWithEffort(instanceId, model, value, effortId);
    if (next) onModel(next);
    onClose();
  };

  const tabs = [{ id: "favorites", label: "Favorites", icon: <Star size={15} className={activeTab === "favorites" ? "fill-current" : ""} /> }, ...providers.map((p) => ({
    id: p.instanceId,
    label: p.displayName,
    icon: <ProviderInstanceIcon driver={p.driver} displayName={p.displayName} className="size-4" iconClassName="size-4" />,
  }))];

  return (
    <div
      ref={popover}
      role="dialog"
      aria-label="Model and effort"
      className="pop-in absolute inset-x-0 top-full z-50 mt-2 flex scroll-mb-4 max-h-[min(560px,70vh)] flex-col overflow-hidden rounded-2xl border border-line bg-elevated shadow-[var(--shadow-pop)]"
    >
      <label className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-3">
      <Search size={14} aria-hidden="true" className="shrink-0 text-muted" />
      <input
        ref={search}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search models…"
        aria-label="Search models"
        className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-faint"
      />
      </label>
      <div className="flex shrink-0 items-center gap-1 overflow-x-auto px-2 pt-2" role="tablist" aria-label="Providers">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            title={tab.label}
            aria-label={tab.label}
            onClick={() => setActiveTab(tab.id)}
            className={clsx("flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors", activeTab === tab.id ? "bg-[var(--pill)] text-[var(--pill-fg)]" : "text-muted hover:bg-hover hover:text-fg")}
          >
            {tab.icon}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5" role="radiogroup" aria-label="Models">
        {items.map((item) => {
          const key = `${item.instanceId}:${item.model.slug}`;
          return (
            <ModelRow
              key={key}
              model={item.model}
              icon={activeTab === "favorites" ? <ProviderInstanceIcon driver={item.driver} displayName={item.displayName} className="size-4 shrink-0 text-muted" iconClassName="size-4" /> : null}
              selected={item.instanceId === value?.instanceId && item.model.slug === value?.model}
              effortSelection={selectionWithEffort(item.instanceId, item.model, value, null)}
              favorite={favorites.has(key)}
              onFavorite={() => toggleFavorite(key)}
              onPick={(effortId) => pick(item.instanceId, item.model, effortId)}
            />
          );
        })}
        {items.length === 0 && (
          <p className="p-6 text-center text-[12.5px] text-muted">
            {activeTab === "favorites" && !query.trim() ? "Star a model to find it here." : `No models found for "${query}"`}
          </p>
        )}
      </div>
      {currentModel && effort && value && (
        <div className="shrink-0 border-t border-line px-3 pb-2 pt-2.5">
          <div className="mb-1.5 flex items-center gap-1.5 text-[12px] text-muted">
            {currentProvider && <ProviderInstanceIcon driver={currentProvider.driver} displayName={currentProvider.displayName} className="size-3.5" iconClassName="size-3.5" />}
            <span className="truncate">{getTriggerDisplayModelName(currentModel, currentProvider?.driver)}</span>
          </div>
          <StepSlider
            label={`${effort.label} for ${getDisplayModelName(currentModel)}`}
            steps={effort.options.map((o) => ({ id: o.id, label: o.label }))}
            index={effortIndex(effort)}
            onChange={(index) => onModel(withOption(value, effort.id, effort.options[index].id))}
            showLabels
          />
        </div>
      )}
      <div className="flex shrink-0 items-center gap-1 border-t border-line p-1.5">
        {fast && value && (
          <button
            type="button"
            aria-pressed={fast.on}
            title={fast.description ?? "2x speed, increased usage"}
            onClick={() => onModel(withOption(value, fast.id, fast.on ? fast.offValue : fast.onValue))}
            className={clsx("flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] transition-colors", fast.on ? "bg-amber-400/15 text-amber-500" : "bg-hover text-muted hover:text-fg")}
          >
            <Zap size={13} className={fast.on ? "fill-current" : ""} /> Fast
          </button>
        )}
        <ModelPicker
          value={value}
          onChange={onModel}
          title="Model options"
          onClose={() => setFavorites(readFavoriteKeys())}
          trigger={(openSheet) => (
            <button type="button" onClick={openSheet} className="flex h-7 items-center gap-1 rounded-lg bg-hover px-2 text-[12px] text-muted hover:text-fg">
              <SlidersHorizontal size={13} /> All options
            </button>
          )}
        />
      </div>
    </div>
  );
}

/** One model in the list. Hovering it shows its effort bars; clicking a bar picks the model at that effort. */
function ModelRow({ model, icon, selected, effortSelection, favorite, onFavorite, onPick }: {
  model: ProviderModel;
  icon: ReactNode;
  selected: boolean;
  /** The selection a plain click would make, so the bars start at the effort it would carry. */
  effortSelection: ModelSelection;
  favorite: boolean;
  onFavorite: () => void;
  onPick: (effortId: string | null) => void;
}) {
  const effort = effortDescriptor(model, effortSelection.options);
  const current = effortIndex(effort);
  // The bar under the pointer, or the one arrow keys moved to; null shows the effort a click keeps.
  const [preview, setPreview] = useState<number | null>(null);
  const shown = preview ?? current;
  const options = effort?.options ?? [];
  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!effort || (event.key !== "ArrowRight" && event.key !== "ArrowLeft")) return;
    event.preventDefault();
    const from = preview ?? Math.max(current, 0);
    setPreview(Math.min(options.length - 1, Math.max(0, from + (event.key === "ArrowRight" ? 1 : -1))));
  };
  return (
    <div className={clsx("group flex items-center gap-1 rounded-xl pr-1 transition-colors hover:bg-hover", selected && "bg-[var(--bg-active)]")} onMouseLeave={() => setPreview(null)}>
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        aria-description={effort ? `${shown >= 0 ? options[shown]?.label : ""} effort. Left and right arrows change it.` : undefined}
        onKeyDown={onKeyDown}
        onBlur={() => setPreview(null)}
        onClick={() => onPick(preview !== null ? options[preview].id : null)}
        className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left text-[13px]"
      >
        {icon}
        <span className="truncate">{getDisplayModelName(model)}</span>
        {model.subProvider && <span className="shrink-0 truncate text-[11px] text-muted/75">{model.subProvider}</span>}
        {selected && <span aria-hidden="true" className="shrink-0 text-accent">✓</span>}
      </button>
      {effort && (
        <div className={clsx("flex shrink-0 items-center gap-1.5 transition-opacity", preview !== null ? "opacity-100" : "opacity-0 group-hover:opacity-100")}>
          <span className="min-w-[3.5rem] text-right text-[11px] text-muted">{shown >= 0 ? options[shown]?.label : ""}</span>
          <div className="flex h-5 items-end gap-[3px]" onMouseLeave={() => setPreview(null)}>
            {options.map((option, index) => (
              <button
                key={option.id}
                type="button"
                tabIndex={-1}
                aria-label={`${getDisplayModelName(model)} at ${option.label} effort`}
                title={option.label}
                onMouseEnter={() => setPreview(index)}
                onClick={() => onPick(option.id)}
                className="flex h-5 w-[7px] items-end"
              >
                <span
                  className={clsx("block w-[3px] rounded-full transition-colors", index <= shown ? "bg-fg" : "bg-[var(--border-strong)]")}
                  style={{ height: `${6 + (14 * index) / Math.max(1, options.length - 1)}px` }}
                />
              </button>
            ))}
          </div>
        </div>
      )}
      <button
        type="button"
        aria-label={favorite ? "Remove from favorites" : "Add to favorites"}
        onClick={onFavorite}
        className={clsx("shrink-0 rounded-lg p-1 transition-opacity", favorite ? "text-amber-400" : "text-muted opacity-0 group-hover:opacity-100 focus:opacity-100")}
      >
        <Star size={13} className={favorite ? "fill-amber-400" : ""} />
      </button>
    </div>
  );
}

/**
 * A discrete slider: a native range input for keyboard and screen readers under a track that fills
 * from cool to warm as it moves right. Labels under each stop are clickable too.
 */
function StepSlider({ label, steps, index, onChange, showLabels }: {
  label: string;
  steps: ReadonlyArray<{ id: string; label: string }>;
  index: number;
  onChange: (index: number) => void;
  showLabels?: boolean;
}) {
  const id = useId();
  const at = Math.max(0, index);
  const last = Math.max(1, steps.length - 1);
  const hue = sliderHue(at, steps.length);
  const style = { "--step-hue": hue, "--step-fill": `calc(24px + (100% - 24px) * ${at / last})` } as CSSProperties;
  return (
    <div className="step-slider" style={style}>
      <div className="relative h-7">
        <div className="step-slider-track absolute inset-x-0 top-1/2 h-6 -translate-y-1/2 rounded-full" />
        <div className="step-slider-fill absolute left-0 top-1/2 h-6 -translate-y-1/2 rounded-full" />
        {steps.map((step, i) => (
          <span key={step.id} aria-hidden="true" className="pointer-events-none absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--fg-muted)] opacity-60" style={{ left: `calc(12px + (100% - 24px) * ${i / last})` }} />
        ))}
        <div className="step-slider-thumb pointer-events-none absolute top-1/2 size-5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow" style={{ left: `calc(12px + (100% - 24px) * ${at / last})` }} />
        <input
          id={id}
          type="range"
          min={0}
          max={steps.length - 1}
          step={1}
          value={at}
          aria-label={label}
          aria-valuetext={steps[at]?.label}
          onChange={(e) => onChange(Number(e.target.value))}
          className="step-slider-input absolute inset-0 h-full w-full cursor-pointer opacity-0"
        />
      </div>
      {showLabels && (
        <div className="relative mt-1 h-4 text-[11px]">
          {steps.map((step, i) => (
            <button
              key={step.id}
              type="button"
              tabIndex={-1}
              onClick={() => onChange(i)}
              className={clsx("absolute -translate-x-1/2 whitespace-nowrap", i === at ? "font-semibold text-fg" : "text-muted hover:text-fg", i === 0 && "translate-x-[-12px]", i === steps.length - 1 && steps.length > 1 && "translate-x-[calc(-100%+12px)]")}
              style={{ left: `calc(12px + (100% - 24px) * ${i / last})` }}
            >
              {step.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
