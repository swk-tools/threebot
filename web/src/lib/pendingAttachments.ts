import { useEffect, useMemo, useRef, useState } from "react";
import { toast, uploadAttachment, type Attachment } from "../store";
import { uuid } from "./t3";

export type PendingAttachment = { state: "uploading" | "ready"; attachment: Attachment };
export type ComposerAttachments = ReturnType<typeof usePendingAttachments>;

/** Some clipboards (Windows among them) hand over a picture with no type; its name still says what it is. T3 takes these four. */
export function typedFile(file: File): File {
  const extension = file.type ? undefined : /\.(png|jpe?g|gif|webp)$/i.exec(file.name)?.[1].toLowerCase();
  return extension ? new File([file], file.name, { type: `image/${extension === "jpg" ? "jpeg" : extension}`, lastModified: file.lastModified }) : file;
}

function release(attachment: Attachment) {
  if (attachment.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(attachment.previewUrl);
}

/**
 * The files a composer has chosen but not sent: upload them to T3, show them while they upload and
 * let the user take one back out. A draft may start with attachments that survived a reload, which
 * are already uploaded and only carry their metadata.
 */
export function usePendingAttachments(initial: Attachment[] = []) {
  const [items, setItems] = useState<PendingAttachment[]>(() => initial.map((attachment) => ({ state: "ready" as const, attachment })));
  const current = useRef(items);
  const mounted = useRef(false);
  current.current = items;
  const update = (next: PendingAttachment[]) => { current.current = next; setItems(next); };

  const remove = (id: string) => {
    const item = current.current.find((candidate) => candidate.attachment.id === id);
    if (!item) return;
    update(current.current.filter((candidate) => candidate.attachment.id !== id));
    release(item.attachment);
  };

  const clear = () => {
    for (const item of current.current) release(item.attachment);
    update([]);
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      for (const item of current.current) release(item.attachment);
    };
  }, []);

  const isPending = (id: string) => mounted.current && current.current.some((item) => item.attachment.id === id);

  const addFiles = async (files: FileList | File[]) => {
    const selected = Array.from(files, typedFile).map((file) => ({ file, attachment: {
      type: file.type.startsWith("image/") ? "image" as const : "file" as const,
      id: uuid(), name: file.name, mimeType: file.type || "application/octet-stream", sizeBytes: file.size,
      previewUrl: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
    } satisfies Attachment }));
    // Reserve the whole selection before awaiting, so a slow upload cannot be overtaken by a removal.
    update([...current.current, ...selected.map(({ attachment }): PendingAttachment => ({ state: "uploading", attachment }))]);
    for (const { file, attachment } of selected) {
      if (!isPending(attachment.id)) continue;
      try {
        const uploaded = await uploadAttachment(file);
        if (!isPending(attachment.id)) { release(uploaded); continue; }
        update(current.current.map((item) => item.attachment.id === attachment.id ? { state: "ready", attachment: uploaded } : item));
        release(attachment);
      } catch {
        if (!isPending(attachment.id)) continue;
        remove(attachment.id);
        toast(`Couldn't attach ${file.name}`);
      }
    }
  };

  const replace = async (id: string, rawFile: File) => {
    const previous = current.current.find((candidate) => candidate.attachment.id === id);
    if (!previous) return;
    const file = typedFile(rawFile);
    const placeholder: Attachment = {
      type: file.type.startsWith("image/") ? "image" : "file",
      id: uuid(),
      name: file.name,
      mimeType: file.type || "image/png",
      sizeBytes: file.size,
      previewUrl: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
    };
    update(current.current.map((item) => (item.attachment.id === id ? { state: "uploading", attachment: placeholder } : item)));
    try {
      const uploaded = await uploadAttachment(file);
      if (!isPending(placeholder.id)) {
        release(uploaded);
        release(placeholder);
        release(previous.attachment);
        return;
      }
      update(current.current.map((item) => (item.attachment.id === placeholder.id ? { state: "ready", attachment: uploaded } : item)));
      release(placeholder);
      release(previous.attachment);
    } catch {
      if (isPending(placeholder.id)) {
        update(current.current.map((item) => (item.attachment.id === placeholder.id ? previous : item)));
        toast(`Couldn't attach ${file.name}`);
      }
      release(placeholder);
    }
  };

  const ready = useMemo(() => items.flatMap((item) => (item.state === "ready" ? [item.attachment] : [])), [items]);
  return { items, ready, busy: items.some((item) => item.state === "uploading"), addFiles, remove, replace, clear };
}
