// The first-run wizard's rules, kept apart from its screens so they're easy to test:
//   1. Install / connect T3 Code (only while T3 doesn't answer)
//   2. Connect an AI account (Claude and Codex first, the rest under "Other accounts")
//   3. Permissions: how much the Bot may do on its own
//   4. Create your first Bot ("Not now" skips it)
//   5. Celebrate, with three starter prompts that open the chat
import { colorHex } from "../../../shared/avatar-color.mts";
import { BOT_TEMPLATES, type BotTemplate } from "./botTemplates.ts";

export type WizardStep = "connect-t3" | "account" | "permissions" | "bot" | "celebrate";
export const WIZARD_STEPS: readonly WizardStep[] = ["connect-t3", "account", "permissions", "bot", "celebrate"];
export const WIZARD_STEP_TITLES: Record<WizardStep, string> = {
  "connect-t3": "Connect T3 Code",
  account: "Connect an AI account",
  permissions: "How much should your Bot do on its own?",
  bot: "Create your first Bot",
  celebrate: "You're all set",
};

/** The steps this run shows: step 1 only while T3 Code is unreachable. */
export const visibleSteps = (t3Ready: boolean): WizardStep[] => WIZARD_STEPS.filter((step) => step !== "connect-t3" || !t3Ready);
export const firstStep = (t3Ready: boolean): WizardStep => visibleSteps(t3Ready)[0];
export function nextStep(current: WizardStep, t3Ready: boolean): WizardStep {
  const steps = visibleSteps(t3Ready);
  const index = steps.indexOf(current);
  return steps[Math.min(steps.length - 1, index + 1)] ?? steps[0];
}
export function previousStep(current: WizardStep, t3Ready: boolean): WizardStep | null {
  const steps = visibleSteps(t3Ready);
  const index = steps.indexOf(current);
  // Once the Bot exists there's no going back to make it again.
  return index > 0 && current !== "celebrate" ? steps[index - 1] : null;
}
/** "Step 2 of 4": numbered among the steps this run shows. */
export function stepPosition(current: WizardStep, t3Ready: boolean) {
  const steps = visibleSteps(t3Ready);
  return { index: steps.indexOf(current) + 1, total: steps.length };
}

export const FIRST_RUN_DONE_KEY = "threebot:first-run-done";
export function firstRunDone(): boolean {
  try { return localStorage.getItem(FIRST_RUN_DONE_KEY) === "1"; } catch { return false; }
}
export function rememberFirstRunDone() {
  try { localStorage.setItem(FIRST_RUN_DONE_KEY, "1"); } catch { /* private mode: it may show again */ }
}

// ---------- step 1 ----------

/** Where T3 Code is downloaded (the README's link). Threebot needs it on the same machine. */
export const T3_INSTALL_URL = "https://t3.codes";

// ---------- step 2 ----------

export type AccountProvider = { id: string; name: string; blurb: string };
export const FEATURED_ACCOUNTS: readonly AccountProvider[] = [
  { id: "claudeAgent", name: "Claude", blurb: "Use your Claude Pro or Max plan, or an Anthropic API key." },
  { id: "codex", name: "Codex", blurb: "Use your ChatGPT plan, or an OpenAI API key." },
];
export const OTHER_ACCOUNTS: readonly AccountProvider[] = [
  { id: "cursor", name: "Cursor", blurb: "Cursor's agent with your Cursor plan." },
  { id: "opencode", name: "OpenCode", blurb: "Any model OpenCode supports." },
  { id: "antigravity", name: "Antigravity", blurb: "Google's Gemini models." },
  { id: "grok", name: "Grok Build", blurb: "xAI's Grok models." },
  { id: "kiro", name: "Kiro", blurb: "Amazon's Kiro agent." },
  { id: "pi", name: "Pi", blurb: "The Pi coding agent." },
];

// ---------- step 3 ----------

export type AutonomyLevel = "ask" | "routine" | "full";
export const AUTONOMY_LEVELS: ReadonlyArray<{ id: AutonomyLevel; title: string; detail: string }> = [
  { id: "ask", title: "Ask before acting", detail: "Your Bot suggests and waits. Nothing changes until you say yes." },
  { id: "routine", title: "Act on routine work, ask on money/identity", detail: "It handles everyday tasks itself, and checks with you before spending money, signing in or speaking as you." },
  { id: "full", title: "Full autonomy", detail: "It acts on its own and tells you what it did. Best for Bots you trust with the whole job." },
];
export const DEFAULT_AUTONOMY: AutonomyLevel = "routine";

/** The rule the Bot's instructions carry for its autonomy level. */
export function autonomyInstructions(level: AutonomyLevel): string {
  if (level === "ask") return "## Permissions\n\nAsk before taking any action that changes something. Propose what you'd do and wait for a yes.";
  if (level === "full") return "## Permissions\n\nAct on your own judgment and report what you did. Still never share secrets.";
  return "## Permissions\n\nDo routine work without asking. Ask first before anything that spends money, signs in, shares personal data or speaks for the user.";
}

// ---------- step 4 ----------

export type StarterTemplate = { id: string; name: string; label: string; shape: string; color: string; instructions: string; prompts: [string, string, string] };

const PROMPTS: Record<string, [string, string, string]> = {
  reviewer: ["Review my latest changes and point out anything risky.", "What tests are missing in this project?", "Explain the riskiest part of this codebase."],
  triage: ["Summarize what needs my attention today.", "Sort my open issues by urgency.", "Draft a short status update for my team."],
  researcher: ["Research the best way to add search to my app.", "Compare two libraries I'm choosing between.", "Find and summarize the docs for a tool I use."],
  ops: ["Check if my services are healthy.", "What errors showed up in the last day?", "Set up a daily health check routine."],
  coordinator: ["What's in flight across my projects?", "Make a plan for this week's work.", "List what's blocked and who it's waiting on."],
  blank: ["What can you help me with?", "Help me plan my day.", "Teach me something useful about my project."],
};

export const STARTER_TEMPLATES: readonly StarterTemplate[] = [
  { id: "blank", name: "Assistant", label: "A helpful generalist", shape: "sphere", color: "teal", instructions: "Help with whatever the user asks. Be clear and brief.", prompts: PROMPTS.blank },
  ...BOT_TEMPLATES.map((template: BotTemplate): StarterTemplate => ({
    id: template.id, name: template.name, label: template.label, shape: template.shape, color: template.color,
    instructions: [template.does, template.doesNot, template.style].filter(Boolean).join("\n\n"),
    prompts: PROMPTS[template.id] ?? PROMPTS.blank,
  })),
];
export const templateById = (id: string): StarterTemplate => STARTER_TEMPLATES.find((template) => template.id === id) ?? STARTER_TEMPLATES[0];

/** The page's background, tinted toward the Bot's color just enough to feel like its room. */
export function accentTint(color: string, strength = 0.12): string {
  const percent = Math.round(Math.min(0.4, Math.max(0, strength)) * 100);
  return `color-mix(in srgb, ${colorHex(color)} ${percent}%, var(--bg, #f9f8fd))`;
}

/** The Bot's first words on the celebration screen. */
export const greeting = (name: string) => `Hi! I'm ${name.trim() || "your Bot"}. I'm ready when you are. Pick something to start with, or just say hello.`;
