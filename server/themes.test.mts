import assert from "node:assert/strict";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { test } from "node:test";
import * as yazl from "yazl";
import {
  CUSTOM_CSS_MAX_BYTES,
  DEFAULT_THEME_PREFERENCES,
  normalizeThemePreferences,
  patchThemePreferences,
} from "../shared/theme-preferences.mts";
import {
  createThemeRoutes,
  extractThemesFromVsix,
  isAllowedOpenVsxUrl,
  OPENVSX_MAX_BYTES,
} from "./routes/themes.mts";

async function makeZipBuffer(
  entries: Array<{ name: string; content: string | Buffer; mode?: number }>,
): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const entry of entries) {
    const data = typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : entry.content;
    zip.addBuffer(data, entry.name, entry.mode !== undefined ? { mode: entry.mode } : undefined);
  }
  zip.end();
  const chunks: Buffer[] = [];
  for await (const chunk of zip.outputStream as Readable) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

type MockResponse = ServerResponse & {
  status: number;
  body: unknown;
  headers: OutgoingHttpHeaders;
};

function makeRouteHarness(fetchImpl: typeof fetch) {
  const routes = createThemeRoutes({
    send: (res, status, body, headers = {}) => {
      Object.assign(res, { status, body, headers });
    },
    readBody: async (req) => (req as unknown as { body: unknown }).body,
    requireJson: () => {},
    fetchImpl,
  });

  async function request(method: string, urlPath: string, body?: unknown) {
    const req = {
      method,
      headers: { "content-type": "application/json" },
      body,
    } as unknown as IncomingMessage;
    const res = {} as MockResponse;
    const handled = await routes.handle(req, res, new URL(`http://gateway${urlPath}`));
    assert.equal(handled, true, `route should handle ${method} ${urlPath}`);
    return { status: res.status, body: res.body as Record<string, unknown>, headers: res.headers };
  }

  return { request };
}

test("shared theme preferences schema normalizes defaults and enforces strict patches", () => {
  const defaults = normalizeThemePreferences(null);
  assert.equal(defaults.themeSource, DEFAULT_THEME_PREFERENCES.themeSource);
  assert.equal(defaults.density, "comfortable");
  assert.equal(defaults.typography.uiFontSize, 14);

  // Clamps out-of-range values during normalization.
  const clamped = normalizeThemePreferences({
    typography: { uiFontSize: 99, chatFontSize: 4, codeFontSize: 50, sansFamily: "Inter; } body { color: red" },
    wallpaper: { kind: "image-data", value: "data:image/svg+xml;base64,PHN2Zz4=", opacity: 5, blur: -10 },
    customCss: "a".repeat(CUSTOM_CSS_MAX_BYTES + 10),
  });
  assert.equal(clamped.typography.uiFontSize, 20);
  assert.equal(clamped.typography.chatFontSize, 12);
  assert.equal(clamped.typography.codeFontSize, 20);
  assert.equal(clamped.typography.sansFamily, DEFAULT_THEME_PREFERENCES.typography.sansFamily);
  assert.equal("wallpaper" in clamped, false, "retired wallpaper field is dropped");
  assert.equal(clamped.customCss, "");

  // Strict patch validator rejects invalid values with HTTP 400.
  assert.throws(
    () => patchThemePreferences(defaults, { customCss: "x".repeat(CUSTOM_CSS_MAX_BYTES + 1) }),
    (err: unknown) => (err as { status?: number }).status === 400,
  );
  assert.throws(
    () => patchThemePreferences(defaults, { typography: { uiFontSize: 25 } }),
    (err: unknown) => (err as { status?: number }).status === 400,
  );
  assert.throws(
    () => patchThemePreferences(defaults, { backgroundVideo: "https://evil.example/bg.mp4" }),
    (err: unknown) => (err as { status?: number }).status === 400,
  );

  // Valid patch merges cleanly.
  const patched = patchThemePreferences(defaults, {
    density: "compact",
    perBotAccentTint: true,
    matchT3Theme: true,
    typography: { uiFontSize: 16, chatFontSize: 17, codeFontSize: 14 },
  });
  assert.equal(patched.density, "compact");
  assert.equal(patched.perBotAccentTint, true);
  assert.equal(patched.matchT3Theme, true);
  assert.equal(patched.typography.uiFontSize, 16);
});

test("settings saved before wallpapers were retired still load and save cleanly", () => {
  // A v0.1.41 settings.json themePreferences entry, with the old wallpaper field and an uploaded image.
  const saved = JSON.parse(JSON.stringify({
    themeSource: "builtin",
    activeThemeId: "ocean",
    appearance: "light",
    importedThemes: [],
    customCss: ".bubble { border-radius: 12px; }",
    wallpaper: { kind: "image-data", value: "data:image/png;base64,iVBORw0KGgo=", opacity: 0.25, blur: 4 },
    typography: { uiFontSize: 15 },
    density: "compact",
    perBotAccentTint: true,
    matchT3Theme: false,
  }));
  const loaded = normalizeThemePreferences(saved);
  assert.equal(loaded.activeThemeId, "ocean");
  assert.equal(loaded.appearance, "light");
  assert.equal(loaded.customCss, ".bubble { border-radius: 12px; }");
  assert.equal(loaded.typography.uiFontSize, 15);
  assert.equal(loaded.density, "compact");
  assert.equal("wallpaper" in loaded, false);

  // An older client still sending a wallpaper patch is accepted, and the field is ignored.
  const patched = patchThemePreferences(saved, { wallpaper: { kind: "tint", value: "#6366f1", opacity: 0.2, blur: 0 }, density: "comfortable" });
  assert.equal(patched.density, "comfortable");
  assert.equal(patched.activeThemeId, "ocean");
  assert.equal("wallpaper" in patched, false);
});

test("isAllowedOpenVsxUrl enforces strict HTTPS Open VSX host allowlist", () => {
  assert.equal(isAllowedOpenVsxUrl("https://open-vsx.org/api/-/search?query=nord"), true);
  assert.equal(isAllowedOpenVsxUrl("https://cdn.open-vsx.org/extension.vsix"), true);
  assert.equal(isAllowedOpenVsxUrl("https://openvsxorg.blob.core.windows.net/files/theme.vsix"), true);

  assert.equal(isAllowedOpenVsxUrl("http://open-vsx.org/api/-/search"), false);
  assert.equal(isAllowedOpenVsxUrl("https://open-vsx.org.evil.com/theme.vsix"), false);
  assert.equal(isAllowedOpenVsxUrl("https://127.0.0.1/theme.vsix"), false);
  assert.equal(isAllowedOpenVsxUrl("https://169.254.169.254/latest/meta-data/"), false);
  assert.equal(isAllowedOpenVsxUrl("https://user:pass@open-vsx.org/theme.vsix"), false);
  assert.equal(isAllowedOpenVsxUrl("https://open-vsx.org:8443/theme.vsix"), false);
  assert.equal(isAllowedOpenVsxUrl("file:///etc/passwd"), false);
});

test("extractThemesFromVsix extracts contributed JSONC themes with include inheritance and ignores scripts", async () => {
  const vsix = await makeZipBuffer([
    {
      name: "extension/package.json",
      content: JSON.stringify({
        publisher: "acme",
        name: "night-owl-sample",
        displayName: "Night Owl Sample",
        version: "1.2.3",
        contributes: {
          themes: [
            {
              label: "Night Owl Dark",
              uiTheme: "vs-dark",
              path: "./themes/night-owl.jsonc",
            },
          ],
        },
      }),
    },
    {
      name: "extension/themes/base.json",
      content: JSON.stringify({
        colors: {
          "editor.background": "#011627",
          "sideBar.background": "#01111d",
        },
        tokenColors: [
          { scope: "comment", settings: { foreground: "#637777", fontStyle: "italic" } },
        ],
      }),
    },
    {
      name: "extension/themes/night-owl.jsonc",
      content: `{
        // JSONC comment and trailing comma
        "name": "Night Owl Dark",
        "include": "./base.json",
        "colors": {
          "editor.foreground": "#d6deeb",
          "focusBorder": "#82aaff",
        },
        "tokenColors": [
          { "scope": "keyword", "settings": { "foreground": "#c792ea", }, },
        ],
      }`,
    },
    {
      // Executable JS inside VSIX must never be read or executed.
      name: "extension/out/extension.js",
      content: "throw new Error('must never execute');",
    },
  ]);

  const extracted = await extractThemesFromVsix(vsix);
  assert.equal(extracted.extensionId, "acme.night-owl-sample");
  assert.equal(extracted.version, "1.2.3");
  assert.equal(extracted.themes.length, 1);
  const first = extracted.themes[0];
  assert.equal(first.label, "Night Owl Dark");
  assert.equal(first.type, "dark");
  assert.equal(first.theme.colors["editor.background"], "#011627");
  assert.equal(first.theme.colors["editor.foreground"], "#d6deeb");
  assert.equal(first.theme.colors["focusBorder"], "#82aaff");
  assert.equal(first.theme.tokenColors.length, 2);
});

test("extractThemesFromVsix rejects zip-slip paths, unsafe package.json theme traversal, and symlinks", async () => {
  // 1. package.json theme path trying to escape extension root
  const traversalPkgVsix = await makeZipBuffer([
    {
      name: "extension/package.json",
      content: JSON.stringify({
        publisher: "evil",
        name: "escape",
        version: "1.0.0",
        contributes: {
          themes: [{ label: "Escape", uiTheme: "vs-dark", path: "../../etc/passwd.json" }],
        },
      }),
    },
  ]);
  await assert.rejects(
    () => extractThemesFromVsix(traversalPkgVsix),
    (err: unknown) => (err as { status?: number }).status === 422,
  );

  // 2. Symlink entry inside VSIX
  const symlinkVsix = await makeZipBuffer([
    {
      name: "extension/package.json",
      content: JSON.stringify({
        publisher: "evil",
        name: "symlink",
        contributes: { themes: [{ label: "Link", uiTheme: "vs-dark", path: "./theme.json" }] },
      }),
    },
    {
      name: "extension/theme.json",
      content: "/etc/shadow",
      mode: 0o120777,
    },
  ]);
  await assert.rejects(
    () => extractThemesFromVsix(symlinkVsix),
    (err: unknown) => (err as { status?: number }).status === 422 && /Unsafe VSIX entry/i.test(String(err)),
  );
});

test("Open VSX proxy routes handle search, VSIX fetch, SSRF redirect blocking, and 5 MB cap", async () => {
  const validVsix = await makeZipBuffer([
    {
      name: "extension/package.json",
      content: JSON.stringify({
        publisher: "enkia",
        name: "tokyo-night",
        displayName: "Tokyo Night",
        version: "1.0.9",
        contributes: {
          themes: [{ label: "Tokyo Night", uiTheme: "vs-dark", path: "./themes/tokyo-night.json" }],
        },
      }),
    },
    {
      name: "extension/themes/tokyo-night.json",
      content: JSON.stringify({
        name: "Tokyo Night",
        type: "dark",
        colors: { "editor.background": "#1a1b26", "editor.foreground": "#c0caf5" },
        tokenColors: [{ scope: "keyword", settings: { foreground: "#bb9af7" } }],
      }),
    },
  ]);

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith("https://open-vsx.org/api/-/search")) {
      return Response.json({
        totalSize: 1,
        extensions: [
          {
            namespace: "enkia",
            name: "tokyo-night",
            displayName: "Tokyo Night",
            description: "Clean dark theme",
            version: "1.0.9",
            downloadCount: 500000,
            files: {
              download: "https://open-vsx.org/api/enkia/tokyo-night/1.0.9/file/tokyo-night.vsix",
              icon: "https://open-vsx.org/api/enkia/tokyo-night/1.0.9/file/icon.png",
            },
          },
        ],
      });
    }
    if (url === "https://open-vsx.org/api/enkia/tokyo-night") {
      return Response.json({
        namespace: "enkia",
        name: "tokyo-night",
        displayName: "Tokyo Night",
        version: "1.0.9",
        files: {
          download: "https://open-vsx.org/api/enkia/tokyo-night/1.0.9/file/tokyo-night.vsix",
        },
      });
    }
    if (url === "https://open-vsx.org/api/enkia/tokyo-night/1.0.9/file/tokyo-night.vsix") {
      return new Response(new Uint8Array(validVsix), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    if (url === "https://open-vsx.org/api/evil/redirect/file/evil.vsix") {
      return new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    }
    if (url === "https://open-vsx.org/api/huge/theme/file/huge.vsix") {
      // Streaming payload exceeding 5 MB without Content-Length header.
      const chunk = new Uint8Array(1024 * 1024);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 6; i++) controller.enqueue(chunk);
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/octet-stream" } });
    }
    return new Response("Not found", { status: 404 });
  };

  const { request } = makeRouteHarness(mockFetch);

  // 1. Search route
  const searchRes = await request("GET", "/api/themes/openvsx/search?q=tokyo");
  assert.equal(searchRes.status, 200);
  const extensions = searchRes.body.extensions as Array<{ extensionId: string }>;
  assert.equal(extensions.length, 1);
  assert.equal(extensions[0].extensionId, "enkia.tokyo-night");

  // 2. Fetch route by extensionId
  const fetchRes = await request("POST", "/api/themes/openvsx/fetch", { extensionId: "enkia.tokyo-night" });
  assert.equal(fetchRes.status, 200);
  const themes = fetchRes.body.themes as Array<{ label: string; theme: { colors: Record<string, string> } }>;
  assert.equal(themes.length, 1);
  assert.equal(themes[0].label, "Tokyo Night");
  assert.equal(themes[0].theme.colors["editor.background"], "#1a1b26");

  // 3. Reject non-OpenVSX downloadUrl
  const blockedUrlRes = await request("POST", "/api/themes/openvsx/fetch", {
    downloadUrl: "https://evil.example.com/theme.vsix",
  });
  assert.equal(blockedUrlRes.status, 400);

  // 4. Reject redirect hop to internal metadata IP (SSRF protection)
  const redirectRes = await request("POST", "/api/themes/openvsx/fetch", {
    downloadUrl: "https://open-vsx.org/api/evil/redirect/file/evil.vsix",
  });
  assert.equal(redirectRes.status, 400);

  // 5. Reject > 5 MB streaming VSIX payload
  assert.equal(OPENVSX_MAX_BYTES, 5 * 1024 * 1024);
  const hugeRes = await request("POST", "/api/themes/openvsx/fetch", {
    downloadUrl: "https://open-vsx.org/api/huge/theme/file/huge.vsix",
  });
  assert.equal(hugeRes.status, 413);
});

test("shared theme preferences validate grokbot palette, uiStyle, and adaptive custom theme packages", () => {
  const base = normalizeThemePreferences(null);
  assert.equal(base.uiStyle, "auto");

  const patched = patchThemePreferences(base, {
    themeSource: "custom",
    activeThemeId: "custom:grokbot-sand",
    uiStyle: "grokbot",
    importedThemes: [
      {
        id: "custom:grokbot-sand",
        name: "Grok Bot Custom",
        type: "dark",
        source: "custom",
        uiStyle: "grokbot",
        cssVariables: { "--bg-app": "#121212", "--fg": "#f5f5f5" },
        modes: {
          light: { "--bg-app": "#fcfcfc", "--fg": "#1c1c1c" },
          dark: { "--bg-app": "#121212", "--fg": "#f5f5f5" },
        },
        customCss: ".chat-view .bubble { border-radius: 18px; }",
        tokenColors: [],
      },
    ],
  });
  assert.equal(patched.themeSource, "custom");
  assert.equal(patched.uiStyle, "grokbot");
  assert.equal(patched.importedThemes[0]?.modes?.light?.["--bg-app"], "#fcfcfc");
  assert.equal(patched.importedThemes[0]?.uiStyle, "grokbot");
  assert.equal(patched.importedThemes[0]?.customCss, ".chat-view .bubble { border-radius: 18px; }");

  assert.throws(
    () => patchThemePreferences(base, { uiStyle: "invalid-style" }),
    (err: unknown) => (err as { status?: number }).status === 400,
  );
  assert.throws(
    () =>
      patchThemePreferences(base, {
        importedThemes: [
          {
            id: "custom:too-big",
            name: "Too Big",
            type: "dark",
            cssVariables: {},
            customCss: "a".repeat(CUSTOM_CSS_MAX_BYTES + 1),
            tokenColors: [],
          },
        ],
      }),
    (err: unknown) => (err as { status?: number }).status === 400,
  );
});
