/**
 * Strict Content-Security-Policy for Bot-rendered HTML pages.
 * Keeps inline interactive scripts/charts and local data/blob assets working
 * while blocking all outbound network fetches, forms, base hijacking, and external resources.
 */
export const BOT_PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

export const BOT_PAGE_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${BOT_PAGE_CSP}">`;

/** Sandbox attribute for Bot HTML page iframes: inline scripts only, no same-origin or popups. */
export const BOT_PAGE_SANDBOX = "allow-scripts";

const LEADING_TRIVIA = /^(?:\uFEFF|\s|<!--[\s\S]*?-->|<!doctype\b[^>]*>)+/i;
const OPENING_HTML = /^<html\b[^>]*>/i;
const OPENING_HEAD = /^<head\b[^>]*>/i;

/**
 * Inject `<head>` prefix markup (CSP meta, theme styles) at the very beginning of the document's
 * real `<head>`, skipping leading comments/doctype so commented-out `<head>` tags cannot bypass CSP.
 */
export function injectBotPageHead(html: string, headPrefix: string): string {
  let cursor = 0;
  const skipTrivia = () => {
    const match = LEADING_TRIVIA.exec(html.slice(cursor));
    if (match) cursor += match[0].length;
  };
  skipTrivia();
  const htmlMatch = OPENING_HTML.exec(html.slice(cursor));
  if (htmlMatch) {
    const afterHtml = cursor + htmlMatch[0].length;
    cursor = afterHtml;
    skipTrivia();
    const headMatch = OPENING_HEAD.exec(html.slice(cursor));
    if (headMatch) {
      const insertAt = cursor + headMatch[0].length;
      return html.slice(0, insertAt) + headPrefix + html.slice(insertAt);
    }
    return html.slice(0, afterHtml) + `<head>${headPrefix}</head>` + html.slice(afterHtml);
  }
  const headMatch = OPENING_HEAD.exec(html.slice(cursor));
  if (headMatch) {
    const insertAt = cursor + headMatch[0].length;
    return html.slice(0, insertAt) + headPrefix + html.slice(insertAt);
  }
  return `<!doctype html><html><head>${headPrefix}</head><body>${html}</body></html>`;
}

/** Add strict CSP and theme defaults without broadening a Page's sandbox permissions. */
export function themedWorkspacePage(html: string, dark: boolean) {
  const foreground = dark ? "#f5f5f5" : "#1c1c1c";
  const background = dark ? "#141414" : "#ffffff";
  const style = `<style id="bot-workspace-theme">:root{color-scheme:${dark ? "dark" : "light"};--background:${background};--foreground:${foreground};--primary:${foreground};--primary-foreground:${background};--border:${dark ? "#ffffff22" : "#00000022"}}html,body{background:${background}!important;color:${foreground};font-family:system-ui,sans-serif}body{margin:0 auto;padding:16px;box-sizing:border-box;max-width:760px;font-size:16px;line-height:1.5}button,input,select,textarea{font:inherit}button{border-radius:999px;padding:8px 16px}h1{font-size:28px;margin:0 0 20px}h2{font-size:24px}</style>`;
  return injectBotPageHead(html, BOT_PAGE_CSP_META + style);
}
