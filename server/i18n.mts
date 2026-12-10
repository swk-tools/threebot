// Gateway server i18n runtime for push notifications, setup tasks, and API notices.
// Zero external dependencies; shares the exact catalogs, normalization, and ICU formatter with web/.
import type { IncomingMessage } from "node:http";
import { en } from "../shared/i18n/en.mts";
import { createFormatters, formatMessage } from "../shared/i18n/format.mts";
import {
  DEFAULT_LOCALE,
  LOCALE_LIST,
  LOCALE_META,
  SUPPORTED_LOCALES,
  matchLocale,
  normalizeLocale,
  type LocaleCode,
} from "../shared/i18n/locales.mts";
import type { Formatters, MessageKey, MessageParams, PartialMessageCatalog } from "../shared/i18n/types.mts";
import es from "../shared/i18n/locales/es.mts";
import ptBR from "../shared/i18n/locales/pt-BR.mts";
import fr from "../shared/i18n/locales/fr.mts";
import de from "../shared/i18n/locales/de.mts";
import ja from "../shared/i18n/locales/ja.mts";
import zhCN from "../shared/i18n/locales/zh-CN.mts";
import ko from "../shared/i18n/locales/ko.mts";

export {
  DEFAULT_LOCALE,
  LOCALE_LIST,
  LOCALE_META,
  SUPPORTED_LOCALES,
  normalizeLocale,
};
export type { Formatters, LocaleCode, MessageKey, MessageParams, PartialMessageCatalog };

export type ServerCatalogMap = Readonly<Record<LocaleCode, PartialMessageCatalog>>;

const SERVER_CATALOGS: ServerCatalogMap = {
  en,
  es,
  "pt-BR": ptBR,
  fr,
  de,
  ja,
  "zh-CN": zhCN,
  ko,
};

/** Accepted request shapes for `localeFromRequest`: Node `IncomingMessage`, Fetch `Request`, or header map. */
export type LocaleRequestLike =
  | Pick<IncomingMessage, "headers">
  | { readonly headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>> }
  | null
  | undefined;

function readHeader(req: LocaleRequestLike, name: string): string | null {
  if (!req || !req.headers) return null;
  if (typeof (req.headers as Headers).get === "function") {
    return (req.headers as Headers).get(name);
  }
  const record = req.headers as Readonly<Record<string, string | readonly string[] | undefined>>;
  const lower = name.toLowerCase();
  const direct = record[lower] ?? record[name];
  if (typeof direct === "string") return direct;
  if (Array.isArray(direct)) return direct.join(", ");
  // Fall back to case-insensitive scan for manually constructed header objects.
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() !== lower) continue;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.join(", ");
  }
  return null;
}

/**
 * Determine the best supported locale for an incoming gateway request.
 *
 * Precedence:
 * 1. Explicit `savedLocale` (user's persisted setting, unless empty or `"auto"`).
 * 2. Explicit `x-threebot-locale` request header (sent by clients with an active override).
 * 3. HTTP `Accept-Language` header (RFC 9110 quality weights + regional fallbacks).
 * 4. `DEFAULT_LOCALE` (`"en"`).
 */
export function localeFromRequest(
  req?: LocaleRequestLike,
  savedLocale?: string | null,
): LocaleCode {
  const fromSaved = matchLocale(savedLocale);
  if (fromSaved) return fromSaved;

  const explicitHeader = readHeader(req, "x-threebot-locale");
  const fromHeader = matchLocale(explicitHeader);
  if (fromHeader) return fromHeader;

  const acceptLanguage = readHeader(req, "accept-language");
  const fromAccept = matchLocale(acceptLanguage);
  if (fromAccept) return fromAccept;

  return DEFAULT_LOCALE;
}

/** Look up the loaded server catalog for a locale (always falls back to `en` per missing key). */
export function getServerCatalog(locale: LocaleCode): PartialMessageCatalog {
  return SERVER_CATALOGS[locale] ?? en;
}

/**
 * Translate and format a message key on the gateway server.
 * Falls back cleanly to English if a locale catalog does not yet define the key.
 */
export function tr(
  locale: LocaleCode | string | null | undefined,
  key: MessageKey,
  params?: MessageParams,
): string {
  const resolved = normalizeLocale(locale, DEFAULT_LOCALE);
  const catalog = SERVER_CATALOGS[resolved];
  const candidate = catalog?.[key];
  const template = typeof candidate === "string" && candidate.length > 0 ? candidate : en[key];
  return formatMessage(template, params, resolved);
}

/** Create locale-bound `Intl` formatters for server-side formatting (push timestamps, usage summaries, etc.). */
export function serverFormatters(locale: LocaleCode | string | null | undefined): Formatters {
  return createFormatters(normalizeLocale(locale, DEFAULT_LOCALE));
}

/**
 * Create an isolated server i18n instance with custom catalog overrides (useful for tests or
 * runtime catalog verification without mutating the default module catalogs).
 */
export function createServerI18n(overrides: Partial<Record<LocaleCode, PartialMessageCatalog>> = {}) {
  const catalogs: Record<LocaleCode, PartialMessageCatalog> = {
    ...SERVER_CATALOGS,
    ...overrides,
  };
  return {
    tr(locale: LocaleCode | string | null | undefined, key: MessageKey, params?: MessageParams): string {
      const resolved = normalizeLocale(locale, DEFAULT_LOCALE);
      const candidate = catalogs[resolved]?.[key];
      const template = typeof candidate === "string" && candidate.length > 0 ? candidate : en[key];
      return formatMessage(template, params, resolved);
    },
    localeFromRequest,
    formatters: serverFormatters,
  };
}
