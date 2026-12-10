import type { Provider } from "./types";

export type SetupPlatform = "win32" | "darwin" | "linux";

export type ProviderGuideStep = {
  label: string;
  command?: string;
  note?: string;
};

export type ProviderGuide = {
  id: string;
  driver: string;
  displayName: string;
  summary: string;
  /** Ready, disabled in T3 settings, or needs install / sign-in. */
  state: "ready" | "needs-setup" | "disabled";
  statusLabel: string;
  detail: string | null;
  modelCount: number;
  steps: ProviderGuideStep[];
  docsUrl?: string;
};

type ProviderRecipe = {
  driver: string;
  defaultName: string;
  summary: string;
  docsUrl: string;
  /** `headless`: the Threebot machine has no desktop, so sign-in must work from an SSH terminal. */
  steps: (platform: SetupPlatform, headless: boolean) => ProviderGuideStep[];
};

const RECIPES: ProviderRecipe[] = [
  {
    driver: "claudeAgent",
    defaultName: "Claude",
    summary: "Use your Claude Pro / Max subscription or an Anthropic API key.",
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code/overview",
    steps: (platform, headless) => [
      {
        label: "Install Claude Code",
        command: platform === "win32"
          ? "irm https://claude.ai/install.ps1 | iex"
          : "curl -fsSL https://claude.ai/install.sh | bash",
      },
      {
        label: "Sign in",
        command: "claude auth login",
        note: headless
          ? "With no browser here, it prints a sign-in link: open it on your phone or laptop, then paste the code back into this terminal. For API billing instead of a subscription, use `claude auth login --console`."
          : "Or run `claude` once in a terminal to sign in with your Claude account.",
      },
    ],
  },
  {
    driver: "codex",
    defaultName: "Codex",
    summary: "Use your ChatGPT Plus / Pro subscription or an OpenAI API key.",
    docsUrl: "https://developers.openai.com/codex/cli",
    steps: (_platform, headless) => [
      {
        label: "Install Codex CLI",
        command: "npm install -g @openai/codex",
      },
      headless
        ? {
          label: "Sign in",
          command: "codex login --device-auth",
          note: "Shows a link and a code to enter on any device. To use an API key instead: `printenv OPENAI_API_KEY | codex login --with-api-key`.",
        }
        : {
          label: "Sign in",
          command: "codex login",
        },
    ],
  },
  {
    driver: "antigravity",
    defaultName: "Antigravity",
    summary: "Use Gemini 4 & Google AI plans through Antigravity.",
    docsUrl: "https://antigravity.google",
    steps: (_platform, headless) => [
      {
        label: "Install & sign in to Antigravity",
        note: headless
          ? "Antigravity signs in through its desktop app. On a machine without a desktop, Claude, Codex or OpenCode can sign in from a terminal instead."
          : "Install Antigravity and sign in with your Google account so the `agy` CLI is available.",
      },
    ],
  },
  {
    driver: "opencode",
    defaultName: "OpenCode",
    summary: "Use API keys (OpenRouter, Anthropic, OpenAI) or Ollama / local models.",
    docsUrl: "https://opencode.ai",
    steps: (platform, headless) => [
      {
        label: "Install OpenCode",
        command: platform === "win32"
          ? "npm install -g opencode-ai"
          : "curl -fsSL https://opencode.ai/install | bash",
      },
      {
        label: "Connect a provider or local model",
        command: "opencode auth login",
        note: headless
          ? "Pick a provider and paste its API key; no browser needed. Then enable OpenCode in T3 Code settings if it is turned off."
          : "Then enable OpenCode in T3 Code settings if it is turned off.",
      },
    ],
  },
  {
    driver: "cursor",
    defaultName: "Cursor / Grok Build",
    summary: "Use your Cursor or Grok Build CLI sign-in.",
    docsUrl: "https://cursor.com/cli",
    steps: (platform) => [
      {
        label: "Install Cursor CLI",
        command: platform === "win32"
          ? "irm https://cursor.com/install.ps1 | iex"
          : "curl -fsSL https://cursor.com/install | bash",
      },
      {
        label: "Sign in",
        command: "agent login",
        note: "Then enable it in T3 Code settings if it is turned off.",
      },
    ],
  },
];

const RECIPE_BY_DRIVER = new Map(RECIPES.map((recipe) => [recipe.driver, recipe]));

export function detectSetupPlatform(serverPlatform?: string | null): SetupPlatform {
  if (serverPlatform === "win32" || serverPlatform === "darwin" || serverPlatform === "linux") return serverPlatform;
  if (typeof navigator !== "undefined") {
    const ua = `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`.toLowerCase();
    if (ua.includes("win")) return "win32";
    if (ua.includes("mac")) return "darwin";
  }
  return "linux";
}

function stateOf(provider: Provider): ProviderGuide["state"] {
  if (provider.enabled && provider.status === "ready") return "ready";
  if (!provider.enabled || provider.status === "disabled") return "disabled";
  return "needs-setup";
}

function statusLabelFor(provider: Provider, state: ProviderGuide["state"]): string {
  if (state === "ready") return "Ready";
  if (state === "disabled") return "Disabled in T3 Code";
  if (provider.auth?.status === "unauthenticated") return "Sign in needed";
  return "Setup needed";
}

function detailFor(provider: Provider, state: ProviderGuide["state"]): string | null {
  if (state === "ready") {
    const parts = [provider.auth?.label ?? provider.auth?.type, provider.models.length ? `${provider.models.length} model${provider.models.length === 1 ? "" : "s"}` : null].filter(Boolean);
    return parts.join(" · ") || null;
  }
  if (provider.message) return provider.message;
  if (state === "disabled") return "Enable this provider in T3 Code settings to use it in Threebot.";
  if (provider.auth?.status === "unauthenticated") return "Sign in with the provider's CLI, then click Check providers.";
  return null;
}

/**
 * Merge live T3 Code provider statuses with actionable setup guides.
 * Ready providers appear first, followed by enabled providers needing setup, then disabled ones.
 */
export function buildProviderGuides(
  allProviders: readonly Provider[],
  platform: SetupPlatform,
  { headless = false }: { headless?: boolean } = {},
): ProviderGuide[] {
  const cards: ProviderGuide[] = [];
  const seenDrivers = new Set<string>();

  for (const provider of allProviders) {
    seenDrivers.add(provider.driver);
    const recipe = RECIPE_BY_DRIVER.get(provider.driver);
    const state = stateOf(provider);
    cards.push({
      id: provider.instanceId,
      driver: provider.driver,
      displayName: provider.displayName || recipe?.defaultName || provider.instanceId,
      summary: recipe?.summary ?? "Configured in T3 Code.",
      state,
      statusLabel: statusLabelFor(provider, state),
      detail: detailFor(provider, state),
      modelCount: provider.models?.length ?? 0,
      steps: recipe ? recipe.steps(platform, headless) : [],
      docsUrl: recipe?.docsUrl,
    });
  }

  // If T3 hasn't listed one of the core recipes yet, still offer the primary guides.
  for (const recipe of RECIPES.slice(0, 4)) {
    if (seenDrivers.has(recipe.driver)) continue;
    cards.push({
      id: recipe.driver,
      driver: recipe.driver,
      displayName: recipe.defaultName,
      summary: recipe.summary,
      state: "needs-setup",
      statusLabel: "Not configured",
      detail: null,
      modelCount: 0,
      steps: recipe.steps(platform, headless),
      docsUrl: recipe.docsUrl,
    });
  }

  const rank = (card: ProviderGuide) => (card.state === "ready" ? 0 : card.state === "needs-setup" ? 1 : 2);
  const recipeIndex = (driver: string) => {
    const idx = RECIPES.findIndex((r) => r.driver === driver);
    return idx === -1 ? 99 : idx;
  };
  return cards.sort((a, b) => rank(a) - rank(b) || recipeIndex(a.driver) - recipeIndex(b.driver) || a.displayName.localeCompare(b.displayName));
}
