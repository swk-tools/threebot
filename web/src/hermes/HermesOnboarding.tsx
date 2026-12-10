// Onboarding for Hermes users: Threebot works with only Hermes gateways, no T3 Code needed.
import { Pill } from "../components/ui";
import { Avatar } from "../components/Avatar";
import { useT } from "../i18n";
import { openDialog, useApp } from "../store";

export function openHermesSettings() {
  useApp.setState({ settingsPane: "hermes" });
  openDialog("settings");
}

/** On the first-run setup screen, beside "Install T3 Code". */
export function HermesSetupCard() {
  const t = useT();
  return (
    <section className="mt-4 rounded-2xl border border-line bg-card p-5" data-hermes-onboarding="">
      <div className="flex items-start gap-3">
        <Avatar shape="ball" color="purple" size={36} />
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold">{t("hermes.welcome.title")}</h2>
          <p className="mt-1 text-[13px] text-muted">{t("hermes.welcome.body")}</p>
          <Pill className="mt-3" onClick={openHermesSettings}>{t("hermes.welcome.action")}</Pill>
        </div>
      </div>
    </section>
  );
}

/** On the Welcome screen. */
export function HermesConnectPill() {
  const t = useT();
  return <Pill variant="soft" className="h-10 px-5 text-[14px]" onClick={openHermesSettings}>{t("hermes.welcome.action")}</Pill>;
}
