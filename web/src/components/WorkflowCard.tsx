// A durable workflow's progress: its steps, each step's status and hook state. `WorkflowList` loads a
// thread's workflows from T3 Code (`workflows.list`) and renders nothing on a T3 Code without them.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Check, Circle, Loader2, X } from "lucide-react";
import { t3Extensions, type WorkflowView } from "../lib/t3Extensions";

function StepIcon({ status }: { status: string }) {
  if (status === "completed" || status === "done") return <Check size={13} aria-hidden="true" />;
  if (status === "running" || status === "in_progress") return <Loader2 size={13} className="animate-spin" aria-hidden="true" />;
  if (status === "failed" || status === "error") return <X size={13} className="text-danger" aria-hidden="true" />;
  return <Circle size={11} className="text-muted" aria-hidden="true" />;
}

export function WorkflowCard({ workflow }: { workflow: WorkflowView }) {
  const percent = workflow.progress === null ? null : Math.round(workflow.progress * 100);
  return (
    <article aria-label={`Workflow: ${workflow.title}`} className="rounded-xl border border-line p-3" data-workflow={workflow.id}>
      <header className="flex items-baseline justify-between gap-2">
        <h3 className="truncate text-[13.5px] font-medium">{workflow.title}</h3>
        <span className="text-[12px] text-muted">{workflow.status}{percent !== null && ` · ${percent}%`}</span>
      </header>
      {percent !== null && (
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-pill-soft" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
          <div className="h-full rounded-full bg-pill" style={{ width: `${percent}%` }} />
        </div>
      )}
      <ol className="mt-2 space-y-1">
        {workflow.steps.map((step) => (
          <li key={step.id} className={clsx("flex items-center gap-2 text-[12.5px]", step.status === "pending" && "text-muted")} data-step-status={step.status}>
            <span className="grid size-4 place-items-center"><StepIcon status={step.status} /></span>
            <span className="min-w-0 flex-1 truncate">{step.title}</span>
            {step.hook && <span className="rounded-full bg-pill-soft px-2 text-[11px] text-muted">hook: {step.hook}</span>}
          </li>
        ))}
      </ol>
    </article>
  );
}

export function WorkflowList({ threadId, refreshMs = 15_000 }: { threadId?: string; refreshMs?: number }) {
  const [workflows, setWorkflows] = useState<WorkflowView[] | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setInterval> | null = null;
    const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
    const load = () => t3Extensions.workflows(threadId).then((answer) => {
      if (!live) return;
      if (!answer.supported) {
        setWorkflows(null);
        stop();
        return;
      }
      setWorkflows(answer.workflows ?? []);
    }, () => {});
    void load();
    timer = setInterval(load, refreshMs);
    return () => { live = false; stop(); };
  }, [threadId, refreshMs]);
  if (!workflows?.length) return null;
  return <div className="space-y-2">{workflows.map((workflow) => <WorkflowCard key={workflow.id} workflow={workflow} />)}</div>;
}
