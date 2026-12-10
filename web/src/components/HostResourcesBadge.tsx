// A small badge with the machine's load, from T3 Code's `server.getHostResources`. Hidden on a T3 Code
// without it.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Cpu } from "lucide-react";
import { t3Extensions, type HostResources } from "../lib/t3Extensions";

const GB = 1024 ** 3;
/** "CPU 23% · RAM 8.1/16 GB", leaving out whatever T3 didn't report. */
export function describeResources(resources: HostResources): string {
  const parts: string[] = [];
  if (resources.cpuPercent !== null) parts.push(`CPU ${Math.round(resources.cpuPercent)}%`);
  if (resources.memoryUsedBytes !== null && resources.memoryTotalBytes) parts.push(`RAM ${(resources.memoryUsedBytes / GB).toFixed(1)}/${Math.round(resources.memoryTotalBytes / GB)} GB`);
  if (resources.diskFreeBytes !== null) parts.push(`${Math.round(resources.diskFreeBytes / GB)} GB free`);
  return parts.join(" · ");
}
/** Busy when the CPU or memory is above 85%. */
export function resourcesBusy(resources: HostResources): boolean {
  const memory = resources.memoryUsedBytes !== null && resources.memoryTotalBytes ? resources.memoryUsedBytes / resources.memoryTotalBytes : 0;
  return (resources.cpuPercent ?? 0) > 85 || memory > 0.85;
}

export function HostResourcesBadge({ refreshMs = 30_000, className }: { refreshMs?: number; className?: string }) {
  const [resources, setResources] = useState<HostResources | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setInterval> | undefined;
    const load = () => t3Extensions.hostResources().then((answer) => {
      if (!live) return;
      if (!answer.supported) { clearInterval(timer); setResources(null); return; }
      setResources(answer.resources);
    }, () => {});
    void load();
    timer = setInterval(load, refreshMs);
    return () => { live = false; clearInterval(timer); };
  }, [refreshMs]);
  const text = resources ? describeResources(resources) : "";
  if (!resources || !text) return null;
  return (
    <span role="status" aria-label={`Machine load: ${text}`} title={text}
      className={clsx("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px]", resourcesBusy(resources) ? "bg-danger/15 text-danger" : "bg-pill-soft text-muted", className)}>
      <Cpu size={11} aria-hidden="true" />{text}
    </span>
  );
}
