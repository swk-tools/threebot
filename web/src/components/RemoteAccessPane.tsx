import { useEffect, useState } from "react";
import { Compass, Copy, ExternalLink, RefreshCw } from "lucide-react";
import { api, type AccessState, type PairedBrowser } from "../lib/api";
import { OTHER_DOCS } from "../lib/remoteSetup";
import { toast, useApp } from "../store";
import { HelpTip, TitleWithHelp } from "./HelpTip";
import { QrCode } from "./QrCode";
import { RemoteSetupWizard } from "./RemoteSetupWizard";
import { Group, Row } from "./SettingsParts";
import { IconButton, Pill, Spinner, Switch } from "./ui";
import { useT, type TranslateFn } from "../i18n";

const ACCESS_GUIDE = OTHER_DOCS.cloudflareAccess;

async function copy(text: string, t: TranslateFn) {
  try { await navigator.clipboard.writeText(text); toast(t("common.linkCopied")); } catch { toast(text); }
}

function Link({ href, children }: { href: string; children: React.ReactNode }) {
  return <a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex shrink-0 items-center gap-1 rounded-full bg-hover px-3 py-1.5 text-[13px] hover:bg-active">{children}<ExternalLink size={13} aria-hidden="true" /></a>;
}

export function Address({ url }: { url: string }) {
  const t = useT();
  return <span className="mt-1 flex min-w-0 items-center gap-1.5">
    <a href={url} target="_blank" rel="noopener noreferrer" className="min-w-0 truncate text-accent underline-offset-2 hover:underline">{url}</a>
    <IconButton type="button" onClick={() => void copy(url, t)} aria-label={t("common.copyLink")} title={t("common.copyLink")} className="size-7 shrink-0"><Copy size={14} /></IconButton>
  </span>;
}

/** `divider` draws the line under it when another row follows. */
function ScanLink({ url, divider }: { url: string; divider?: boolean }) {
  const t = useT();
  const onThisLink = new URL(url).origin === window.location.origin;
  return <div className={`items-center gap-3 px-5 pb-3.5 text-[12.5px] leading-5 text-muted ${divider ? "border-b border-line" : ""} ${onThisLink ? "hidden sm:flex" : "flex"}`}>
    <QrCode url={url} className="size-36" />
    <p>{t("settings.remoteAccess.scanQrPrompt")}</p>
  </div>;
}

/** Embed v3: browsers paired with this Threebot via the extension panel. Revoking drops their live sockets too. */
function BrowserDevicesSection() {
  const t = useT();
  const [devices, setDevices] = useState<PairedBrowser[] | null>(null);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const load = async () => {
    try { setDevices((await api.browserDevices()).devices); setError(""); setInfo(""); }
    catch (e) {
      // ARGUS-08: listing pairings is cookie-only, so from inside the paired panel this
      // 401 is expected — explain it instead of showing a generic load error.
      const status = (e as { status?: number }).status;
      if (status === 401) {
        const session = await api.session().catch(() => null);
        if (session?.device === "valid") {
          setDevices([]);
          setInfo(t("browserEmbed.manageFromTab"));
          setError("");
          return;
        }
      }
      setError(t("browserEmbed.loadFailed"));
    }
  };
  useEffect(() => { void load(); }, []);
  const revoke = async (id: string) => {
    setBusyId(id);
    try { await api.revokeBrowserDevice(id); await load(); }
    catch { setError(t("browserEmbed.revokeFailed")); }
    finally { setBusyId(null); }
  };
  const when = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : "—");
  return (
    <Group title={t("browserEmbed.pairedBrowsers")}>
      {error && <p role="alert" className="mb-3 text-[13px] text-danger">{error}</p>}
      {info && <p role="status" className="mb-3 text-[13px] leading-5 text-muted">{info}</p>}
      {devices === null && !error && <div className="grid h-16 place-items-center"><Spinner /></div>}
      {devices?.length === 0 && <p className="pb-3 text-[13px] leading-5 text-muted">{t("browserEmbed.pairedEmpty")}</p>}
      <p className="mb-3 text-[12.5px] leading-5 text-muted">{t("browserEmbed.revokeNote")}</p>
      {devices?.map((d) => (
        <Row key={d.id} title={d.label} desc={<>
          <span className="font-mono text-[11.5px]">{d.extensionOrigin}</span>
          <span className="block">{t("browserEmbed.created", { when: when(d.createdAt) })} · {t("browserEmbed.lastUsed", { when: when(d.lastUsedAt) })}</span>
        </>}>
          <Pill variant="soft" disabled={busyId !== null} onClick={() => void revoke(d.id)}>{busyId === d.id ? "…" : t("browserEmbed.revoke")}</Pill>
        </Row>
      ))}
    </Group>
  );
}

/** Settings → Remote access: the one-click Tailscale and Cloudflare setups. */
export function RemoteAccessPane() {
  const t = useT();
  const myBrowserLabOn = useApp((s) => Boolean(s.settings?.beta?.myBrowser));
  const [state, setState] = useState<AccessState | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [wizard, setWizard] = useState(false);
  const errorMessage = (error: unknown) => (error instanceof Error ? error.message : t("common.error"));

  const load = async () => {
    try { setState(await api.access()); setError(""); } catch (e) { setError(errorMessage(e)); }
  };
  /** After a change that failed: what is really on, with the reason left on screen. */
  const reread = async () => {
    try { setState(await api.access()); } catch { /* the failure already shows */ }
  };
  useEffect(() => { void load(); }, []);

  const act = async (name: string, run: () => Promise<AccessState>) => {
    setBusy(name);
    try { setState(await run()); setError(""); }
    catch (e) { setError(errorMessage(e)); void reread(); }
    finally { setBusy(null); }
  };

  if (!state) return <>{error ? <p role="alert" className="text-[13px] text-danger">{error}</p> : <div role="status" className="grid h-24 place-items-center"><Spinner /></div>}</>;
  const passwordRow = (
    <Row title={<TitleWithHelp topic="password">{t("settings.remoteAccess.passwordTitle")}</TitleWithHelp>} desc={state.password.fromEnv ? t("settings.remoteAccess.passwordFromEnv") : state.password.set ? t("settings.remoteAccess.passwordSetDesc") : state.localOnly ? t("settings.remoteAccess.passwordLocalOnly") : t("settings.remoteAccess.passwordRequiredDesc")}>
      {!state.password.fromEnv && <form className="flex max-w-full flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); const value = password; setPassword(""); void act("password", () => api.setPassword(value)); }}>
        <input type="password" autoComplete="new-password" aria-label={state.password.set ? t("settings.remoteAccess.newPasswordPlaceholder") : t("settings.remoteAccess.passwordPlaceholder")} placeholder={state.password.set ? t("settings.remoteAccess.newPasswordPlaceholder") : t("settings.remoteAccess.passwordPlaceholder")} minLength={8} required value={password} onChange={(e) => setPassword(e.target.value)} className="settings-input w-40" />
        <Pill type="submit" variant="soft" disabled={busy !== null || password.length < 8}>{busy === "password" ? t("common.saving") : t("common.save")}</Pill>
      </form>}
    </Row>
  );
  if (state.localOnly) return <>
    <p className="mb-5 text-[13px] leading-5 text-muted">{t("settings.remoteAccess.localOnlyNote")}</p>
    {error && <p role="alert" className="mb-4 text-[13px] text-danger">{error}</p>}
    <Group title={t("settings.remoteAccess.localSignIn")}>{passwordRow}</Group>
    {myBrowserLabOn && <BrowserDevicesSection />}
  </>;
  const ts = state.tailscale, tunnel = state.tunnel;

  const tsError = !ts.running ? ts.error?.trim() : "";
  let tsDesc: React.ReactNode, tsAction: React.ReactNode = null;
  if (ts.fromEnv) tsDesc = <>{t("settings.remoteAccess.tailscaleFromEnv")}{ts.url && <Address url={ts.url} />}{tsError && <span className="mt-1 block break-words font-mono text-[11.5px]">{tsError}</span>}</>;
  else if (!ts.installed) { tsDesc = t("settings.remoteAccess.tailscaleNotInstalled"); tsAction = <Link href="https://tailscale.com/download">{t("settings.remoteAccess.tailscaleGet")}</Link>; }
  else if (ts.needsLogin) { tsDesc = t("settings.remoteAccess.tailscaleNeedsLogin"); tsAction = ts.authUrl ? <Link href={ts.authUrl}>{t("common.signIn")}</Link> : <span className="text-[12.5px] text-muted">{t("settings.remoteAccess.openTailscaleSignIn")}</span>; }
  else if (!ts.running) tsDesc = tsError
    ? <>{t("settings.remoteAccess.tailscaleUnreachable")}<span className="mt-1 block break-words font-mono text-[11.5px]">{tsError}</span></>
    : t("settings.remoteAccess.tailscaleNotRunning");
  else if (!ts.https) { tsDesc = t("settings.remoteAccess.tailscaleHttpsOff"); tsAction = <Link href="https://login.tailscale.com/admin/dns">{t("settings.remoteAccess.tailscaleTurnOnHttps")}</Link>; }
  else if (ts.enabled && ts.url) {
    tsDesc = <>{ts.serving === false ? t("settings.remoteAccess.tailscaleNotServingLink") : t("settings.remoteAccess.tailscaleOnlyUsers", { users: ts.users.join(", ") })}<Address url={ts.url} /></>;
    tsAction = <Pill variant="soft" disabled={busy !== null} onClick={() => void act("tailscale", () => api.tailscale(false))}>{busy === "tailscale" ? t("common.turningOff") : t("common.turnOff")}</Pill>;
  } else {
    tsDesc = ts.login ? t("settings.remoteAccess.tailscalePrivateLink", { user: ts.login }) : t("settings.remoteAccess.tailscalePrivateLinkNoUser");
    tsAction = <Pill disabled={busy !== null} onClick={() => void act("tailscale", () => api.tailscale(true))}>{busy === "tailscale" ? t("common.settingUp") : t("common.turnOn")}</Pill>;
  }

  // The shared URL rides on the Tailscale link, so it is only offered once that link is on.
  const service = (ts.fromEnv || ts.enabled) && ts.running && ts.https && ts.service?.supported ? ts.service : null;
  let serviceDesc: React.ReactNode = null;
  if (service) {
    const label = service.name.replace(/^svc:/, "");
    if (!service.enabled) serviceDesc = <>{t("settings.remoteAccess.serviceNotEnabled")}
      {!service.tagged && <><span className="mt-1 block">{t("settings.remoteAccess.serviceTaggedOnly")}</span>
        <span className="mt-2 flex text-fg"><Link href="https://login.tailscale.com/admin/machines">{t("settings.pane.machines")}</Link></span></>}</>;
    else if (!service.serving) serviceDesc = <>{t("settings.remoteAccess.serviceNotServing")}{service.url && <Address url={service.url} />}</>;
    else if (!service.approved) serviceDesc = <>{t("settings.remoteAccess.serviceWaitingBefore")} <code>{label}</code> {t("settings.remoteAccess.serviceWaitingAfter")}{service.url && <Address url={service.url} />}
      <span className="mt-2 flex flex-wrap items-center gap-2 text-fg"><Link href="https://login.tailscale.com/admin/services">{t("settings.remoteAccess.servicesLink")}</Link>
        <Pill variant="soft" disabled={busy !== null} onClick={() => void act("check", api.access)}>{busy === "check" ? t("common.checking") : t("common.checkAgain")}</Pill></span></>;
    else serviceDesc = <>{t("settings.remoteAccess.serviceReady")}{service.url && <Address url={service.url} />}</>;
  }

  return <>
    <p className="mb-3 text-[13px] leading-5 text-muted">{t("settings.remoteAccess.intro")}</p>
    <div className="remote-access-guide mb-5 flex flex-wrap items-center gap-2 rounded-xl bg-active px-3.5 py-3 text-[12.5px] text-muted">
      <span className="min-w-0 flex-1">{t("settings.remoteAccess.guideNote")}<HelpTip topic="connectionTypes" /></span>
      <Pill variant="soft" onClick={() => useApp.setState({ settingsPane: "machines" })}>{t("settings.remoteAccess.compareTypes")}</Pill>
      <Pill onClick={() => setWizard(true)}><Compass size={14} aria-hidden="true" />{t("common.guidedSetup")}</Pill>
    </div>
    {wizard && <RemoteSetupWizard initialGoal="remote" onClose={() => { setWizard(false); void load(); }} />}
    {error && <p role="alert" className="mb-4 rounded-xl bg-danger/10 px-3.5 py-3 text-[13px] text-danger">{error}</p>}
    <Group title={t("settings.remoteAccess.tailscaleGroup")}>
      <Row title={<TitleWithHelp topic="tailscale">Tailscale</TitleWithHelp>} desc={tsDesc}>
        {tsAction}
        {!ts.enabled && !ts.fromEnv && <IconButton type="button" onClick={() => void act("check", api.access)} aria-label={t("common.checkAgain")} title={t("common.checkAgain")} className="size-8"><RefreshCw size={14} /></IconButton>}
      </Row>
      {(ts.fromEnv || (ts.enabled && ts.https)) && ts.serving !== false && ts.url && <ScanLink url={ts.url} divider={Boolean(service)} />}
      {service && <Row title={<TitleWithHelp topic="tailscaleService">{t("settings.remoteAccess.tailscaleFailover")}</TitleWithHelp>} desc={serviceDesc}>
        <Switch checked={service.enabled} onChange={(on) => void act("service", () => api.tailscaleService(on))} label={t("settings.remoteAccess.sharedFailoverUrl")} busy={busy === "service"} disabled={busy !== null} />
      </Row>}
    </Group>
    <Group title={t("settings.remoteAccess.cloudflareAccessGroup")}>
      <Row title={<TitleWithHelp topic="cloudflareAccess">{t("settings.remoteAccess.cloudflareAccessTitle")}</TitleWithHelp>} desc={state.cloudflareAccess ? <>{t("settings.remoteAccess.cloudflareAccessOn", { emails: state.cloudflareAccess.emails.join(", ") })}{state.cloudflareAccess.url && <Address url={state.cloudflareAccess.url} />}</> : t("settings.remoteAccess.cloudflareAccessDesc")}>
        {!state.cloudflareAccess && <Link href={ACCESS_GUIDE}>{t("common.guide")}</Link>}
      </Row>
      {state.cloudflareAccess?.url && <ScanLink url={state.cloudflareAccess.url} />}
    </Group>
    <Group title={t("settings.remoteAccess.cloudflareLinkGroup")}>
      {passwordRow}
      <Row title={<TitleWithHelp topic="cloudflareLink">{t("settings.remoteAccess.cloudflareLinkTitle")}</TitleWithHelp>} desc={(tunnel.url ? undefined : tunnel.error ?? (tunnel.enabled ? t("settings.remoteAccess.cloudflareRestarting") : t("settings.remoteAccess.cloudflareLinkDesc")))}>
        {tunnel.enabled
          ? <Pill variant="soft" disabled={busy !== null} onClick={() => void act("tunnel", () => api.tunnel(false))}>{busy === "tunnel" ? t("common.turningOff") : t("common.turnOff")}</Pill>
          : <Pill disabled={busy !== null || !state.password.set} title={state.password.set ? undefined : t("settings.remoteAccess.setPasswordFirst")} onClick={() => void act("tunnel", () => api.tunnel(true))}>{busy === "tunnel" ? (tunnel.available ? t("common.starting") : t("settings.remoteAccess.downloadingCloudflared")) : t("common.turnOn")}</Pill>}
      </Row>
      {tunnel.url && <div className="px-5 pb-3.5 text-[12.5px] text-muted">{t("settings.remoteAccess.publicLinkSignInNote")}<Address url={tunnel.url} /></div>}
      {!state.landingOnly && tunnel.enabled && tunnel.url && <ScanLink url={tunnel.url} />}
    </Group>
    {myBrowserLabOn && <BrowserDevicesSection />}
  </>;
}
