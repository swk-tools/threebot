import { useContext, useEffect, useState } from "react";
import { api, type SystemInfo } from "../../lib/api";
import { setKeyboardShortcutsMode, useKeyboardShortcutsMode, type KeyboardShortcutsMode } from "../../lib/shortcuts";
import { activeThemeLabel, applyThemePreferences, resolveThemePreferences, saveThemePreferences } from "../../lib/themeEngine";
import { saveVoiceSettings } from "../../lib/voiceChat";
import { LOCALE_LIST, useLocale, useT } from "../../i18n";
import { toast, useApp } from "../../store";
import { ReportBugLink } from "../FeedbackCard";
import { Group, Row, Select } from "../SettingsParts";
import { UsageStatsPane } from "../UsageStats";
import { Pill, Switch } from "../ui";
import { useVoiceSettings, voiceLanguageOptions } from "../voiceSettings";
import { SettingsSave } from "./SettingsContext";
import type { ThemeAppearance } from "../../../../shared/theme-preferences.mts";
import type { Settings } from "../../lib/types";

export function GrokGeneralPane({ s, onPane }: { s: Settings; onPane: (pane: string) => void }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const { locale, setLocale } = useLocale();
  const shortcutsMode = useKeyboardShortcutsMode();
  const voiceSettings = useVoiceSettings();
  const voiceTranscription = useApp((state) => state.runtimeFeatures.voiceTranscription);
  const activeBotColor = useApp((state) =>
    state.selected ? (state.bots[state.selected]?.color ?? state.historicalBots[state.selected]?.color ?? null) : null,
  );
  const [prefs, setPrefs] = useState(() => resolveThemePreferences({ theme: s.theme, palette: s.palette }));
  const [sysInfo, setSysInfo] = useState<SystemInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  useEffect(() => {
    let live = true;
    api.system().then((info) => { if (live) setSysInfo(info); }).catch(() => {});
    return () => { live = false; };
  }, []);

  const knownTimezones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  const tzs = [...new Set([s.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone, "UTC", ...knownTimezones])].filter(Boolean);
  const languageOptions = LOCALE_LIST.map((item): [string, string] => [
    item.code,
    item.nativeName === item.englishName ? item.nativeName : `${item.nativeName} (${item.englishName})`,
  ]);
  const shortcutOptions: readonly (readonly [KeyboardShortcutsMode, string])[] = [
    ["auto", t("settings.general.keyboardShortcutsAuto")],
    ["always", t("settings.general.keyboardShortcutsAlways")],
    ["off", t("settings.general.keyboardShortcutsOff")],
  ];

  const changeTheme = (appearance: ThemeAppearance) => {
    const next = saveThemePreferences({ ...prefs, appearance });
    setPrefs(next);
    applyThemePreferences(next, { activeBotColor, accent: s.accent });
    window.dispatchEvent(new Event("threebot:theme-prefs-changed"));
    void save({ theme: appearance });
  };

  const changeLocale = (next: string) => {
    setLocale(next);
    void save({ locale: next }).catch(() => {});
  };

  const checkUpdates = async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      const info = await api.system(true);
      setSysInfo(info);
      if (info.updateAvailable && info.latest) {
        onPane("updates");
      } else {
        toast("You're up to date");
      }
    } catch {
      onPane("updates");
    } finally {
      setCheckingUpdate(false);
    }
  };

  const versionTitle = sysInfo?.version ? `Version ${sysInfo.version}` : t("settings.pane.updates");
  const versionDesc = sysInfo?.updateAvailable && sysInfo.latest
    ? `v${sysInfo.latest.version} available`
    : undefined;

  return (
    <>
      <Group title={t("settings.pane.appearance")}>
        <Row title="Theme">
          <Select<ThemeAppearance>
            label="Theme"
            value={prefs.appearance}
            onChange={changeTheme}
            options={[
              ["system", "Follow system"],
              ["light", t("settings.appearance.themeLight")],
              ["dark", t("settings.appearance.themeDark")],
            ]}
          />
        </Row>
        <Row title="Accent">
          <Select<"bot" | "black">
            label="Accent"
            value={s.accent === "black" ? "black" : "bot"}
            onChange={(accent) => void save({ accent })}
            options={[
              ["bot", t("settings.appearance.accentBot")],
              ["black", t("settings.appearance.accentBlack")],
            ]}
          />
        </Row>
        <Row title={t("settings.language.title")}>
          <Select label={t("settings.language.title")} value={locale} onChange={changeLocale} options={languageOptions} />
        </Row>
        <Row title="Theme & style" desc={activeThemeLabel(prefs)}>
          <Pill variant="soft" onClick={() => onPane("appearance")}>Customize…</Pill>
        </Row>
      </Group>

      <Group title="Input">
        <Row title={t("settings.timezone.title")}>
          <Select
            label={t("settings.timezone.title")}
            value={s.timezone || ""}
            onChange={(v) => void save({ timezone: v })}
            options={[["", t("settings.timezone.computerDefault")], ...tzs.map((z): [string, string] => [z, z])]}
          />
        </Row>
        <Row title={t("settings.general.keyboardShortcuts")}>
          <Select label={t("settings.general.keyboardShortcuts")} value={shortcutsMode} onChange={setKeyboardShortcutsMode} options={shortcutOptions} />
        </Row>
        <Row title="Voice language">
          <Select
            label="Voice language"
            value={voiceSettings.lang}
            onChange={(lang) => saveVoiceSettings({ lang, voice: null })}
            options={voiceLanguageOptions()}
          />
        </Row>
        {voiceTranscription && (
          <Row title={t("settings.voice.t3DictationTitle")}>
            <Switch
              checked={voiceSettings.t3}
              onChange={(t3) => saveVoiceSettings({ t3 })}
              label={t("settings.voice.t3DictationTitle")}
            />
          </Row>
        )}
      </Group>

      <Group title={t("settings.pane.updates")}>
        <Row title={versionTitle} desc={versionDesc}>
          <Pill variant="soft" disabled={checkingUpdate} onClick={() => void checkUpdates()}>
            {checkingUpdate ? "Checking…" : sysInfo?.updateAvailable ? "Update…" : "Check for updates"}
          </Pill>
        </Row>
      </Group>

      <UsageStatsPane title={t("settings.general.privacyTitle")} />
      <p className="pl-3.5 text-[12.5px] text-muted">
        <ReportBugLink label={t("settings.general.reportBug")} />
      </p>
    </>
  );
}

export function GeneralPane({ s }: { s: Settings }) {
  const t = useT();
  const save = useContext(SettingsSave);
  const { locale, setLocale } = useLocale();
  const shortcutsMode = useKeyboardShortcutsMode();
  const knownTimezones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  const tzs = [...new Set([s.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone, "UTC", ...knownTimezones])].filter(Boolean);
  const languageOptions = LOCALE_LIST.map((item): [string, string] => [
    item.code,
    item.nativeName === item.englishName ? item.nativeName : `${item.nativeName} (${item.englishName})`,
  ]);
  const shortcutOptions: readonly (readonly [KeyboardShortcutsMode, string])[] = [
    ["auto", t("settings.general.keyboardShortcutsAuto")],
    ["always", t("settings.general.keyboardShortcutsAlways")],
    ["off", t("settings.general.keyboardShortcutsOff")],
  ];
  const changeLocale = (next: string) => {
    setLocale(next);
    void save({ locale: next }).catch(() => { /* Local preference is already persisted in localStorage. */ });
  };
  return (
    <>
      <Group>
        <Row title={t("settings.language.title")} desc={t("settings.language.desc")}>
          <Select label={t("settings.language.title")} value={locale} onChange={changeLocale} options={languageOptions} />
        </Row>
        <Row title={t("settings.timezone.title")} desc={t("settings.timezone.desc")}>
          <Select label={t("settings.timezone.title")} value={s.timezone || ""} onChange={(v) => save({ timezone: v })} options={[["", t("settings.timezone.computerDefault")], ...tzs.map((z): [string, string] => [z, z])]} />
        </Row>
        <Row title={t("settings.general.keyboardShortcuts")} desc={t("settings.general.keyboardShortcutsDesc")}>
          <Select label={t("settings.general.keyboardShortcuts")} value={shortcutsMode} onChange={setKeyboardShortcutsMode} options={shortcutOptions} />
        </Row>
      </Group>
      <UsageStatsPane title={t("settings.general.privacyTitle")} />
      <p className="pl-3.5 text-[12.5px] text-muted">
        <ReportBugLink label={t("settings.general.reportBug")} />
      </p>
    </>
  );
}
