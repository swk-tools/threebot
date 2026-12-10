import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { CloudDownload, Download, FileText, LoaderCircle, Pencil, X } from "lucide-react";
import { assetUrl, type Attachment } from "../store";
import { assetKey, assetSource, isAssetSource } from "../lib/assetCopies";
import { fileGlyphKind, fileTypeLabel, formatSize } from "../lib/fileCards";
import { FileCard } from "./FileCard";
import { workspaceFileKind } from "../lib/workspaceLinks";
import { WorkspaceResourceViewer } from "./WorkspaceResource";
import { useOpenImage } from "./ImageViewer";
import { FannedThumbnails } from "./FannedThumbnails";
import { ImageAnnotatorModal } from "./ImageAnnotatorModal";
import { Spinner } from "./ui";

type FileKind = ReturnType<typeof workspaceFileKind>;
type ChatAttachment = { id: string; name: string; type: "image" | "file"; fileKind: FileKind; mimeType: string | null; sizeBytes: number | null; previewUrl?: string };

const MIME_FORMATS = new Map<string, { label: string; kind: FileKind }>([
  ["image/png", { label: "PNG", kind: "image" }], ["image/jpeg", { label: "JPEG", kind: "image" }],
  ["image/gif", { label: "GIF", kind: "image" }], ["image/webp", { label: "WEBP", kind: "image" }],
  ["image/avif", { label: "AVIF", kind: "image" }], ["image/bmp", { label: "BMP", kind: "image" }],
  ["image/svg+xml", { label: "SVG", kind: "image" }], ["image/tiff", { label: "TIFF", kind: "image" }],
  ["image/heic", { label: "HEIC", kind: "image" }], ["image/heif", { label: "HEIF", kind: "image" }],
  ["image/x-icon", { label: "ICO", kind: "image" }], ["image/vnd.microsoft.icon", { label: "ICO", kind: "image" }],
  ["video/mp4", { label: "MP4", kind: "video" }], ["video/webm", { label: "WEBM", kind: "video" }],
  ["video/quicktime", { label: "MOV", kind: "video" }], ["video/ogg", { label: "OGV", kind: "video" }],
  ["application/pdf", { label: "PDF", kind: "pdf" }], ["text/html", { label: "HTML", kind: "html" }],
  ["text/plain", { label: "Text", kind: "text" }], ["text/csv", { label: "CSV", kind: "text" }],
  ["text/tab-separated-values", { label: "TSV", kind: "text" }], ["text/markdown", { label: "Markdown", kind: "text" }],
  ["application/json", { label: "JSON", kind: "text" }], ["application/xml", { label: "XML", kind: "text" }],
  ["text/xml", { label: "XML", kind: "text" }], ["text/css", { label: "CSS", kind: "text" }],
  ["text/javascript", { label: "JavaScript", kind: "text" }], ["application/javascript", { label: "JavaScript", kind: "text" }],
  ["application/yaml", { label: "YAML", kind: "text" }], ["text/yaml", { label: "YAML", kind: "text" }],
]);

function presentation(attachment: ChatAttachment) {
  const extension = /^(.+)\.([a-z\d]{1,12})$/i.exec(attachment.name);
  const format = MIME_FORMATS.get(attachment.mimeType ?? "");
  const label = extension ? fileTypeLabel(attachment.name) : format?.label ?? (attachment.type === "image" ? "Image" : "File");
  return { name: attachment.name, detail: formatSize(attachment.sizeBytes) ?? label };
}

function attachmentsFrom(values: unknown[]): ChatAttachment[] {
  return values.flatMap((value): ChatAttachment[] => {
    if (typeof value !== "object" || value === null || !("id" in value) || typeof value.id !== "string" || !value.id.trim() || value.id.length > 256) return [];
    const name = "name" in value && typeof value.name === "string" && value.name.trim().length ? value.name : "Attachment";
    const mime = "mimeType" in value && typeof value.mimeType === "string" && value.mimeType.length <= 256 ? value.mimeType.split(";", 1)[0].trim().toLowerCase() : "";
    const mimeType = /^[a-z\d!#$&^_.+-]+\/[a-z\d!#$&^_.+-]+$/.test(mime) ? mime : null;
    const fileKind = MIME_FORMATS.get(mimeType ?? "")?.kind ?? ("type" in value && value.type === "image" ? "image" : workspaceFileKind(name));
    const sizeBytes = "sizeBytes" in value && typeof value.sizeBytes === "number" && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes >= 0 ? value.sizeBytes : null;
    return [{ id: value.id, name, type: fileKind === "image" ? "image" : "file", fileKind, mimeType, sizeBytes, previewUrl: "previewUrl" in value && typeof value.previewUrl === "string" ? value.previewUrl : undefined }];
  });
}

/** `owner`: the conversation (`view:<thread>`) or room (`room:<id>`) showing these, so its deletion takes the kept pictures. */
export function ChatAttachmentList({ attachments, align = "end", onAsk, owner }: { attachments: unknown[]; align?: "start" | "end"; onAsk?: (fileName: string, text: string) => Promise<void>; owner?: string }) {
  const items = useMemo(() => attachmentsFrom(attachments), [attachments]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = items.find((item) => item.id === selectedId);
  useEffect(() => { if (selectedId && !selected) setSelectedId(null); }, [selectedId, selected]);
  const resource: { _tag: "attachment"; attachmentId: string; disposition?: "inline" } | null = selected
    ? { _tag: "attachment", attachmentId: selected.id, ...(!["file", "sheet", "doc"].includes(selected.fileKind) ? { disposition: "inline" } : {}) }
    : null;
  return <>
    <div className={clsx("chat-attachments mb-1 flex min-w-0 flex-wrap gap-1.5", align === "start" ? "justify-start" : "justify-end")}>
      {items.map((attachment) => <Attachment key={attachment.id} attachment={attachment} owner={owner} onOpen={() => setSelectedId(attachment.id)} />)}
    </div>
    {selected && <WorkspaceResourceViewer key={selected.id} resource={resource} title={selected.name} fileKind={selected.fileKind} onClose={() => setSelectedId(null)}
      onAsk={onAsk ? (text) => onAsk(selected.name, text) : undefined} />}
  </>;
}

function Attachment({ attachment, onOpen, owner }: { attachment: ChatAttachment; onOpen: () => void; owner?: string }) {
  const [thumbnail, setThumbnail] = useState<string | null>(attachment.previewUrl ?? null);
  const [downloadState, setDownloadState] = useState<"idle" | "preparing" | "started" | "error">("idle");
  const operation = useRef<symbol | null>(null);
  useEffect(() => {
    let live = true;
    setThumbnail(attachment.previewUrl ?? null); setDownloadState("idle");
    if (attachment.type === "image" && !attachment.previewUrl) {
      assetSource(
        () => assetUrl({ _tag: "attachment", attachmentId: attachment.id, disposition: "inline" }),
        assetKey({ _tag: "attachment", attachmentId: attachment.id }),
        { knownBytes: attachment.sizeBytes ?? undefined, owner },
      ).then((url) => {
        if (!isAssetSource(url)) throw new Error("Invalid asset response");
        if (live) setThumbnail(url);
      }).catch(() => { if (live) setThumbnail(null); });
    }
    return () => { live = false; operation.current = null; };
  }, [attachment.id, attachment.name, attachment.previewUrl, attachment.type]);
  const download = async () => {
    if (operation.current) return;
    const token = Symbol(); operation.current = token; setDownloadState("preparing");
    try {
      // A download is the original, signed now: a kept copy is only ever drawn, never handed out.
      const url = await assetUrl({ _tag: "attachment", attachmentId: attachment.id, disposition: "attachment" });
      if (operation.current !== token) return;
      if (!url.startsWith("/t3/")) throw new Error("Invalid asset response");
      const link = document.createElement("a");
      link.href = url; link.download = attachment.name; link.hidden = true;
      document.body.appendChild(link);
      try { link.click(); } finally { link.remove(); }
      operation.current = null; setDownloadState("started");
    } catch {
      if (operation.current === token) { operation.current = null; setDownloadState("error"); }
    }
  };
  const image = attachment.type === "image" && thumbnail;
  // Image attachments join their message's gallery; other files open in the resource sheet.
  const { ref, open, viewer } = useOpenImage(attachment.fileKind === "image" ? { key: `attachment:${attachment.id}`, alt: attachment.name, name: attachment.name,
    resource: { _tag: "attachment", attachmentId: attachment.id, disposition: "inline" }, download: { _tag: "attachment", attachmentId: attachment.id, disposition: "attachment" } } : null);
  const { name, detail } = presentation(attachment);
  return <div className="min-w-0 max-w-full">
    {image ? <div className="chat-attachment group relative flex min-w-0 max-w-full items-center gap-1 rounded-2xl">
      <button type="button" ref={ref} onClick={open} aria-label={`Open ${attachment.name}`} title={attachment.name} className="min-w-0 overflow-hidden rounded-2xl text-left hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent">
        <img src={thumbnail} alt={attachment.name} onError={() => setThumbnail(null)} className="chat-attachment-image max-h-56 max-w-[260px] rounded-2xl border border-line object-cover" />
      </button>
      <button type="button" onClick={download} disabled={downloadState === "preparing"} aria-label={`Download ${attachment.name}`} title={`Download ${attachment.name}`}
        className="absolute right-1 bottom-1 grid size-9 shrink-0 place-items-center rounded-full border border-line bg-elevated/90 text-muted hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50">
        {downloadState === "preparing" ? <LoaderCircle size={15} aria-hidden="true" className="animate-spin" /> : <Download size={15} aria-hidden="true" />}
      </button>
    </div>
      : <FileCard name={name} detail={detail} kind={fileGlyphKind(attachment.name)} onOpen={attachment.fileKind === "image" ? open : onOpen} buttonRef={ref}>
        <button type="button" onClick={download} disabled={downloadState === "preparing"} aria-label={`Download ${attachment.name}`} title={`Download ${attachment.name}`}
          className="grid size-[18px] place-items-center rounded-full text-muted hover:text-fg focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50">
          {downloadState === "preparing" ? <LoaderCircle size={18} aria-hidden="true" className="animate-spin" /> : <CloudDownload size={18} aria-hidden="true" />}
        </button>
      </FileCard>}
    {downloadState === "error" && <p role="alert" className="px-2 pt-1 text-[12px] text-muted">Couldn't download. Try again.</p>}
    {viewer}
    <span role="status" className="sr-only">{downloadState === "started" ? "Download started." : downloadState === "preparing" ? "Preparing download…" : ""}</span>
  </div>;
}

/**
 * The files chosen in a composer, before the message is sent. One place for the chip, the spinner
 * and the remove button, shared by a Bot's composer and a room's.
 */
export function PendingAttachments({ items, onRemove, onAnnotate }: {
  items: { attachment: Attachment; state: "uploading" | "ready" }[];
  onRemove: (id: string) => void;
  onAnnotate?: (id: string, file: File) => void | Promise<void>;
}) {
  // The strip is part of the composer only while it has something to show. An empty wrapper
  // still carried its top padding and left a blank band over the text field.
  if (items.length === 0) return null;
  return (
    <div className="composer-pending flex flex-wrap items-center gap-2 px-3 pt-3">
      {items.length > 1 && (
        <FannedThumbnails
          size="sm"
          items={items.map(({ attachment: a, state }) => ({
            id: a.id,
            name: a.name,
            mimeType: a.mimeType,
            previewUrl: a.previewUrl ?? null,
            status: state === "uploading" ? "uploading" : "completed",
          }))}
        />
      )}
      {items.map(({ attachment: a, state }) => (
        <PendingAttachment key={a.id} attachment={a} state={state} onRemove={onRemove} onAnnotate={onAnnotate} />
      ))}
    </div>
  );
}

function PendingAttachment({
  attachment: a,
  state,
  onRemove,
  onAnnotate,
}: {
  attachment: Attachment;
  state: "uploading" | "ready";
  onRemove: (id: string) => void;
  onAnnotate?: (id: string, file: File) => void | Promise<void>;
}) {
  // A draft restored after a reload or a room switch keeps only metadata: sign the uploaded picture again.
  const restored = a.type === "image" && !a.previewUrl && state === "ready";
  const [signed, setSigned] = useState<string | null>(null);
  const [annotating, setAnnotating] = useState(false);
  useEffect(() => {
    if (!restored) return;
    let live = true;
    assetUrl({ _tag: "attachment", attachmentId: a.id, disposition: "inline" }, a.environmentId)
      .then((url) => { if (live && isAssetSource(url)) setSigned(url); }).catch(() => {});
    return () => { live = false; };
  }, [a.id, a.environmentId, restored]);
  const preview = a.previewUrl ?? signed ?? undefined;
  const canAnnotate = a.type === "image" && state === "ready" && Boolean(preview) && Boolean(onAnnotate);
  return (
    <div className="chat-pending-attachment group relative">
      {preview ? (
        <img src={preview} alt={a.name} onError={() => setSigned(null)} className={clsx("size-14 rounded-xl object-cover", state === "uploading" && "opacity-50")} />
      ) : (
        <div className="flex h-14 items-center gap-2 rounded-xl bg-card px-3 text-[12.5px]">
          <FileText size={14} /> <span className="max-w-[140px] truncate">{a.name}</span>
        </div>
      )}
      {state === "uploading" && (
        <span className="absolute inset-0 grid place-items-center">
          <Spinner />
        </span>
      )}
      <button type="button" onClick={() => onRemove(a.id)} className="composer-remove-attachment absolute -top-1.5 -right-1.5 grid size-5 place-items-center rounded-full bg-pill text-pill-fg" aria-label={`Remove ${a.name}`} title={`Remove ${a.name}`}>
        <X size={11} />
      </button>
      {canAnnotate && (
        <button
          type="button"
          onClick={() => setAnnotating(true)}
          className="composer-annotate-attachment absolute -bottom-1.5 -left-1.5 grid size-5 place-items-center rounded-full border border-line bg-elevated text-fg shadow-xs hover:bg-hover"
          aria-label={`Annotate ${a.name}`}
          title="Annotate"
        >
          <Pencil size={10} aria-hidden="true" />
        </button>
      )}
      {annotating && preview && onAnnotate && (
        <ImageAnnotatorModal
          open
          image={preview}
          fileName={a.name}
          onClose={() => setAnnotating(false)}
          onSave={async ({ file }) => {
            setAnnotating(false);
            await onAnnotate(a.id, file);
          }}
        />
      )}
    </div>
  );
}
