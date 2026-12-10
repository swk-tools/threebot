# Themes & Customizability

Make Threebot feel like your own workspace: install themes from Open VSX, import any VS Code Theme JSON, write up to 100 KB of sanitized custom CSS, add chat wallpapers, tune typography and density, tint chats per Bot, or sync with T3 Code's theme.

Open **Settings → Appearance** on desktop or mobile to configure all visual options. Changes apply live with zero page reload.

## Built-In Modes & Match T3 Code Theme

- **Light, Dark, and System:** Follow your OS appearance automatically or pin Light/Dark mode.
- **Match T3 Code theme:** Turn on **Match T3 Code** in **Settings → Appearance** to mirror the color palette you already use in T3 Code, keeping side-by-side Bot chats and T3 threads visually seamless.

## Open VSX Theme Browser

Browse and install community color themes straight from the **Open VSX Registry** inside **Settings → Appearance → Theme Store**:

1. Search by theme name or style (dark, light, high-contrast, pastel, retro, monochrome).
2. Preview how surfaces, chat bubbles, sidebar, borders, and syntax code blocks look before applying.
3. Click **Install** to save the theme locally into Threebot's settings.

Installed Open VSX themes are cached locally so Threebot remains **100% offline-capable** and never depends on Open VSX at startup.

## VS Code Theme JSON Import

Already love a custom VS Code or Cursor theme? Import it directly:

1. In **Settings → Appearance**, open **Import VS Code Theme JSON**.
2. Drop a `.json` or `.jsonc` VS Code color theme file (or paste its JSON).
3. Threebot maps standard VS Code theme keys (`editor.background`, `sideBar.background`, `panel.background`, `editor.foreground`, `focusBorder`, `button.background`, `badge.background`, and `tokenColors`) onto Threebot's CSS design tokens and code-block highlighting.
4. Preview live and save, or switch back to the default theme in one click.

## Sanitized Custom CSS (up to 100 KB)

For deep visual customization, **Settings → Appearance → Custom CSS** accepts up to **100 KB** of custom CSS rules.

### What You Can Customize

- Override Threebot CSS variables (`--bg`, `--surface`, `--fg`, `--muted`, `--accent`, bubble radii, spacing).
- Style message bubbles, code blocks, sidebar width/contrast, or compact tool rows.
- Add `@media` rules to customize desktop and phone layouts independently.

### Security & Sanitization Guardrails

Before applying custom CSS to the document, Threebot sanitizes it to prevent CSS-based exfiltration or script injection:

- Blocks untrusted remote `@import` rules and `url(...)` data exfiltration tricks.
- Strips `javascript:`, `vbscript:`, legacy IE `expression()`, `-moz-binding`, and HTML tag breakout sequences (`</style>`).
- Enforces the **100 KB** size cap cleanly.

If a custom rule ever makes controls hard to read, open **Settings → Appearance → Custom CSS** to toggle it off or click **Reset custom CSS** (or clear the custom CSS field in `~/.threebot/bots/.botapp/settings.json`).

## Chat Wallpapers

Give your chat canvas personality while keeping text effortless to read:

- Choose a built-in subtle pattern/gradient or upload a local wallpaper image.
- Tune **opacity** and **blur** sliders independently so bubbles and markdown tables maintain high contrast in both light and dark modes.
- Wallpapers are stored locally with your Threebot instance — nothing is uploaded to external servers.

## Typography & Density

Fine-tune reading comfort for your screen:

- **Font family:** Default **Rubik**, native **System UI**, or a **Monospace** reading option.
- **Text size:** Scale chat typography up or down for crisp desktop scanning or comfortable mobile reading.
- **Layout density:** Switch between **Compact** (dense message cadence for power users), **Comfortable** (balanced default), and **Spacious** (extra breathing room for long-form reading and touch targets).

## Per-Bot Accent Tinting

Every Bot has its own color (`color` in `.bot/bot.json` — one of the named palette colors or any `#rrggbb` hex value).

- Enable **Per-Bot accent tinting** in **Settings → Appearance** to subtly tint the active chat header, send button, focus rings, and accent highlights with that Bot's color.
- Makes switching between Bots (for example, Engineering, Finance, and Home) immediately obvious at a glance without sacrificing theme contrast.
