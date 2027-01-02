// The Side Panel shell (frameless Threebot Browser onboarding + embedded Threebot chat +
// quiet top status strip with sliders settings toggle + inline drawer) and the standalone
// confirmation popup (#popup). Holds no rule and no secret.
import { useEffect, useId, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent } from "react";
import { createRoot } from "react-dom/client";
import type { ActionKind } from "./consequential.mts";
import { parseThreebotMessage, postToThreebot, type EmbedTheme, type ThreebotContext } from "./embed-bridge.mts";
import type { AskedQuestion, PairError, PanelMessage, PanelRequest, PanelState } from "./types.mts";

/** A question can't be allowed until it has been on screen this long, so a click meant for something else doesn't. */
export const ALLOW_AFTER_MS = 600;

const t = (key: string, ...values: string[]) => chrome.i18n.getMessage(key, values);
const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim().slice(0, 80);
const site = (host: string) => host.length > 80 ? `…${host.slice(-79)}` : host;

/** `abcde 12345` → `ABCDE-12345`. */
export function formatCode(input: string): string {
  const code = input.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 10);
  return code.length > 5 ? `${code.slice(0, 5)}-${code.slice(5)}` : code;
}

const PAIR_ERRORS: Record<PairError, string> = { address: "errAddress", code: "errCode", unreachable: "errUnreachable", outdated: "outdated" };
const ACTIONS: Record<ActionKind, string> = {
  pay: "askPay", delete: "askDelete", publish: "askPublish", send: "askSend",
  share: "askShare", submit: "askSubmit", unnamed: "askUnnamed", keyboard: "askKeyboard",
};

type Send = (request: PanelRequest) => void;

function IconSettings() {
  return (
    <svg className="tb-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M2.5 4.5h7M12 4.5h1.5M2.5 8h2M7 8h6.5M2.5 11.5h5M10 11.5h3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="10.75" cy="4.5" r="1.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="5.75" cy="8" r="1.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="8.75" cy="11.5" r="1.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function IconShield() {
  return (
    <svg className="tb-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3Z" />
      <path d="M12 8.5v4.2M12 16h.01" />
    </svg>
  );
}

function IconAlert() {
  return (
    <svg className="tb-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M10.3 3.9 2.4 17.5a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
      <path d="M12 9.5v4M12 17h.01" />
    </svg>
  );
}

function IconClock() {
  return (
    <svg className="tb-icon tb-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function IconTab() {
  return (
    <svg className="tb-icon tb-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M3 9h18" />
    </svg>
  );
}

function IconChevron({ open }: { open: boolean }) {
  return (
    <svg className="tb-icon tb-icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" style={{ transform: open ? "rotate(180deg)" : undefined }}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function themeCssVars(theme: EmbedTheme | undefined): CSSProperties | undefined {
  if (!theme) return undefined;
  const vars: Record<string, string> = { colorScheme: theme.dark ? "dark" : "light" };
  if (theme.bg) vars["--bg"] = theme.bg;
  if (theme.elevated) vars["--elevated"] = theme.elevated;
  if (theme.card) vars["--card"] = theme.card;
  if (theme.fg) vars["--fg"] = theme.fg;
  if (theme.muted) vars["--muted"] = theme.muted;
  if (theme.border) vars["--border"] = theme.border;
  if (theme.borderStrong) vars["--border-strong"] = theme.borderStrong;
  if (theme.danger) vars["--danger"] = theme.danger;
  if (theme.success) vars["--ready"] = theme.success;
  if (theme.dark) {
    vars["--primary-bg"] = theme.fg ?? "#f5f5f7";
    vars["--primary-fg"] = theme.bg ?? "#0b0b0d";
  } else {
    vars["--primary-bg"] = theme.fg ?? "#1b1830";
    vars["--primary-fg"] = theme.elevated ?? "#ffffff";
  }
  return vars as CSSProperties;
}

/** The service worker may be stopped and started again under us: connect again and keep the last state meanwhile. */
function useWorker(onShareResult?: (msg: Extract<PanelMessage, { type: "shareResult" }>) => void) {
  const [state, setState] = useState<PanelState | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [pairing, setPairing] = useState<{ busy: boolean; error: PairError | null }>({ busy: false, error: null });
  const [embedNotice, setEmbedNotice] = useState<string | null>(null);
  const port = useRef<chrome.runtime.Port | null>(null);
  const shareCb = useRef(onShareResult);
  shareCb.current = onShareResult;
  useEffect(() => {
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      const next = chrome.runtime.connect({ name: "panel" });
      next.onMessage.addListener((raw) => {
        const message = raw as PanelMessage;
        if (message.type === "state") { setReconnecting(false); setState(message.state); }
        else if (message.type === "pairResult") setPairing({ busy: false, error: message.result.ok ? null : message.result.error });
        else if (message.type === "embedTokenResult") {
          setEmbedNotice(message.result.ok ? null : "That pairing token is invalid or expired. Start again from Connect.");
        } else if (message.type === "shareResult") {
          shareCb.current?.(message);
        }
      });
      next.onDisconnect.addListener(() => {
        port.current = null;
        setReconnecting(true);
        setPairing((current) => current.busy ? { busy: false, error: "unreachable" } : current);
        if (!closed) retry = setTimeout(connect, 500);
      });
      port.current = next;
    };
    connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      port.current?.disconnect();
    };
  }, []);
  const send: Send = (request) => {
    if (!port.current) return;
    if (request.type === "pair") setPairing({ busy: true, error: null });
    if (request.type === "redeemEmbedToken" || request.type === "startEmbedPair") setEmbedNotice(null);
    port.current.postMessage(request);
  };
  return {
    state, reconnecting, pairing, embedNotice, setEmbedNotice, send,
    clearError: () => { setPairing((current) => ({ ...current, error: null })); setEmbedNotice(null); },
  };
}

export function Question({ question, send, disabled = false, popup = false }: { question: AskedQuestion; send: Send; disabled?: boolean; popup?: boolean }) {
  const titleId = useId(), detailId = useId();
  const deny = useRef<HTMLButtonElement>(null);
  const focusedId = useRef<string | null>(null);
  const [armed, setArmed] = useState(false);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    setArmed(false);
    focusedId.current = null;
    const arm = setTimeout(() => setArmed(true), ALLOW_AFTER_MS);
    const clock = setInterval(() => setNow(Date.now()), 500);
    setNow(Date.now());
    return () => { clearTimeout(arm); clearInterval(clock); };
  }, [question.id]);

  useEffect(() => {
    if (disabled) { focusedId.current = null; return; }
    if (focusedId.current === question.id) return;
    deny.current?.focus();
    focusedId.current = question.id;
  }, [question.id, disabled]);

  const answer = (yes: boolean) => {
    if (disabled) return;
    send({ type: "answer", id: question.id, yes });
  };

  useEffect(() => {
    if (disabled) return;
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      send({ type: "answer", id: question.id, yes: false });
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [question.id, disabled, send]);

  const bot = plain(question.bot.name), host = site(question.host);
  const title = question.type === "bot" ? t("askBot", bot)
    : question.type === "dialog" ? t("askDialog", bot, host)
    : t(ACTIONS[question.kind], bot, host);
  const quoted = question.type === "action" ? question.label : question.type === "dialog" ? question.text : "";
  const detail = question.type === "bot" ? t("askBotDetail", host) : quoted && t("pageSays", plain(quoted));
  const secondsLeft = Math.max(0, Math.ceil((question.expiresAt - now) / 1000));
  const Heading = popup ? "h1" : "h2";

  const onSectionKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || disabled || event.defaultPrevented) return;
    event.preventDefault();
    answer(false);
  };

  return (
    <section
      className={question.type === "bot" ? "card ask-card ask-bot" : "card ask-card"}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={detail ? detailId : undefined}
      onKeyDown={onSectionKeyDown}
    >
      <div className="ask-header">
        <span className="ask-icon" aria-hidden="true"><IconShield /></span>
        <Heading id={titleId} className="ask-title"><bdi>{title}</bdi></Heading>
      </div>
      {detail && (
        question.type === "bot"
          ? <p id={detailId} className="ask-detail"><bdi>{detail}</bdi></p>
          : <blockquote id={detailId} className="page-quote"><bdi>{detail}</bdi></blockquote>
      )}
      <p className="ask-timer"><IconClock /><span>{t("timeLeft", String(secondsLeft))}</span></p>
      <div className="ask-actions">
        <button ref={deny} type="button" className="tb-btn" disabled={disabled} onClick={() => answer(false)}>{t("deny")}</button>
        <button type="button" className="tb-btn tb-btn-primary" disabled={disabled || !armed} onClick={() => answer(true)}>{t(question.type === "bot" ? "allow" : "allowOnce")}</button>
      </div>
    </section>
  );
}

/** Request optional host permission for remote HTTPS Threebot origins before installing session DNR rules. */
async function requestOriginPermission(rawAddress: string): Promise<boolean> {
  const url = URL.parse(rawAddress.trim());
  if (!url) return false;
  if (url.protocol !== "https:") return true;
  const perms = (globalThis as { chrome?: typeof chrome }).chrome?.permissions;
  if (!perms?.request) return true;
  return perms.request({ origins: [`${url.origin}/*`] }).catch(() => false);
}

function Onboarding({ pairing, embedPendingCode, embedNotice, onPermissionDenied, defaultAddress, send, clearError, disabled = false, hasQuestion = false }: {
  pairing: { busy: boolean; error: PairError | null };
  embedPendingCode: string | null;
  embedNotice: string | null;
  onPermissionDenied: () => void;
  defaultAddress: string;
  send: Send;
  clearError: () => void;
  disabled?: boolean;
  hasQuestion?: boolean;
}) {
  const [address, setAddress] = useState(defaultAddress);
  const [code, setCode] = useState("");
  const [manualToken, setManualToken] = useState("");
  const [helpOpen, setHelpOpen] = useState(false);
  const [manualCodeOpen, setManualCodeOpen] = useState(false);
  const [manualTokenOpen, setManualTokenOpen] = useState(false);
  const addressId = useId(), codeId = useId(), errorId = useId(), manualTokenId = useId();
  const iconUrl = typeof chrome.runtime?.getURL === "function" ? chrome.runtime.getURL("icons/128.png") : "icons/128.png";

  const submitManual = (event: FormEvent) => {
    event.preventDefault();
    if (!disabled && !pairing.busy && address.trim() && code) send({ type: "pair", address, code });
  };

  const startOneClick = async () => {
    if (disabled || !address.trim()) return;
    const granted = await requestOriginPermission(address);
    if (!granted) {
      onPermissionDenied();
      return;
    }
    send({ type: "startEmbedPair", address: address.trim() });
  };

  const invalid = (which: "address" | "code") => pairing.error === which || undefined;

  if (embedPendingCode) {
    return (
      <section className="tb-onboarding" onKeyDown={(event) => { if (event.key === "Escape") clearError(); }}>
        <img className="tb-onboarding-icon" src={iconUrl} alt="" width={40} height={40} />
        <h1 className="tb-onboarding-title">Approve in Threebot</h1>
        <p className="tb-onboarding-lead">Confirm the connection in the Threebot tab that just opened.</p>
        <p className="tb-code" role="status">
          <span>Verification code</span>
          <strong>{embedPendingCode}</strong>
        </p>
        {embedNotice && (
          <div className="alert-box" role="alert"><IconAlert /><span>{embedNotice}</span></div>
        )}
        <div className="tb-onboarding-actions">
          <button type="button" className="tb-btn tb-btn-primary tb-btn-block" disabled={disabled || !address.trim()} onClick={() => void startOneClick()}>
            Open Threebot again
          </button>
          <button type="button" className="tb-btn tb-btn-block" disabled={disabled} onClick={() => send({ type: "clearEmbed" })}>
            Back
          </button>
        </div>
        <button
          type="button"
          className="tb-btn-link"
          aria-expanded={manualTokenOpen}
          onClick={() => setManualTokenOpen((v) => !v)}
        >
          Custom domain? Paste one-time token
        </button>
        {manualTokenOpen && (
          <div className="tb-onboarding-advanced">
            <label className="tb-field" htmlFor={manualTokenId}>
              <span>One-time pairing token</span>
              <input
                id={manualTokenId}
                className="tb-input tb-input-code"
                value={manualToken}
                onChange={(e) => setManualToken(e.target.value)}
                placeholder="tbpair1.…"
                spellCheck={false}
                autoComplete="off"
              />
            </label>
            <button
              type="button"
              className="tb-btn tb-btn-primary tb-btn-block"
              disabled={disabled || !manualToken.trim().startsWith("tbpair1.")}
              onClick={() => send({ type: "redeemEmbedToken", token: manualToken })}
            >
              Apply token
            </button>
          </div>
        )}
      </section>
    );
  }

  return (
    <form className="tb-onboarding" onSubmit={submitManual} onKeyDown={(event) => { if (event.key === "Escape") clearError(); }}>
      <img className="tb-onboarding-icon" src={iconUrl} alt="" width={40} height={40} />
      <h1 className="tb-onboarding-title">Connect your browser</h1>
      <p className="tb-onboarding-lead">Enter your Threebot address to connect in one click.</p>

      <label className="tb-field" htmlFor={addressId}>
        <span>{t("address")}</span>
        <input
          id={addressId}
          className="tb-input"
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          autoFocus={!hasQuestion}
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="https://… or http://127.0.0.1:3780"
          aria-invalid={invalid("address")}
          aria-describedby={pairing.error ? errorId : undefined}
        />
      </label>

      <p className="tb-hint">{t("pairIntro")}</p>

      {embedNotice && (
        <div className="alert-box" role="alert"><IconAlert /><span>{embedNotice}</span></div>
      )}

      <button type="button" className="tb-btn tb-btn-primary tb-btn-block" disabled={disabled || !address.trim()} onClick={() => void startOneClick()}>
        Connect with Threebot
      </button>

      <button
        type="button"
        className="tb-btn-link"
        aria-expanded={helpOpen}
        onClick={() => setHelpOpen((v) => !v)}
      >
        Where do I get the address?
      </button>
      {helpOpen && (
        <div className="tb-onboarding-advanced">
          <p className="tb-hint">
            Open Threebot, go to Settings → Machines → My Browser, and copy your Threebot address (local or Tailscale).
          </p>
        </div>
      )}

      <button
        type="button"
        className="tb-btn-link"
        aria-expanded={manualCodeOpen}
        onClick={() => setManualCodeOpen((v) => !v)}
      >
        Manual setup with code (advanced)
      </button>
      {manualCodeOpen && (
        <div className="tb-onboarding-advanced">
          <label className="tb-field" htmlFor={codeId}>
            <span>{t("code")}</span>
            <input
              id={codeId}
              className="tb-input tb-input-code"
              value={code}
              onChange={(event) => setCode(formatCode(event.target.value))}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="XXXXX-XXXXX"
              aria-invalid={invalid("code")}
              aria-describedby={pairing.error ? errorId : undefined}
            />
          </label>
          {pairing.error && (
            <div id={errorId} className="alert-box" role="alert">
              <IconAlert />
              <span>{t(PAIR_ERRORS[pairing.error])}</span>
            </div>
          )}
          <button type="submit" className="tb-btn tb-btn-block" disabled={disabled || pairing.busy || !address.trim() || !code}>
            {t(pairing.busy ? "connecting" : "pair")}
          </button>
        </div>
      )}
    </form>
  );
}

/** The tab in view in this window, to offer adding it to a group and to inform BrowserShareBar. */
function useActiveTab(revision: unknown): chrome.tabs.Tab | null {
  const [tab, setTab] = useState<chrome.tabs.Tab | null>(null);
  const [switches, setSwitches] = useState(0);
  useEffect(() => {
    const changed = () => setSwitches((count) => count + 1);
    chrome.tabs.onActivated.addListener(changed);
    return () => chrome.tabs.onActivated.removeListener(changed);
  }, []);
  useEffect(() => {
    let live = true;
    void chrome.tabs.query({ active: true, currentWindow: true }).then(([found]) => { if (live) setTab(found ?? null); });
    return () => { live = false; };
  }, [revision, switches]);
  return tab;
}

function Group({ group, tab, send, disabled = false }: { group: PanelState["groups"][number]; tab: chrome.tabs.Tab | null; send: Send; disabled?: boolean }) {
  const id = useId();
  const bot = plain(group.bot), leaseId = group.leaseId;
  const url = URL.parse(tab?.url ?? "");
  const navigating = tab?.status === "loading" || Boolean(tab?.pendingUrl);
  const addable = tab?.id !== undefined && !navigating && (url?.protocol === "https:" || url?.protocol === "http:") && !group.tabs.some((held) => held.tabId === tab.id);
  const botHasControl = group.control === "bot";

  return (
    <li className="card" aria-labelledby={id}>
      <div className="group-head">
        <h3 id={id} className="group-bot"><bdi>{bot}</bdi></h3>
        <span className={botHasControl ? "badge badge-working" : "badge badge-human"}>
          {botHasControl ? t("botControls", bot) : t("youControl")}
        </span>
      </div>
      {group.tabs.length > 0 && (
        <ul className="tab-list">
          {group.tabs.map((held) => {
            const title = plain(held.title);
            const host = site(held.host);
            return (
              <li key={held.tabId} className="tab-item">
                <IconTab />
                <span className="tab-text">
                  <span className="tab-title"><bdi>{title || host}</bdi></span>
                  {title && host && (
                    <>
                      <span className="tab-sep" aria-hidden="true"> · </span>
                      <span className="tab-host" title={held.host}><bdi>{host}</bdi></span>
                    </>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {group.extraTabs > 0 && <p className="muted-note">{t("extraTabs", bot)}</p>}
      {group.problem && (
        <div className="alert-box" role="alert">
          <IconAlert />
          <div className="alert-body">
            <p>{t(group.problem === "tab_hidden" ? "hidden" : "iframeBlocked", bot)}</p>
            {group.problem === "tab_hidden" && (
              <div><button type="button" className="tb-btn tb-btn-compact" disabled={disabled} onClick={() => send({ type: "show", leaseId })}>{t("show")}</button></div>
            )}
          </div>
        </div>
      )}
      <div className="row">
        {botHasControl
          ? <button type="button" className="tb-btn tb-btn-primary tb-btn-compact" disabled={disabled} onClick={() => send({ type: "takeOver", leaseId })}>{t("takeOver")}</button>
          : <button type="button" className="tb-btn tb-btn-primary tb-btn-compact" disabled={disabled} onClick={() => send({ type: "handBack", leaseId })}>{t("handBack")}</button>}
        <button type="button" className="tb-btn tb-btn-danger tb-btn-compact" disabled={disabled} onClick={() => send({ type: "stop", leaseId })}>{t("stop")}</button>
      </div>
      {addable && (
        <div className="add-tab-zone">
          <button type="button" className="tb-btn tb-btn-compact" disabled={disabled} aria-describedby={`${id}-note`} onClick={() => send({ type: "addTab", leaseId, tabId: tab.id!, expectedOrigin: url!.origin })}>
            {t("addTab", bot)}
          </button>
          <p id={`${id}-note`} className="muted-note"><bdi>{t("addTabNote", bot, url!.host)}</bdi></p>
        </div>
      )}
    </li>
  );
}

const LAST_THEME_STORAGE_KEY = "lastEmbedTheme";

export function Panel({ popup = false }: { popup?: boolean }) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const settingsBtnRef = useRef<HTMLButtonElement>(null);
  const embedOriginRef = useRef("");
  const { state, reconnecting, pairing, embedNotice, setEmbedNotice, send, clearError } = useWorker((res) => {
    if (!embedOriginRef.current || !iframeRef.current?.contentWindow) return;
    postToThreebot(iframeRef.current.contentWindow, embedOriginRef.current, {
      v: 1,
      type: "ext:share-result",
      id: res.id,
      ok: res.ok,
      ...(res.leaseId ? { taskId: res.leaseId } : {}),
      ...(res.origin ? { origin: res.origin } : {}),
      ...(res.error ? { error: res.error } : {}),
    });
  });
  const tab = useActiveTab(state);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [embedCtx, setEmbedCtx] = useState<ThreebotContext | null>(null);
  const [cachedTheme, setCachedTheme] = useState<EmbedTheme | undefined>(undefined);
  const [iframeReady, setIframeReady] = useState(false);
  const botsId = useId(), groupsId = useId();

  // Restore last synced Threebot theme immediately on panel mount to avoid light/dark flash.
  useEffect(() => {
    const area = (globalThis as { chrome?: typeof chrome }).chrome?.storage?.local;
    if (!area?.get) return;
    void area.get(LAST_THEME_STORAGE_KEY).then((data) => {
      const saved = data[LAST_THEME_STORAGE_KEY] as EmbedTheme | undefined;
      if (saved && typeof saved.dark === "boolean") setCachedTheme(saved);
    }).catch(() => {});
  }, []);

  // Persist theme whenever Threebot publishes an updated theme context.
  useEffect(() => {
    if (!embedCtx?.theme) return;
    setCachedTheme(embedCtx.theme);
    const area = (globalThis as { chrome?: typeof chrome }).chrome?.storage?.local;
    void area?.set({ [LAST_THEME_STORAGE_KEY]: embedCtx.theme }).catch(() => {});
  }, [embedCtx?.theme]);

  // Keyboard Escape closes the inline settings drawer and returns focus cleanly to the trigger button.
  useEffect(() => {
    if (!drawerOpen || state?.question) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setDrawerOpen(false);
      settingsBtnRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen, state?.question]);

  const embedOrigin = state?.embed?.paired ? state.embed.origin : "";
  embedOriginRef.current = embedOrigin;

  useEffect(() => {
    setIframeReady(false);
  }, [embedOrigin]);

  // Wire closed exact-origin postMessage bridge with the embedded Threebot iframe.
  useEffect(() => {
    if (!embedOrigin) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== embedOrigin || event.source !== iframeRef.current?.contentWindow) return;
      const msg = parseThreebotMessage(event.data);
      if (!msg) return;
      if (msg.type === "threebot:ready") {
        setIframeReady(true);
        postToThreebot(iframeRef.current?.contentWindow, embedOrigin, { v: 1, type: "ext:hello", protocol: 1 });
      } else if (msg.type === "threebot:context") {
        setEmbedCtx({ bot: msg.bot, threadId: msg.threadId, mcp: msg.mcp, locale: msg.locale, theme: msg.theme });
      } else if (msg.type === "threebot:share-request") {
        const match = state?.groups.find((g) => (g.botSlug && g.botSlug === msg.bot) || g.bot.toLowerCase() === msg.bot.toLowerCase());
        if (match) {
          send({ type: "shareTab", id: msg.id, leaseId: match.leaseId, tabId: msg.tabId, expectedOrigin: msg.expectedOrigin });
        } else {
          postToThreebot(iframeRef.current?.contentWindow, embedOrigin, { v: 1, type: "ext:share-result", id: msg.id, ok: false, error: "bot_not_enabled" });
        }
      } else if (msg.type === "threebot:share-cancel") {
        const match = state?.groups.find((g) => g.leaseId === msg.taskId);
        if (match) send({ type: "stop", leaseId: match.leaseId });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [embedOrigin, state?.groups, send]);

  // Publish active tab & active leases to the embedded Threebot iframe (drives BrowserShareBar).
  useEffect(() => {
    if (!embedOrigin || !iframeReady || !iframeRef.current?.contentWindow) return;
    const url = URL.parse(tab?.url ?? "");
    const shareable = tab?.id !== undefined && (url?.protocol === "https:" || url?.protocol === "http:") && tab.status !== "loading" && !tab.pendingUrl;
    if (tab?.id !== undefined) {
      postToThreebot(iframeRef.current.contentWindow, embedOrigin, {
        v: 1,
        type: "ext:activeTab",
        tabId: tab.id,
        origin: url?.origin ?? "",
        host: url?.host ?? "",
        titleUntrusted: plain(tab.title ?? ""),
        shareable,
      });
    }
    postToThreebot(iframeRef.current.contentWindow, embedOrigin, {
      v: 1,
      type: "ext:tasks",
      tasks: (state?.groups ?? []).map((g) => ({
        taskId: g.leaseId,
        bot: g.botSlug || g.bot,
        kind: "group",
        host: g.tabs[0]?.host ?? "",
        state: g.control === "human" ? "human" : "running",
      })),
    });
  }, [embedOrigin, iframeReady, tab, state?.groups]);

  if (!state) {
    return (
      <main className={popup ? "shell shell-popup" : "shell"}>
        <div className="scroll-body"><p className="muted-note" role="status">{t("connecting")}</p></div>
      </main>
    );
  }

  if (popup) {
    return (
      <main className="shell shell-popup" style={themeCssVars(embedCtx?.theme)}>
        {reconnecting && <p className="muted-note" role="status">{t("connecting")}</p>}
        {state.question && <Question key={state.question.id} question={state.question} send={send} disabled={reconnecting} popup />}
      </main>
    );
  }

  const paired = state.connection !== "unpaired" && state.connection !== "revoked";
  const shownConn = reconnecting ? "connecting" : state.connection;
  const embedded = Boolean(state.embed?.paired && embedOrigin);
  const showOnboarding = !embedded && (!paired || state.connection === "outdated");
  const activeGroup = state.groups[0] ?? null;

  const dotClass = reconnecting
    ? "dot"
    : activeGroup
      ? (activeGroup.control === "human" ? "dot dot-human" : "dot dot-working")
      : shownConn === "online" ? "dot dot-ready"
      : (shownConn === "revoked" || shownConn === "outdated") ? "dot dot-danger"
      : "dot";

  const stripClass = activeGroup && !reconnecting
    ? (activeGroup.control === "human" ? "tb-strip tb-strip-human" : "tb-strip tb-strip-working")
    : "tb-strip";

  const stripLabel = reconnecting
    ? t("connecting")
    : activeGroup
      ? (activeGroup.control === "bot" ? t("botControls", plain(activeGroup.bot)) : t("youControl"))
      : embedCtx?.bot
        ? `${plain(embedCtx.bot.name)} · ${t(shownConn)}`
        : (paired ? t(shownConn) : "Threebot Browser");

  const managementBody = (
    <>
      {state.connection === "revoked" && <div className="alert-box" role="alert"><IconAlert /><span>{t("revoked")}</span></div>}
      {paired && state.address && (
        <div className="row-between">
          <span className="muted-note grow" title={state.address}><bdi>{state.address}</bdi></span>
          <div className="row">
            {state.connection === "replaced" && <button type="button" className="tb-btn tb-btn-primary tb-btn-compact" disabled={reconnecting} onClick={() => send({ type: "resume" })}>{t("useHere")}</button>}
            {!embedded && (
              <button
                type="button"
                className="tb-btn tb-btn-primary tb-btn-compact"
                disabled={reconnecting}
                onClick={async () => {
                  const granted = await requestOriginPermission(state.address!);
                  if (!granted) {
                    setEmbedNotice("Site access permission is required to open Threebot in the side panel.");
                    return;
                  }
                  send({ type: "startEmbedPair", address: state.address! });
                }}
              >
                Open Threebot chat
              </button>
            )}
            <button type="button" className="tb-btn tb-btn-compact" disabled={reconnecting} onClick={() => send({ type: "unpair" })}>{t("unpair")}</button>
          </div>
        </div>
      )}
      {paired && embedNotice && (
        <div className="alert-box" role="alert"><IconAlert /><span>{embedNotice}</span></div>
      )}
      {(paired || state.groups.length > 0) && (
        <section className="section" aria-labelledby={groupsId}>
          <h2 id={groupsId} className="section-heading">{t("groups")}</h2>
          {state.groups.length === 0 ? (
            <div className="empty-card"><IconTab /><p>{t("noGroups")}</p></div>
          ) : (
            <>
              <ul className="group-list">
                {state.groups.map((group) => <Group key={group.leaseId} group={group} tab={tab} send={send} disabled={reconnecting} />)}
              </ul>
              {state.groups.length > 1 && (
                <button type="button" className="tb-btn tb-btn-danger tb-btn-block" disabled={reconnecting} onClick={() => send({ type: "stopAll" })}>{t("stopAll")}</button>
              )}
            </>
          )}
        </section>
      )}
      {state.bots.length > 0 && (
        <section className="section" aria-labelledby={botsId}>
          <h2 id={botsId} className="section-heading">{t("bots")}</h2>
          <ul className="card bots-card">
            {state.bots.map((bot) => {
              const name = plain(bot.name);
              return (
                <li key={`${bot.slug}\n${bot.instance}`} className="bot-row">
                  <span className="grow"><bdi>{name}</bdi></span>
                  <button type="button" className="tb-btn tb-btn-compact" disabled={reconnecting} onClick={() => send({ type: "forgetBot", slug: bot.slug, instance: bot.instance })}>
                    {t("forget", name)}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </>
  );

  const activeTheme = embedCtx?.theme ?? cachedTheme;
  const mcpMissingBot = embedded && !activeGroup && !reconnecting && embedCtx?.bot && (embedCtx.mcp === "missing" || embedCtx.mcp === "disabled")
    ? plain(embedCtx.bot.name)
    : null;

  return (
    <main className="shell" style={themeCssVars(activeTheme)}>
      {showOnboarding ? (
        <header className="tb-strip">
          <div className="tb-strip-row">
            <span className="tb-onboarding-brand">Threebot Browser</span>
            <button
              ref={settingsBtnRef}
              type="button"
              className={`tb-icon-btn ${drawerOpen ? "tb-icon-btn-active" : ""}`}
              aria-label="Settings"
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen((v) => !v)}
            >
              <IconSettings />
            </button>
          </div>
        </header>
      ) : (
        <header className={stripClass}>
          <div className="tb-strip-row">
            {embedded ? (
              <button type="button" className="tb-strip-toggle" aria-expanded={drawerOpen} onClick={() => setDrawerOpen((v) => !v)}>
                <span className={dotClass} aria-hidden="true" />
                <span className="tb-strip-label" role="status"><bdi>{stripLabel}</bdi></span>
                <IconChevron open={drawerOpen} />
              </button>
            ) : (
              <div className="tb-strip-static">
                <span className={dotClass} aria-hidden="true" />
                <span className="tb-strip-label" role="status"><bdi>{stripLabel}</bdi></span>
              </div>
            )}
            {embedded && activeGroup && (
              <div className="tb-strip-actions">
                {activeGroup.control === "bot"
                  ? <button type="button" className="tb-btn tb-btn-primary tb-btn-compact" disabled={reconnecting} onClick={() => send({ type: "takeOver", leaseId: activeGroup.leaseId })}>{t("takeOver")}</button>
                  : <button type="button" className="tb-btn tb-btn-primary tb-btn-compact" disabled={reconnecting} onClick={() => send({ type: "handBack", leaseId: activeGroup.leaseId })}>{t("handBack")}</button>}
                <button type="button" className="tb-btn tb-btn-danger tb-btn-compact" disabled={reconnecting} onClick={() => send({ type: "stop", leaseId: activeGroup.leaseId })}>{t("stop")}</button>
              </div>
            )}
            {embedded && (
              <button
                ref={settingsBtnRef}
                type="button"
                className={`tb-icon-btn ${drawerOpen ? "tb-icon-btn-active" : ""}`}
                aria-label="Settings"
                aria-expanded={drawerOpen}
                onClick={() => setDrawerOpen((v) => !v)}
              >
                <IconSettings />
              </button>
            )}
          </div>
          {mcpMissingBot && (
            <p className="tb-strip-subnote" role="status">
              <bdi>{mcpMissingBot} doesn’t have My Browser enabled yet — enable it in Bot settings → Tools.</bdi>
            </p>
          )}
        </header>
      )}

      {state.question && (
        <div className="question-slot">
          <Question key={state.question.id} question={state.question} send={send} disabled={reconnecting} />
        </div>
      )}

      {embedded ? (
        <>
          {drawerOpen && <div className="drawer">{managementBody}</div>}
          <iframe
            ref={iframeRef}
            className="embed-frame"
            src={`${embedOrigin}/?embed=sidepanel`}
            title="Threebot"
            allow="clipboard-write; microphone"
          />
        </>
      ) : showOnboarding ? (
        <div className="scroll-body">
          {reconnecting && <p className="muted-note" role="status">{t("connecting")}</p>}
          {state.connection === "revoked" && <div className="alert-box" role="alert"><IconAlert /><span>{t("revoked")}</span></div>}
          {state.connection === "outdated" && <div className="alert-box" role="alert"><IconAlert /><span>{t("outdated")}</span></div>}
          {drawerOpen && state.groups.length > 0 && managementBody}
          <Onboarding
            pairing={pairing}
            embedPendingCode={state.embed?.pendingCode ?? null}
            embedNotice={embedNotice}
            onPermissionDenied={() => setEmbedNotice("Site access permission is required to open Threebot in the side panel.")}
            defaultAddress={state.address ?? state.embed?.address ?? ""}
            send={send}
            clearError={clearError}
            disabled={reconnecting}
            hasQuestion={Boolean(state.question)}
          />
        </div>
      ) : (
        <div className="scroll-body">
          {managementBody}
        </div>
      )}
    </main>
  );
}

const root = document.getElementById("root");
if (root) {
  document.documentElement.lang = chrome.i18n.getUILanguage();
  createRoot(root).render(<Panel popup={location.hash === "#popup"} />);
}
