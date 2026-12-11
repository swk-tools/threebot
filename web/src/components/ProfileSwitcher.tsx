import { useEffect, useState } from "react";
import { Check, Plus, Settings2, UserRound } from "lucide-react";
import { api, type ProfileConnection, type ProfileDirectory } from "../lib/api";
import { useT, type TranslateFn } from "../i18n";
import { toast, useApp } from "../store";
import { optionalView } from "./optionalView";
import { Menu, RoundButton } from "./ui";
import { ProfileIcon, profileDestination, type ProfilePane } from "./ProfileIcon";

// Managing profiles is a dialog; it loads when opened.
const ProfileManager = optionalView(() => import("./ProfileManager").then((module) => module.ProfileManager));

const STARTUP_KEY = "threebot.profile-picker-on-startup";
function readStartup() {
  try { return window.localStorage.getItem(STARTUP_KEY) === "true"; } catch { return false; }
}

function statusDot(connection: ProfileConnection | undefined, t: TranslateFn) {
  if (!connection) return null;
  const offline = connection.gateway === "unavailable" || connection.status === "offline";
  const online = connection.status === "connected" && connection.gateway !== "unavailable";
  const color = online ? "bg-success" : offline ? "bg-danger" : "bg-attention";
  const label = online ? t("common.online") : offline ? t("common.offline") : t("profiles.attentionNeeded");
  return <span aria-label={label} title={label} data-status={online ? "online" : offline ? "offline" : "attention"}
    className={`absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-1 ring-elevated ${color}`} />;
}

export function ProfileSwitcher() {
  const t = useT();
  const [directory, setDirectory] = useState<ProfileDirectory | null>(null);
  const [connections, setConnections] = useState<Record<string, ProfileConnection>>({});
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [pane, setPane] = useState<ProfilePane | null>(null);
  const [launch] = useState(() => new URL(window.location.href));
  const [startup, setStartup] = useState(() => readStartup());
  // Settings → Labs → User profiles: the default profile answers null while it's off, so ask again when it changes.
  const enabled = useApp(s => s.settings?.beta?.profiles === true);

  useEffect(() => {
    const request = new AbortController();
    void api.profiles(request.signal).then(result => {
      if (!result || !Array.isArray(result.entries)) { setDirectory(null); setPane(null); return; }
      setDirectory(result);
      if (result.current !== "personal") return;
      const url = new URL(location.href);
      const mode = launch.searchParams.get("profiles");
      if (mode === "manage" || mode === "add") setPane(mode);
      else if (mode !== "switch" && startup && !sessionStorage.getItem(STARTUP_KEY)
        && !launch.search && result.entries.filter(p => !p.archived).length > 1) setPane("pick");
      sessionStorage.setItem(STARTUP_KEY, "true");
      if (mode && url.searchParams.has("profiles")) {
        url.searchParams.delete("profiles");
        history.replaceState(history.state, "", url);
      }
    }).catch(() => {});
    return () => request.abort();
    // The startup option takes effect when a new browser tab opens the default profile.
  }, [enabled]);

  const current = directory?.entries.find(profile => profile.id === directory.current);
  if (!directory || !current) return null;
  const defaultProfile = directory.entries.find(profile => profile.id === "personal")!;
  const openManager = (mode: "manage" | "add") => {
    if (current.id === "personal") setPane(mode);
    else {
      const url = new URL(defaultProfile.url);
      url.searchParams.set("profiles", mode);
      window.open(url.href, "_blank", "noopener");
    }
  };
  const toggleStartup = (value: boolean) => {
    setStartup(value);
    localStorage.setItem(STARTUP_KEY, String(value));
  };

  return <>
    <RoundButton title={t("profiles.switcherTitle", { name: current.name })} aria-label={t("profiles.switcherAria", { name: current.name })}
      aria-haspopup="menu" aria-expanded={Boolean(menu)}
      className="shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      onClick={event => {
        const { left, bottom } = event.currentTarget.getBoundingClientRect();
        setMenu({ x: left, y: bottom + 5 });
        void api.profiles().then(next => {
          if (next && Array.isArray(next.entries)) setDirectory(next);
          else { setDirectory(null); setMenu(null); }
        }).catch(() => {});
        void api.profileConnections().then(res => {
          setConnections(res.connections ?? {});
        }).catch(() => {});
      }}>
      <ProfileIcon profile={current} small />
    </RoundButton>
    {menu && <Menu {...menu} onClose={() => setMenu(null)} items={[
      ...directory.entries.filter(profile => !profile.archived).map(profile => {
        const connection = connections[profile.id];
        const offline = connection && (connection.gateway === "unavailable" || connection.status === "offline");
        return {
          label: profile.name,
          detail: profile.id === current.id ? t("common.current") : offline ? t("common.offline") : undefined,
          icon: <span className="relative inline-flex items-center justify-center">
            {profile.id === current.id ? <Check size={14} /> : <UserRound size={14} />}
            {statusDot(connection, t)}
          </span>,
          disabled: profile.id === current.id,
          onSelect: () => location.assign(profileDestination(profile)),
        };
      }),
      "divider",
      { label: t("profiles.addTitle"), icon: <Plus size={14} />, onSelect: () => openManager("add") },
      { label: t("profiles.manageTitle"), icon: <Settings2 size={14} />, onSelect: () => openManager("manage") },
    ]} />}
    {pane && <ProfileManager onFail={() => { toast(t("profiles.firstOpenConnectionRequired")); setPane(null); }} pane={pane} setPane={setPane} directory={directory} setDirectory={setDirectory} startup={startup} setStartup={toggleStartup} />}
  </>;
}
