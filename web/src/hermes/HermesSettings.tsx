// Settings → Hermes: add, test, edit and remove Hermes gateway connections, and add gateways this
// machine's ~/.hermes profiles already run. Keys go to the gateway once and never come back.
import { useEffect, useState, type FormEvent } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import type { HermesDiscovered } from "../../../shared/hermes.mts";
import { useT, type MessageKey } from "../i18n";
import { Group } from "../components/SettingsParts";
import { Pill, Spinner, Switch } from "../components/ui";
import { hermesApi, refreshHermes, useHermes, type HermesConnectionView, type HermesProbe } from "./store";
import "./hermes.css";

const LINK: Record<string, MessageKey> = {
  connecting: "hermes.link.connecting", online: "hermes.link.online", offline: "hermes.link.offline",
  unauthorized: "hermes.link.unauthorized", disabled: "hermes.link.disabled",
};

export function HermesSettingsPane() {
  const t = useT();
  const bots = useHermes((s) => s.bots);
  const [connections, setConnections] = useState<HermesConnectionView[] | null>(null);
  const [found, setFound] = useState<HermesDiscovered[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);

  const load = async () => {
    try { setConnections((await hermesApi.connections()).connections); }
    catch (e) { setError((e as Error).message); }
  };
  const discover = async () => {
    try { setFound((await hermesApi.discover()).found); } catch { setFound([]); }
  };
  useEffect(() => { void load(); void discover(); }, []);
  const changed = async () => { await Promise.all([load(), refreshHermes(), discover()]); };
  const act = async (work: () => Promise<unknown>) => {
    setError(null);
    try { await work(); await changed(); } catch (e) { setError((e as Error).message); }
  };

  return (
    <div className="hermes-settings" data-hermes-settings="">
      <p className="mb-4 text-[13.5px] text-muted">{t("hermes.settings.intro")}</p>
      {error && <p className="hermes-card-error mb-3" role="alert">{error}</p>}
      <Group title={t("hermes.settings.connected")}>
        <div className="px-4">
          {connections === null && <div className="py-4"><Spinner /></div>}
          {connections?.length === 0 && <p className="py-4 text-[13.5px] text-muted">{t("hermes.settings.none")}</p>}
          {connections?.map((c) => {
            const bot = bots[c.id];
            return (
              <div key={c.id} className="hermes-conn" data-hermes-connection={c.id}>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[14px]">{c.name}{c.profile ? ` · ${c.profile}` : ""}</div>
                  <div className="hermes-conn-url">{c.url} · {t(LINK[bot?.link ?? (c.enabled ? "connecting" : "disabled")])}{c.hasToken ? "" : ` · ${t("hermes.settings.noKey")}`}</div>
                  {bot?.lastError && <div className="hermes-conn-url">{bot.lastError}</div>}
                </div>
                <Switch checked={c.enabled} label={t("hermes.settings.enabled", { name: c.name })} onChange={(on) => void act(() => hermesApi.updateConnection(c.id, { enabled: on }))} />
                <Pill variant="soft" onClick={() => setEditing(editing === c.id ? null : c.id)}>{t("common.edit")}</Pill>
                <button type="button" className="hermes-icon-button" aria-label={t("hermes.settings.remove", { name: c.name })}
                  onClick={() => { if (confirm(t("hermes.settings.removeConfirm", { name: c.name }))) void act(() => hermesApi.removeConnection(c.id)); }}><Trash2 size={16} /></button>
                {editing === c.id && <div className="w-full"><ConnectionForm initial={c} onDone={async () => { setEditing(null); await changed(); }} /></div>}
              </div>
            );
          })}
        </div>
      </Group>

      <Group title={t("hermes.settings.add")}>
        <div className="px-4 py-3"><ConnectionForm onDone={changed} /></div>
      </Group>

      <Group title={t("hermes.settings.discovered")}>
        <div className="px-4">
          <p className="py-2 text-[12.5px] text-muted">{t("hermes.settings.discoveredHint")}</p>
          {found === null && <div className="py-3"><Spinner /></div>}
          {found?.length === 0 && <p className="pb-3 text-[13.5px] text-muted">{t("hermes.settings.discoveredNone")}</p>}
          {found?.map((f) => (
            <div key={f.key} className="hermes-conn" data-hermes-discovered={f.key}>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[14px]">{f.name}</div>
                <div className="hermes-conn-url">{f.url} · {t(f.running ? "hermes.settings.running" : "hermes.settings.notRunning")}{f.hasKey ? "" : ` · ${t("hermes.settings.noKey")}`}</div>
              </div>
              {f.added
                ? <span className="text-[12.5px] text-muted">{t("hermes.settings.alreadyAdded")}</span>
                : <Pill variant="soft" onClick={() => void act(() => hermesApi.addDiscovered(f.key))}>{t("common.add")}</Pill>}
            </div>
          ))}
          <div className="py-3"><Pill variant="ghost" onClick={() => void discover()}><RefreshCw size={14} /> {t("hermes.settings.rescan")}</Pill></div>
        </div>
      </Group>
    </div>
  );
}

function ConnectionForm({ initial, onDone }: { initial?: HermesConnectionView; onDone: () => Promise<void> | void }) {
  const t = useT();
  const [name, setName] = useState(initial?.name ?? "");
  // A profile lives in the address (`/p/<name>`), so editing keeps it unless the address changes.
  const [url, setUrl] = useState(initial ? (initial.profile ? `${initial.url}/p/${initial.profile}` : initial.url) : "");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [probe, setProbe] = useState<HermesProbe | null>(null);
  const [error, setError] = useState<string | null>(null);

  const test = async () => {
    setBusy(true); setError(null); setProbe(null);
    try { setProbe(await hermesApi.test({ url, token: token || undefined, id: initial?.id })); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(null);
    try {
      if (initial) await hermesApi.updateConnection(initial.id, { name, url, ...(token ? { token } : {}) });
      else await hermesApi.addConnection({ name, url, token });
      if (!initial) { setName(""); setUrl(""); }
      setToken(""); setProbe(null);
      await onDone();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <form className="hermes-form" onSubmit={save} data-hermes-form={initial ? "edit" : "add"}>
      <label className="hermes-field">{t("hermes.settings.name")}
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Hermes" autoComplete="off" />
      </label>
      <label className="hermes-field">{t("hermes.settings.url")}
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://nas.local:8642" inputMode="url" autoComplete="off" required />
      </label>
      <label className="hermes-field">{initial?.hasToken ? t("hermes.settings.keyReplace") : t("hermes.settings.key")}
        <input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="new-password" placeholder="API_SERVER_KEY" />
      </label>
      {probe && <p className={probe.ok ? "text-[13px] text-muted" : "hermes-card-error"} role="status">
        {probe.ok ? t("hermes.settings.testOk", { version: probe.version ?? "?" }) : t("hermes.settings.testFailed", { error: probe.error ?? probe.link })}
      </p>}
      {error && <p className="hermes-card-error" role="alert">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Pill type="button" variant="soft" disabled={busy || !url.trim()} onClick={() => void test()}>{t("hermes.settings.test")}</Pill>
        <Pill type="submit" disabled={busy || !url.trim()}>{busy ? <Spinner /> : initial ? t("common.save") : t("hermes.settings.connect")}</Pill>
      </div>
    </form>
  );
}
