import { useEffect, useId, useRef, useState } from "react";
import { useT } from "../i18n";
import { Pill } from "./ui";

/**
 * Approval page for Embed v3 pairing: opened by the extension panel in a normal tab
 * (`?pair-browser=1#ext=<extId>&n=<nonce>&c=<code>`). Allow creates the device with
 * this tab's cookie session (the server refuses device credentials here) and hands
 * the one-time credential to the extension via externally_connectable. The 4-char
 * code is the human cross-check that the tab approving is the panel asking.
 */
export function BrowserPairDialog() {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [failed, setFailed] = useState(false);
  const [manualToken, setManualToken] = useState<{ token: string; deviceId: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [closedHint, setClosedHint] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const manualTokenId = useId();

  // Capture once at mount: the app's boot navigation rewrites the URL (?bot=...) and
  // would otherwise drop the pair params (and this dialog) before the user clicks Allow.
  const [captured] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    // Fall back to the hash stashed at boot (main.tsx): when the approval tab starts
    // logged-out, boot navigation rewrites the URL before this dialog first mounts.
    let stash = "";
    try { stash = sessionStorage.getItem("tb-pair-browser-hash") ?? ""; } catch { /* ignore */ }
    const hashSource = window.location.hash || stash;
    const hash = new URLSearchParams(hashSource.replace(/^#/, ""));
    // Strip the one-time nonce from the URL fragment so it does not linger in browser history.
    if (window.location.hash && hash.has("n")) {
      try { window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`); } catch { /* ignore */ }
    }
    return { isPair: params.get("pair-browser") === "1" || Boolean(stash), extId: hash.get("ext") ?? "", nonce: hash.get("n") ?? "", code: hash.get("c") ?? "" };
  });
  const { isPair, extId, nonce, code } = captured;
  const active = isPair && /^[a-p]{32}$/.test(extId) && Boolean(nonce);

  const extensionOrigin = `chrome-extension://${extId}`;

  const clearStash = () => { try { sessionStorage.removeItem("tb-pair-browser-hash"); } catch { /* ignore */ } };

  const cancelManual = async () => {
    if (manualToken) {
      void fetch(`/api/browser-devices/${encodeURIComponent(manualToken.deviceId)}`, { method: "DELETE" }).catch(() => {});
      setManualToken(null);
    }
    clearStash();
    window.close();
    setClosedHint(true);
  };

  useEffect(() => {
    if (!active) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusables = () =>
      [...dialog.querySelectorAll<HTMLElement>('button:not([disabled]), textarea, input, [tabindex]:not([tabindex="-1"])')];
    focusables()[0]?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (!busy) void cancelManual();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, busy, manualToken]);

  if (!active) return null;

  const allow = async () => {
    setBusy(true);
    setFailed(false);
    let mintedId: string | null = null;
    try {
      const res = await fetch("/api/browser-devices", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: "Threebot Browser", extensionOrigin }),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok || !body || typeof body !== "object" || !("credential" in body) || !("deviceId" in body)) throw new Error("pair failed");
      const { credential, deviceId } = body as { credential: string; deviceId: string };
      mintedId = deviceId;
      // Unified one-click pairing: also mint a single-use My Browser bridge code so the
      // extension connects both the embedded Side Panel and the browser bridge in one step.
      let bridgeCode: string | undefined;
      try {
        const bridgeRes = await fetch("/api/browser-bridge/pairing-code", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        const bridgeBody: unknown = await bridgeRes.json().catch(() => null);
        if (bridgeRes.ok && bridgeBody && typeof bridgeBody === "object" && typeof (bridgeBody as { code?: unknown }).code === "string") {
          bridgeCode = (bridgeBody as { code: string }).code;
        }
      } catch { /* best-effort: embed pairing still succeeds */ }
      const runtime = (window as unknown as { chrome?: { runtime?: { sendMessage: (id: string, msg: unknown) => Promise<unknown> } } }).chrome?.runtime;
      if (runtime) {
        try {
          const reply = await runtime.sendMessage(extId, {
            type: "threebot:device-credential",
            v: 1,
            nonce,
            deviceId,
            credential,
            ...(bridgeCode ? { bridgeCode } : {}),
          });
          if (reply && typeof reply === "object" && (reply as { ok?: unknown }).ok === true) {
            clearStash();
            setDone(true);
            return;
          }
          // Extension explicitly rejected (e.g. bad_sender / bad_nonce) — revoke minted device and fail closed.
          throw new Error("extension rejected credential");
        } catch (err) {
          if (err instanceof Error && err.message === "extension rejected credential") throw err;
          // Fall through to manual one-time token for custom HTTPS domains outside externally_connectable.
        }
      }
      const payload = JSON.stringify({ v: 1, nonce, deviceId, credential, ...(bridgeCode ? { bridgeCode } : {}) });
      const encoded = btoa(payload).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      clearStash();
      setManualToken({ token: `tbpair1.${encoded}`, deviceId });
    } catch {
      if (mintedId) void fetch(`/api/browser-devices/${encodeURIComponent(mintedId)}`, { method: "DELETE" }).catch(() => {});
      clearStash();
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-app p-6">
      <div
        ref={dialogRef}
        className="w-full max-w-[420px] rounded-[22px] border border-line bg-elevated p-6"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <h1 id={titleId} className="text-[16px] font-medium">{t("browserEmbed.pairTitle")}</h1>
        <p className="mt-2 text-[13px] leading-5 text-muted">{t("browserEmbed.pairBody", { origin: extensionOrigin })}</p>
        {code && <p className="mt-3 font-mono text-[15px]" data-browser-pair-code="">{t("browserEmbed.pairCode", { code })}</p>}
        {done ? (
          <p className="mt-4 text-[13px] text-accent" role="status">{t("browserEmbed.pairDone")}</p>
        ) : closedHint ? (
          <p className="mt-4 text-[13px] text-muted" role="status">{t("browserEmbed.pairCancel")}</p>
        ) : manualToken ? (
          <div className="mt-4 space-y-3">
            <label htmlFor={manualTokenId} className="block text-[12.5px] leading-5 text-muted">
              Copy this one-time token and paste it in the Threebot Browser side panel to finish pairing on this domain:
            </label>
            <textarea
              id={manualTokenId}
              readOnly
              rows={3}
              value={manualToken.token}
              onFocus={(e) => e.currentTarget.select()}
              className="w-full rounded-xl border border-line bg-app p-2.5 font-mono text-[11px] leading-4 text-fg outline-none"
            />
            <div className="flex gap-2">
              <Pill
                variant="soft"
                onClick={() => {
                  void navigator.clipboard?.writeText(manualToken.token).then(() => setCopied(true)).catch(() => {});
                }}
              >
                {copied ? "Copied" : "Copy token"}
              </Pill>
              <Pill onClick={() => void cancelManual()}>{t("browserEmbed.pairCancel")}</Pill>
            </div>
          </div>
        ) : (
          <>
            {failed && <p className="mt-3 text-[13px] text-danger" role="alert">{t("browserEmbed.pairFailed")}</p>}
            <div className="mt-5 flex gap-2">
              <Pill variant="soft" disabled={busy} onClick={() => void allow()}>{busy ? "…" : t("browserEmbed.pairAllow")}</Pill>
              <Pill disabled={busy} onClick={() => void cancelManual()}>{t("browserEmbed.pairCancel")}</Pill>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
