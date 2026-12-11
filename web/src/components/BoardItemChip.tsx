import { useEffect, type ReactNode } from "react";
import { Box, Check, CircleDot, FileText, FolderGit2, FolderKanban, Link2, Server } from "lucide-react";
import { openProjects } from "../store";
import { ensureBoard, useBoard, type Kind } from "../lib/projects";
import { useT } from "../i18n";
import "./projects.css";

export const KIND_ICON: Record<Kind, typeof Box> = { project: FolderKanban, task: CircleDot, machine: Server, service: Box, repo: FolderGit2, note: FileText, link: Link2 };

// ---------- item links in chat ----------

/** A Projects item link in a chat message: the item's title, opening it in the app. */
export function BoardItemChip({ id, children }: { id: string; children?: ReactNode }) {
  useEffect(() => ensureBoard(), []);
  const t = useT();
  const item = useBoard((s) => s.items[id]);
  const Icon = item ? KIND_ICON[item.kind] : FolderKanban;
  return (
    <button className="projects-chat-chip" onClick={() => openProjects(id)} title={t("projects.openInProjects")}>
      <Icon size={13} aria-hidden="true" />
      <span>{item?.title ?? children}</span>
      {item?.kind === "task" && item.status === "done" && <Check size={12} aria-label={t("projects.status.done")} />}
    </button>
  );
}
