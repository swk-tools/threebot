import { useEffect, useState } from "react";
import { Archive, ArrowUpRight, Check, Pencil, Plus, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { api, type EditProfilePatch, type ProfileAvatar, type ProfileColor, type ProfileConnection, type ProfileDirectory, type UserProfile } from "../lib/api";
import { useT, type MessageKey } from "../i18n";
import { Modal, Pill } from "./ui";
import { avatarIcons, palette, profileDestination, ProfileIcon, type ProfilePane } from "./ProfileIcon";

const avatarChoices: readonly [ProfileAvatar, MessageKey][] = [
  ["initials", "profiles.avatar.initials"],
  ["person", "profiles.avatar.person"],
  ["work", "profiles.avatar.work"],
  ["book", "profiles.avatar.book"],
  ["code", "profiles.avatar.code"],
  ["star", "profiles.avatar.star"],
];

const colorLabelKeys: Record<ProfileColor, MessageKey> = {
  slate: "profiles.color.slate",
  blue: "profiles.color.blue",
  green: "profiles.color.green",
  purple: "profiles.color.purple",
  rose: "profiles.color.rose",
  amber: "profiles.color.amber",
};

type Props = {
  pane: ProfilePane; setPane: (pane: ProfilePane | null) => void; directory: ProfileDirectory;
  setDirectory: (directory: ProfileDirectory) => void; startup: boolean; setStartup: (value: boolean) => void;
};

const connectionLabelKeys: Record<ProfileConnection["status"], MessageKey> = {
  connected: "common.connected",
  offline: "common.offline",
  "different-environment": "profiles.connection.differentEnvironment",
  "token-required": "profiles.connection.tokenRejected",
  unchecked: "profiles.connection.unchecked",
  archived: "profiles.connection.archived",
};

function T3Connection({ connection, loading, archived }: { connection?: ProfileConnection; loading: boolean; archived?: boolean }) {
  const t = useT();
  const state = archived ? "archived" : connection?.status;
  const unavailable = connection?.gateway === "unavailable";
  const color = state === "connected" ? "bg-success" : state === "archived" || !state ? "bg-muted" : "bg-attention";
  const diagnostic = connection?.gatewayError ?? connection?.managedT3?.lastError ?? null;
  const retryText = connection?.retryInMs ? t("profiles.connection.retryingIn", { seconds: Math.ceil(connection.retryInMs / 1000) }) : null;
  return <div className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-line px-3 py-2 text-xs">
    <div className="min-w-0">
      <div className="truncate font-medium" title={connection?.label ?? undefined}>T3 Code{connection?.label ? ` · ${connection.label}` : ""}</div>
      {connection && <div className="truncate text-muted" title={connection.url}>{new URL(connection.url).host}{connection.version ? ` · ${connection.version}` : ""}</div>}
    </div>
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted">
      <span className="inline-flex shrink-0 items-center gap-1.5">
        <span aria-hidden="true" className={`size-2 rounded-full ${color}`} />
        {state ? t(connectionLabelKeys[state]) : loading ? t("common.checking") : t("profiles.connection.statusUnavailable")}
      </span>
      {connection?.managedT3 && (
        <span className={connection.managedT3.running ? "text-success" : "text-attention"}>
          {connection.managedT3.running ? t("profiles.managed.running") : t("profiles.managed.stopped")}
        </span>
      )}
      {unavailable && <span className="font-medium text-attention">{t("profiles.connection.threebotUnavailable")}</span>}
    </div>
    {(diagnostic || retryText) && (
      <div role="status" className="w-full text-[11.5px] text-danger">
        {[diagnostic, retryText].filter(Boolean).join(" · ")}
      </div>
    )}
    {connection?.unreadyProviders && connection.unreadyProviders.length > 0 && (
      <div role="status" className="w-full rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[12px] text-fg">
        {t("profiles.connection.unreadyProviders", { providers: connection.unreadyProviders.map(provider => provider.message ? `${provider.name} (${provider.status}) — ${provider.message}` : `${provider.name} (${provider.status})`).join(", ") })}
      </div>
    )}
  </div>;
}

export function ProfileManager({ pane, setPane, directory, setDirectory, startup, setStartup }: Props) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [connections, setConnections] = useState<Record<string, ProfileConnection>>({});
  const [checking, setChecking] = useState(false);
  const [checkCount, setCheckCount] = useState(0);
  const showingList = pane === "manage" || pane === "pick";
  useEffect(() => {
    if (!showingList) return;
    const request = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    async function check(remaining: number) {
      try {
        const result = await api.profileConnections(request.signal);
        if (request.signal.aborted) return;
        const connections = result.connections ?? {};
        setConnections(connections);
        // A restored gateway can still be starting when the profile edit returns.
        if (remaining > 0 && Object.values(connections).some(connection => connection.gateway === "unavailable")) {
          retry = setTimeout(() => void check(remaining - 1), 1000);
        }
      } catch {
        if (!request.signal.aborted) setConnections({});
      } finally {
        if (!request.signal.aborted) setChecking(false);
      }
    }
    setChecking(true);
    void check(6);
    return () => { request.abort(); clearTimeout(retry); };
  }, [showingList, directory, checkCount]);
  const close = () => { if (!busy) setPane(null); };
  const openPane = (next: ProfilePane) => { setError(""); setPane(next); };
  const manage = () => openPane("manage");
  const update = async (operation: () => Promise<ProfileDirectory>) => {
    setBusy(true); setError("");
    try { setDirectory(await operation()); manage(); }
    catch (error) { setError(error instanceof Error ? error.message : t("profiles.updateError")); }
    finally { setBusy(false); }
  };

  const title = pane === "pick" ? t("profiles.chooseTitle") : pane === "manage" ? t("profiles.manageTitle") :
    pane === "add" ? t("profiles.addTitle") : "edit" in pane ? t("profiles.editTitle") : "token" in pane ? t("profiles.renewTokenTitle") :
    "delete" in pane ? t("profiles.deleteTitle") : t("profiles.archiveTitle");
  return <Modal title={title} label={title} onClose={close} onBack={!busy && pane !== "manage" && pane !== "pick" ? manage : undefined}
    className="w-[min(94vw,610px)]">
    <div className="space-y-4 p-4 sm:p-6">
      {error && <p role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-[13px] text-danger">{error}</p>}
      {pane === "manage" || pane === "pick" ? <>
        {pane === "manage" && <div className="flex items-center justify-between gap-3">
          <p className="text-[13px] text-muted">{t("profiles.intro")}</p>
          <Pill variant="soft" className="shrink-0" disabled={checking} onClick={() => setCheckCount(count => count + 1)}>
            <RefreshCw size={13} /> {checking ? t("common.checking") : t("profiles.checkConnections")}
          </Pill>
        </div>}
        <ul className={pane === "manage" ? "grid gap-3" : "grid gap-3 sm:grid-cols-2"}>
          {directory.entries.filter(profile => pane === "manage" || !profile.archived).map(profile => {
            const connection = connections[profile.id];
            const canOpenT3 = connection && ["connected", "unchecked", "token-required"].includes(connection.status);
            return <li key={profile.id} className="rounded-xl border border-line bg-card p-3">
              <div className="flex min-w-0 items-center gap-3">
                <ProfileIcon profile={profile} />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium" title={profile.name}>{profile.name}</span>
                    {profile.managedT3 && <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px] text-muted">{t("profiles.managed.badge")}</span>}
                  </div>
                  {profile.id === directory.current && <div className="text-xs text-muted">{t("profiles.current")}</div>}
                </div>
              </div>
              <T3Connection connection={connection} loading={checking} archived={profile.archived} />
              <div className="mt-3 flex flex-wrap items-center gap-2 text-[12.5px]">
                {profile.archived
                  ? <>
                    <Pill variant="soft" disabled={busy} onClick={() => void update(() => api.editProfile(profile.id, { archived: false }))}><RotateCcw size={13} /> {t("common.restore")}</Pill>
                    {pane === "manage" && profile.id !== "personal" && <Pill variant="danger" disabled={busy} onClick={() => openPane({ delete: profile })}><Trash2 size={13} /> {t("common.delete")}</Pill>}
                  </>
                  : <>
                    {profile.id === directory.current
                      ? pane === "pick" && <Pill variant="soft" onClick={close}>{t("common.continue")}</Pill>
                      : connection?.gateway === "unavailable" ? null : <a className="rounded-lg px-2 py-1.5 hover:bg-hover" href={profileDestination(profile)}>{t("common.switch")}</a>}
                    {pane === "manage" && canOpenT3 && <a className="inline-flex items-center gap-1 rounded-lg bg-pill-soft px-2 py-1.5 hover:bg-active" href={connection.url} target="_blank" rel="noopener noreferrer"><ArrowUpRight size={13} /> {t("profiles.openT3")}</a>}
                    {connection?.gateway !== "unavailable" &&
                      <a className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-hover" href={profileDestination(profile)} target="_blank" rel="noopener"><ArrowUpRight size={13} /> {t("profiles.newTab")}</a>}
                    {pane === "manage" && profile.id !== "personal" && <Pill variant="soft" disabled={busy} onClick={() => void update(() => api.restartProfile(profile.id))}><RefreshCw size={13} /> {t("common.restart")}</Pill>}
                    {pane === "manage" && <button type="button" className="rounded-lg p-2 hover:bg-hover" aria-label={t("profiles.editAria", { name: profile.name })} onClick={() => openPane({ edit: profile })}><Pencil size={14} /></button>}
                    {pane === "manage" && profile.id !== "personal" && <button type="button" className="rounded-lg p-2 hover:bg-hover" aria-label={t("profiles.archiveAria", { name: profile.name })} onClick={() => openPane({ archive: profile })}><Archive size={14} /></button>}
                    {pane === "manage" && profile.id !== "personal" && !profile.managedT3 && connection?.status === "token-required" &&
                      <Pill variant="soft" onClick={() => openPane({ token: profile })}>{t("profiles.renewToken")}</Pill>}
                  </>}
              </div>
            </li>;
          })}
        </ul>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={startup} onChange={event => setStartup(event.target.checked)} /> {t("profiles.showOnStartup")}</label>
          <Pill variant="soft" onClick={() => openPane("add")}><Plus size={15} /> {t("profiles.addTitle")}</Pill>
        </div>
      </> : pane === "add" || "edit" in pane ? <ProfileForm key={pane === "add" ? "new" : pane.edit.id}
        profile={pane === "add" ? undefined : pane.edit}
        managedT3Available={pane === "add" ? Boolean(directory.managedT3Available) : false}
        busy={busy} onCancel={manage}
        onRenew={pane !== "add" && pane.edit.id !== "personal" && !pane.edit.managedT3 ? () => openPane({ token: pane.edit }) : undefined}
        onSave={form => void update(() => {
          if (pane === "add") {
            if (Boolean(directory.managedT3Available) && form.t3Mode === "managed") {
              return api.addProfile({
                name: form.name, color: form.color, avatar: form.avatar, managedT3: true,
              });
            }
            return api.addProfile({
              name: form.name, color: form.color, avatar: form.avatar, managedT3: false, t3Url: form.t3Url, token: form.token,
              ...(form.t3SecretsDir.trim() ? { t3SecretsDir: form.t3SecretsDir.trim() } : {}),
            });
          }
          const patch: EditProfilePatch = { name: form.name, color: form.color, avatar: form.avatar };
          if (pane.edit.id !== "personal") {
            const prevPort = pane.edit.port ? String(pane.edit.port) : "";
            if (form.port.trim() !== prevPort && form.port.trim()) {
              const parsedPort = Number(form.port.trim());
              if (Number.isInteger(parsedPort) && parsedPort > 0) patch.port = parsedPort;
            }
            if (!pane.edit.managedT3) {
              if (form.t3Url.trim() !== (pane.edit.t3Url ?? "") && form.t3Url.trim()) patch.t3Url = form.t3Url.trim();
              if (form.t3SecretsDir.trim() !== (pane.edit.t3SecretsDir ?? "")) patch.t3SecretsDir = form.t3SecretsDir.trim();
              if (form.t3Token.trim()) patch.t3Token = form.t3Token.trim();
            }
          }
          return api.editProfile(pane.edit.id, patch);
        })}
      /> : "token" in pane ? <RenewTokenForm key={pane.token.id} profile={pane.token} busy={busy} onCancel={manage}
        onSave={t3Token => void update(() => api.editProfile(pane.token.id, { t3Token }))}
      /> : "delete" in pane ? <>
        <p className="text-[13px] leading-5 text-muted">{t("profiles.deleteConfirm", { name: pane.delete.name })}</p>
        <div className="flex justify-end gap-2">
          <Pill variant="soft" onClick={manage} disabled={busy}>{t("common.cancel")}</Pill>
          <Pill variant="danger" disabled={busy} onClick={() => void update(() => api.deleteProfile(pane.delete.id))}>{busy ? t("profiles.deleting") : t("profiles.deletePermanently")}</Pill>
        </div>
      </> : <>
        <p className="text-[13px] leading-5 text-muted">{t("profiles.archiveConfirm", { name: pane.archive.name })}</p>
        <div className="flex justify-end gap-2">
          <Pill variant="soft" onClick={manage} disabled={busy}>{t("common.cancel")}</Pill>
          <Pill variant="danger" disabled={busy} onClick={() => void update(() => api.editProfile(pane.archive.id, { archived: true }))}>{busy ? t("profiles.archiving") : t("profiles.archiveTitle")}</Pill>
        </div>
      </>}
    </div>
  </Modal>;
}

type ProfileFormData = {
  name: string; color: ProfileColor; avatar: ProfileAvatar;
  t3Mode: "managed" | "existing"; t3Url: string; token: string; t3SecretsDir: string;
  port: string; t3Token: string;
};
function ProfileForm({ profile, managedT3Available, busy, onSave, onCancel, onRenew }: {
  profile?: UserProfile; managedT3Available?: boolean; busy: boolean; onSave: (form: ProfileFormData) => void; onCancel: () => void; onRenew?: () => void;
}) {
  const t = useT();
  const [form, setForm] = useState<ProfileFormData>({
    name: profile?.name ?? "",
    color: profile?.color ?? "slate",
    avatar: profile?.avatar ?? "initials",
    t3Mode: managedT3Available ? "managed" : "existing",
    t3Url: profile?.t3Url ?? "",
    token: "",
    t3SecretsDir: profile?.t3SecretsDir ?? "",
    port: profile?.port ? String(profile.port) : "",
    t3Token: "",
  });
  const set = <K extends keyof ProfileFormData>(key: K, value: ProfileFormData[K]) => setForm(current => ({ ...current, [key]: value }));
  const effectiveMode = !profile && managedT3Available && form.t3Mode === "managed" ? "managed" : "existing";
  const showExistingT3Fields = !profile && effectiveMode === "existing";
  return <form className="space-y-4" onSubmit={event => { event.preventDefault(); onSave(form); }}>
    <div className="flex items-center gap-3"><ProfileIcon profile={{ id: "", url: "", name: form.name || t("common.new"), color: form.color, avatar: form.avatar }} />
      <label className="grid flex-1 gap-1 text-[13px]">{t("profiles.form.nameLabel")}
        <input className="settings-input w-full" maxLength={40} required value={form.name} onChange={event => set("name", event.target.value)} disabled={busy} />
      </label>
    </div>
    {!profile && <p className="text-[13px] leading-5 text-muted">{t("profiles.form.intro")}</p>}
    <fieldset disabled={busy}>
      <legend className="mb-2 text-[13px]">{t("profiles.form.colorLabel")}</legend>
      <div className="flex flex-wrap gap-2">
        {(Object.keys(palette) as ProfileColor[]).map(color => {
          const label = t(colorLabelKeys[color]);
          return <label key={color} className="relative" title={label}>
            <input type="radio" className="peer absolute inset-0 size-full cursor-pointer opacity-0" name="profile-color" aria-label={label} checked={form.color === color} onChange={() => set("color", color)} />
            <span className="grid size-8 cursor-pointer place-items-center rounded-full text-white peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent" style={{ backgroundColor: palette[color] }}>
              {form.color === color && <Check size={15} aria-hidden="true" />}
            </span>
          </label>;
        })}
      </div>
    </fieldset>
    <fieldset disabled={busy}>
      <legend className="mb-2 text-[13px]">{t("profiles.form.avatarLabel")}</legend>
      <div className="flex flex-wrap gap-2">
        {avatarChoices.map(([avatar, labelKey]) => {
          const Icon = avatar === "initials" ? undefined : avatarIcons[avatar];
          const label = t(labelKey);
          return <label key={avatar} className="relative" title={label}>
            <input type="radio" className="peer absolute inset-0 size-full cursor-pointer opacity-0" name="profile-avatar" aria-label={label}
              checked={form.avatar === avatar} onChange={() => set("avatar", avatar)} />
            <span className="grid size-8 cursor-pointer place-items-center rounded-full border border-line bg-card text-[12px] peer-checked:border-accent peer-checked:text-accent peer-focus-visible:outline-2 peer-focus-visible:outline-accent">
              {Icon ? <Icon size={15} aria-hidden="true" /> : "Aa"}
            </span>
          </label>;
        })}
      </div>
    </fieldset>
    {!profile && managedT3Available && <fieldset disabled={busy} className="space-y-2 rounded-lg border border-line p-3">
      <legend className="px-1 text-[13px]">{t("profiles.form.t3ModeLegend")}</legend>
      <label className="flex cursor-pointer items-start gap-2 text-[13px]">
        <input type="radio" name="profile-t3-mode" value="managed" checked={form.t3Mode === "managed"} onChange={() => set("t3Mode", "managed")} className="mt-0.5" />
        <span>
          <span className="font-medium">{t("profiles.form.managedOption")}</span>
          <span className="block text-[12px] text-muted">{t("profiles.form.managedOptionDesc")}</span>
        </span>
      </label>
      <label className="flex cursor-pointer items-start gap-2 text-[13px]">
        <input type="radio" name="profile-t3-mode" value="existing" checked={form.t3Mode === "existing"} onChange={() => set("t3Mode", "existing")} className="mt-0.5" />
        <span>
          <span className="font-medium">{t("profiles.form.existingOption")}</span>
          <span className="block text-[12px] text-muted">{t("profiles.form.existingOptionDesc")}</span>
        </span>
      </label>
    </fieldset>}
    {!profile && !managedT3Available && <p className="text-[12.5px] leading-5 text-muted">{t("profiles.form.managedUnavailable")}</p>}
    {showExistingT3Fields && <div className="space-y-3 rounded-lg border border-line p-3">
      <label className="grid gap-1 text-[13px]">{t("profiles.form.t3UrlLabel")}
        <input className="settings-input w-full" type="url" placeholder="http://127.0.0.1:4773" required value={form.t3Url} disabled={busy} onChange={event => set("t3Url", event.target.value)} />
      </label>
      <label className="grid gap-1 text-[13px]">{t("profiles.form.t3TokenLabel")}
        <input className="settings-input w-full" type="password" autoComplete="off" required value={form.token} disabled={busy} onChange={event => set("token", event.target.value)} />
      </label>
      <label className="grid gap-1 text-[13px]">{t("profiles.form.t3SecretsDirLabel")}
        <input className="settings-input w-full" type="text" placeholder="/path/to/.t3-extra/userdata/secrets/files" value={form.t3SecretsDir} disabled={busy} onChange={event => set("t3SecretsDir", event.target.value)} />
        <span className="text-[12px] text-muted">{t("profiles.form.t3SecretsDirHint")}</span>
      </label>
      <details className="text-[12.5px] text-muted">
        <summary className="cursor-pointer">{t("profiles.form.setupGuideSummary")}</summary>
        <p className="mt-2">{t("profiles.form.setupGuideStep1")}</p>
        <pre className="mt-1 overflow-auto rounded-lg bg-card p-2">{'t3 serve --base-dir "$HOME/.t3-extra" --host 127.0.0.1 --port 4773 --no-browser'}</pre>
        <p className="mt-2">{t("profiles.form.setupGuideStep2")}</p>
        <pre className="mt-1 overflow-auto rounded-lg bg-card p-2">{'t3 auth session issue --base-dir "$HOME/.t3-extra" --ttl 365d --token-only'}</pre>
      </details>
    </div>}
    {profile && profile.id !== "personal" && <div className="space-y-3 rounded-lg border border-line p-3">
      <label className="grid gap-1 text-[13px]">{t("profiles.form.portLabel")}
        <input className="settings-input w-full" type="number" min={1024} max={65535} placeholder="3781" value={form.port} disabled={busy} onChange={event => set("port", event.target.value)} />
      </label>
      {!profile.managedT3 && <>
      <label className="grid gap-1 text-[13px]">{t("profiles.form.t3UrlLabel")}
        <input className="settings-input w-full" type="url" placeholder="http://127.0.0.1:4773" value={form.t3Url} disabled={busy} onChange={event => set("t3Url", event.target.value)} />
      </label>
      <label className="grid gap-1 text-[13px]">{t("profiles.form.t3SecretsDirLabel")}
        <input className="settings-input w-full" type="text" placeholder="/path/to/.t3-extra/userdata/secrets/files" value={form.t3SecretsDir} disabled={busy} onChange={event => set("t3SecretsDir", event.target.value)} />
      </label>
      <label className="grid gap-1 text-[13px]">{t("profiles.form.newT3TokenEditLabel")}
        <input className="settings-input w-full" type="password" autoComplete="off" value={form.t3Token} disabled={busy} onChange={event => set("t3Token", event.target.value)} />
      </label>
      </>}
    </div>}
    <div className="flex flex-wrap justify-end gap-2">
      {onRenew && <Pill variant="ghost" className="mr-auto" onClick={onRenew} disabled={busy}>{t("profiles.renewTokenTitle")}</Pill>}
      <Pill variant="soft" onClick={onCancel} disabled={busy}>{t("common.cancel")}</Pill>
      <Pill type="submit" disabled={busy || !form.name.trim()}>{busy ? t("common.saving") : profile ? t("common.save") : t("profiles.addTitle")}</Pill>
    </div>
  </form>;
}

function RenewTokenForm({ profile, busy, onSave, onCancel }: { profile: UserProfile; busy: boolean; onSave: (token: string) => void; onCancel: () => void }) {
  const t = useT();
  const [token, setToken] = useState("");
  return <form className="space-y-4" onSubmit={event => { event.preventDefault(); onSave(token); }}>
    <p className="text-[13px] leading-5 text-muted">{t("profiles.renewTokenForm.desc", { name: profile.name })}</p>
    <label className="grid gap-1 text-[13px]">{t("profiles.renewTokenForm.tokenLabel")}
      <input className="settings-input w-full" type="password" autoComplete="off" required value={token} disabled={busy}
        onChange={event => setToken(event.target.value)} />
    </label>
    <div className="flex justify-end gap-2">
      <Pill variant="soft" onClick={onCancel} disabled={busy}>{t("common.cancel")}</Pill>
      <Pill type="submit" disabled={busy || !token.trim()}>{busy ? t("profiles.renewTokenForm.checking") : t("profiles.renewTokenForm.submit")}</Pill>
    </div>
  </form>;
}
