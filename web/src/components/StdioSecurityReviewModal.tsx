// The explicit review shown before any local (stdio) MCP command is saved: the exact command, its arguments
// and environment, and a confirmation. Nothing runs or saves without it.
import { useMemo, useState } from "react";
import { Lock, ShieldAlert } from "lucide-react";
import { Modal, Pill, Spinner } from "./ui";
import type { McpServerInput, McpValueInput } from "../lib/mcp";
import { connectorToMcpInput, isSafeStdioArg, type CatalogStdioConnector } from "../lib/catalog";

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

/**
 * Explicit security review gate shown BEFORE saving any `community-stdio` connector.
 * Shows exact command, editable/validated args, env vars (with secret handling), and requires explicit confirmation.
 */
export function StdioSecurityReviewModal({
  connector,
  busy = false,
  onClose,
  onConfirm,
}: {
  connector: CatalogStdioConnector;
  busy?: boolean;
  onClose: () => void;
  onConfirm: (input: McpServerInput) => Promise<void> | void;
}) {
  const [argsText, setArgsText] = useState(() => connector.args.join("\n"));
  const [envValues, setEnvValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(connector.env.map((v) => [v.name, ""])),
  );
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState("");

  const parsedArgs = useMemo(
    () =>
      argsText
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    [argsText],
  );

  const invalidArg = useMemo(() => parsedArgs.find((arg) => !isSafeStdioArg(arg)), [parsedArgs]);

  const missingRequiredEnv = useMemo(
    () => connector.env.filter((decl) => decl.required && !(envValues[decl.name] ?? "").trim()),
    [connector.env, envValues],
  );

  const canConfirm = acknowledged && !invalidArg && missingRequiredEnv.length === 0 && !busy;

  const submit = async () => {
    setError("");
    if (!acknowledged) {
      setError("Confirm that you have reviewed the command, arguments, and environment variables.");
      return;
    }
    if (invalidArg) {
      setError(`Unsafe argument rejected: "${invalidArg}". Remove shell metacharacters.`);
      return;
    }
    if (missingRequiredEnv.length > 0) {
      setError(`Enter required environment variable: ${missingRequiredEnv.map((v) => v.name).join(", ")}.`);
      return;
    }
    const envPayload: Record<string, McpValueInput> = {};
    for (const decl of connector.env) {
      const value = (envValues[decl.name] ?? "").trim();
      if (!value) continue;
      envPayload[decl.name] = decl.secret ? { secret: value } : value;
    }
    try {
      await onConfirm(
        connectorToMcpInput(connector, {
          args: parsedArgs,
          env: envPayload,
        }),
      );
    } catch (err) {
      setError(errorText(err, `Couldn't install ${connector.name}`));
    }
  };

  return (
    <Modal
      onClose={() => {
        if (!busy) onClose();
      }}
      title={`Security Review · ${connector.name}`}
      className="stdio-review-modal w-[min(560px,94vw)]"
    >
      <div className="dialog-body flex flex-col gap-4 p-4 sm:p-5">
        <div
          role="note"
          className="flex items-start gap-2.5 rounded-2xl border border-line bg-card p-3.5 text-[12.5px] leading-5"
        >
          <ShieldAlert size={18} className="mt-0.5 shrink-0 text-attention" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-fg">Local command execution — review before installing</div>
            <p className="mt-1 text-muted">{connector.securityNotes}</p>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="text-[12.5px] font-medium text-fg">Command</div>
          <div
            data-review-command={connector.command}
            className="rounded-xl border border-line bg-card px-3 py-2 font-mono text-[13px] text-fg"
          >
            {connector.command}
          </div>
        </div>

        <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-fg">
          Arguments (one per line — inspect paths before saving)
          <textarea
            aria-label="Command arguments"
            rows={Math.max(3, Math.min(6, parsedArgs.length + 1))}
            value={argsText}
            disabled={busy}
            spellCheck={false}
            onChange={(e) => setArgsText(e.target.value)}
            className="rounded-xl border border-line bg-transparent px-3 py-2 font-mono text-[12.5px] text-fg outline-none focus:border-line-strong"
          />
          {invalidArg && (
            <span role="alert" className="text-[12px] font-normal text-danger">
              Argument contains forbidden shell metacharacters: {invalidArg}
            </span>
          )}
        </label>

        <div className="flex flex-col gap-2.5">
          <div className="text-[12.5px] font-medium text-fg">
            Environment variables ({connector.env.length})
          </div>
          {connector.env.length === 0 ? (
            <p className="rounded-xl border border-line bg-card px-3 py-2 text-[12.5px] text-muted">
              No environment variables declared for this command.
            </p>
          ) : (
            connector.env.map((decl) => (
              <label key={decl.name} className="flex flex-col gap-1 rounded-xl border border-line bg-card p-3">
                <div className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
                  <span className="font-mono font-semibold text-fg">{decl.name}</span>
                  {decl.required && (
                    <span className="rounded-full bg-pill-soft px-2 py-px text-[10.5px] text-attention">Required</span>
                  )}
                  {decl.secret && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-pill-soft px-2 py-px text-[10.5px] text-muted">
                      <Lock size={10} aria-hidden="true" /> Secret
                    </span>
                  )}
                </div>
                <span className="text-[12px] text-muted">{decl.description}</span>
                <input
                  type={decl.secret ? "password" : "text"}
                  aria-label={decl.name}
                  value={envValues[decl.name] ?? ""}
                  disabled={busy}
                  placeholder={decl.placeholder ?? ""}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setEnvValues((prev) => ({ ...prev, [decl.name]: e.target.value }))}
                  className="mt-1 h-9 rounded-lg border border-line bg-elevated px-2.5 font-mono text-[12.5px] text-fg outline-none placeholder:text-faint focus:border-line-strong"
                />
              </label>
            ))
          )}
        </div>

        <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-line bg-card p-3 text-[12.5px] leading-5 text-fg">
          <input
            type="checkbox"
            checked={acknowledged}
            disabled={busy}
            onChange={(e) => setAcknowledged(e.target.checked)}
            aria-label="I have reviewed the command, arguments, and environment variables"
            className="mt-1 shrink-0"
          />
          <span>
            I have reviewed the command (<code className="font-mono">{connector.command}</code>), its arguments, and
            environment variables, and trust running this local MCP process.
          </span>
        </label>

        {error && (
          <p role="alert" className="rounded-xl border border-line px-3 py-2 text-[12.5px] text-danger">
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
          <Pill variant="soft" disabled={busy} onClick={onClose}>
            Cancel
          </Pill>
          <Pill
            disabled={!canConfirm}
            onClick={() => void submit()}
            aria-label={`Approve and install ${connector.name}`}
          >
            {busy && <Spinner size={12} />}
            Approve &amp; Install
          </Pill>
        </div>
      </div>
    </Modal>
  );
}
