import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DEFAULT_LOCALE,
  LOCALE_LIST,
  LOCALE_META,
  SUPPORTED_LOCALES,
  en,
  extractPlaceholders,
  formatCurrency,
  formatDate,
  formatMessage,
  formatNumber,
  formatRelativeTime,
  formatTime,
  isSupportedLocale,
  matchLocale,
  normalizeLocale,
  parseAcceptLanguage,
  validateCatalog,
  validateMessageSyntax,
  type LocaleCode,
  type MessageCatalog,
} from "../shared/i18n/index.mts";
import { createServerI18n, getServerCatalog, localeFromRequest, serverFormatters, tr } from "./i18n.mts";

describe("shared/i18n locales & normalization", () => {
  test("defines all 8 supported locales with complete metadata", () => {
    assert.deepEqual([...SUPPORTED_LOCALES], ["en", "es", "pt-BR", "fr", "de", "ja", "zh-CN", "ko"]);
    assert.equal(LOCALE_LIST.length, 8);
    assert.equal(LOCALE_META.en.nativeName, "English");
    assert.equal(LOCALE_META.es.nativeName, "Español");
    assert.equal(LOCALE_META["pt-BR"].nativeName, "Português (Brasil)");
    assert.equal(LOCALE_META.fr.nativeName, "Français");
    assert.equal(LOCALE_META.de.nativeName, "Deutsch");
    assert.equal(LOCALE_META.ja.nativeName, "日本語");
    assert.equal(LOCALE_META["zh-CN"].nativeName, "简体中文");
    assert.equal(LOCALE_META.ko.nativeName, "한국어");
    for (const meta of LOCALE_LIST) {
      assert.equal(isSupportedLocale(meta.code), true);
      assert.equal(meta.bcp47, meta.code);
      assert.equal(meta.dir, "ltr");
    }
    assert.equal(isSupportedLocale("pt"), false);
    assert.equal(isSupportedLocale("zh"), false);
    assert.equal(isSupportedLocale(null), false);
  });

  test("normalizes single tags and regional/script fallbacks", () => {
    const cases: [string, LocaleCode][] = [
      ["en", "en"],
      ["en-US", "en"],
      ["en_GB", "en"],
      ["es", "es"],
      ["es-MX", "es"],
      ["es-419", "es"],
      ["ES_AR", "es"],
      ["pt", "pt-BR"],
      ["pt-BR", "pt-BR"],
      ["pt_br", "pt-BR"],
      ["pt-PT", "pt-BR"],
      ["fr", "fr"],
      ["fr-CA", "fr"],
      ["fr-CH", "fr"],
      ["de", "de"],
      ["de-AT", "de"],
      ["de_DE.UTF-8", "de"],
      ["ja", "ja"],
      ["ja-JP", "ja"],
      ["zh", "zh-CN"],
      ["zh-CN", "zh-CN"],
      ["zh_cn", "zh-CN"],
      ["zh-Hans", "zh-CN"],
      ["zh-Hans-SG", "zh-CN"],
      ["zh-TW", "zh-CN"],
      ["ko", "ko"],
      ["ko-KR", "ko"],
    ];
    for (const [input, expected] of cases) {
      assert.equal(normalizeLocale(input), expected, `normalizeLocale(${JSON.stringify(input)})`);
    }
  });

  test("parses Accept-Language quality weights, ties, q=0, and navigator.languages lists", () => {
    assert.deepEqual(
      parseAcceptLanguage("fr-CA, fr;q=0.9, en;q=0.8, de;q=0, *;q=0.1"),
      ["fr-CA", "fr", "en"],
    );
    assert.equal(normalizeLocale("de;q=0.5, ja-JP;q=0.9, en;q=0.8"), "ja");
    assert.equal(normalizeLocale("fr;q=0, es-MX;q=0.7"), "es");
    assert.equal(normalizeLocale("ru-RU, nl-NL;q=0.9, pt-PT;q=0.6"), "pt-BR");
    assert.equal(normalizeLocale(["sv-SE", "zh-Hans", "en-US"]), "zh-CN");
    assert.equal(normalizeLocale(["ru-RU", "ar-SA"]), DEFAULT_LOCALE);
    assert.equal(normalizeLocale(null), DEFAULT_LOCALE);
    assert.equal(normalizeLocale(undefined), DEFAULT_LOCALE);
    assert.equal(normalizeLocale(""), DEFAULT_LOCALE);
    assert.equal(normalizeLocale("auto"), DEFAULT_LOCALE);
    assert.equal(matchLocale("auto"), null);
    assert.equal(matchLocale("sv-SE"), null);
  });
});

describe("shared/i18n ICU formatting & Intl helpers", () => {
  test("interpolates named variables, preserves contractions, and handles ICU escaping", () => {
    assert.equal(formatMessage("Ask {bot}", { bot: "Aria" }, "en"), "Ask Aria");
    assert.equal(formatMessage("Couldn't move {bot} to {machine}", { bot: "Aria", machine: "Aegis" }, "en"), "Couldn't move Aria to Aegis");
    assert.equal(formatMessage("L'outil de {bot} est prêt", { bot: "Aria" }, "fr"), "L'outil de Aria est prêt");
    assert.equal(formatMessage("Use '{literal}' or ''quotes'' for {name}", { name: "Bob" }, "en"), "Use {literal} or 'quotes' for Bob");
    assert.equal(formatMessage("Missing {param} stays visible", {}, "en"), "Missing {param} stays visible");
    assert.equal(formatMessage("Count: {n}", { n: 12345 }, "en"), "Count: 12,345");
    assert.equal(formatMessage("Count: {n}", { n: 12345 }, "de"), "Count: 12.345");
    assert.equal(formatMessage("Done: {ratio, number, percent}", { ratio: 0.75 }, "en"), "Done: 75%");
  });

  test("handles ICU pluralization via Intl.PluralRules across zero/one/two/few/many/other and exact matches", () => {
    const enBots = "{count, plural, one {# Bot} other {# Bots}}";
    assert.equal(formatMessage(enBots, { count: 0 }, "en"), "0 Bots");
    assert.equal(formatMessage(enBots, { count: 1 }, "en"), "1 Bot");
    assert.equal(formatMessage(enBots, { count: 4 }, "en"), "4 Bots");
    assert.equal(formatMessage(enBots, { count: 1200 }, "en"), "1,200 Bots");

    // Explicit `zero` branch overrides CLDR `other`/`one` for 0.
    const withZero = "{count, plural, zero {Nothing open} one {# open to-do} other {# open to-dos}}";
    assert.equal(formatMessage(withZero, { count: 0 }, "en"), "Nothing open");
    assert.equal(formatMessage(withZero, { count: 1 }, "en"), "1 open to-do");
    assert.equal(formatMessage(withZero, { count: 3 }, "en"), "3 open to-dos");

    // Exact match `=0` / `=1` takes priority over CLDR categories.
    const withExact = "{count, plural, =0 {No rooms} =1 {One room} other {# rooms}}";
    assert.equal(formatMessage(withExact, { count: 0 }, "en"), "No rooms");
    assert.equal(formatMessage(withExact, { count: 1 }, "en"), "One room");
    assert.equal(formatMessage(withExact, { count: 5 }, "en"), "5 rooms");

    // French CLDR: 0 and 1 are `one`, 2 is `other`, 1_000_000 is `many`.
    const frBots = "{count, plural, one {# Bot} many {# de Bots} other {# Bots}}";
    assert.equal(formatMessage(frBots, { count: 0 }, "fr"), "0 Bot");
    assert.equal(formatMessage(frBots, { count: 1 }, "fr"), "1 Bot");
    assert.equal(formatMessage(frBots, { count: 2 }, "fr"), "2 Bots");
    assert.equal(formatMessage(frBots, { count: 1_000_000 }, "fr"), `${formatNumber(1_000_000, "fr")} de Bots`);

    // Polish CLDR exercises `one` (1), `few` (2..4, 22), and `many` (0, 5, 12).
    const plBots = "{count, plural, one {# bot} few {# boty} many {# botów} other {# bota}}";
    assert.equal(formatMessage(plBots, { count: 1 }, "pl"), "1 bot");
    assert.equal(formatMessage(plBots, { count: 3 }, "pl"), "3 boty");
    assert.equal(formatMessage(plBots, { count: 5 }, "pl"), "5 botów");
    assert.equal(formatMessage(plBots, { count: 22 }, "pl"), "22 boty");

    // Arabic CLDR exercises `zero`, `one`, `two`, `few`, `many`, `other`.
    const arBots = "{count, plural, zero {لا بوتات} one {بوت واحد} two {بوتان} few {# بوتات} many {# بوتاً} other {# بوت}}";
    assert.equal(formatMessage(arBots, { count: 0 }, "ar"), "لا بوتات");
    assert.equal(formatMessage(arBots, { count: 1 }, "ar"), "بوت واحد");
    assert.equal(formatMessage(arBots, { count: 2 }, "ar"), "بوتان");
    assert.equal(formatMessage(arBots, { count: 3 }, "ar"), `${formatNumber(3, "ar")} بوتات`);
    assert.equal(formatMessage(arBots, { count: 11 }, "ar"), `${formatNumber(11, "ar")} بوتاً`);

    // Japanese has only `other` in CLDR.
    const jaBots = "{count, plural, zero {Bot なし} other {# 台の Bot}}";
    assert.equal(formatMessage(jaBots, { count: 0 }, "ja"), "Bot なし");
    assert.equal(formatMessage(jaBots, { count: 1 }, "ja"), "1 台の Bot");
    assert.equal(formatMessage(jaBots, { count: 5 }, "ja"), "5 台の Bot");

    // Nested variables inside plural + offset.
    const nested = "{count, plural, offset:1 =0 {Nobody on {host}} =1 {{first} on {host}} one {{first} and # other on {host}} other {{first} and # others on {host}}}";
    assert.equal(formatMessage(nested, { count: 0, first: "Aria", host: "Aegis" }, "en"), "Nobody on Aegis");
    assert.equal(formatMessage(nested, { count: 1, first: "Aria", host: "Aegis" }, "en"), "Aria on Aegis");
    assert.equal(formatMessage(nested, { count: 2, first: "Aria", host: "Aegis" }, "en"), "Aria and 1 other on Aegis");
    assert.equal(formatMessage(nested, { count: 4, first: "Aria", host: "Aegis" }, "en"), "Aria and 3 others on Aegis");

    // ICU select block.
    const select = "{role, select, primary {Main Bot} creator {Bot Creator} other {Bot}}";
    assert.equal(formatMessage(select, { role: "primary" }, "en"), "Main Bot");
    assert.equal(formatMessage(select, { role: "creator" }, "en"), "Bot Creator");
    assert.equal(formatMessage(select, { role: "regular" }, "en"), "Bot");

    // Malformed runtime template never throws; returns raw template safely.
    assert.equal(formatMessage("Broken {unclosed", { unclosed: "x" }, "en"), "Broken {unclosed");
  });

  test("formats dates, times, relative times, numbers, and currencies via Intl", () => {
    const sample = new Date("2026-12-10T15:30:00Z");
    assert.equal(formatDate(sample, "en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }), "Dec 10, 2026");
    assert.match(formatDate(sample, "ja", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }), /2026年12月10日/);
    assert.equal(formatDate("not-a-date", "en"), "");

    assert.equal(formatTime(sample, "en", { hour: "numeric", minute: "2-digit", hour12: false, timeZone: "UTC" }), "15:30");
    assert.equal(formatTime("invalid", "en"), "");

    const now = Date.parse("2026-12-10T15:30:00Z");
    assert.equal(formatRelativeTime(now - 2_000, "en", { now }), "now");
    assert.equal(formatRelativeTime(now - 5 * 60_000, "en", { now }), "5 minutes ago");
    assert.equal(formatRelativeTime(now - 2 * 3_600_000, "es", { now }), "hace 2 horas");
    assert.equal(formatRelativeTime(now - 86_400_000, "en", { now }), "yesterday");
    assert.equal(formatRelativeTime(now + 86_400_000, "en", { now }), "tomorrow");
    assert.equal(formatRelativeTime(-3, "fr", { unit: "day" }), "il y a 3 jours");
    assert.equal(formatRelativeTime("invalid", "en", { now }), "");

    assert.equal(formatNumber(1234567.5, "en"), "1,234,567.5");
    assert.equal(formatNumber(1234567.5, "de"), "1.234.567,5");
    assert.equal(formatNumber(Number.NaN, "en"), "");

    assert.equal(formatCurrency(42.5, "USD", "en"), "$42.50");
    assert.match(formatCurrency(1500, "JPY", "ja"), /1,500/);
    assert.match(formatCurrency(99.9, "BRL", "pt-BR"), /99,90/);
    assert.equal(formatCurrency(Number.POSITIVE_INFINITY, "USD", "en"), "");
  });
});

describe("server/i18n runtime", () => {
  test("localeFromRequest respects precedence: savedLocale > x-threebot-locale > Accept-Language > en", () => {
    const req = { headers: { "accept-language": "fr-CA, en;q=0.8", "x-threebot-locale": "de-AT" } };
    assert.equal(localeFromRequest(req, "ja"), "ja");
    assert.equal(localeFromRequest(req, "pt"), "pt-BR");
    assert.equal(localeFromRequest(req, "auto"), "de");
    assert.equal(localeFromRequest(req, null), "de");
    assert.equal(localeFromRequest({ headers: { "accept-language": "pt-PT, en;q=0.5" } }), "pt-BR");
    assert.equal(localeFromRequest({ headers: { "accept-language": ["ru-RU", "es-MX;q=0.9"] } }), "es");
    assert.equal(localeFromRequest({ headers: new Headers({ "Accept-Language": "zh-Hans, en;q=0.5" }) }), "zh-CN");
    assert.equal(localeFromRequest({ headers: { "accept-language": "sv-SE" } }), "en");
    assert.equal(localeFromRequest(undefined), "en");
  });

  test("tr formats push notifications and gateway messages with fallback to en and custom catalogs", () => {
    assert.equal(tr("en", "push.routine.title", { bot: "Aria", routine: "Daily digest" }), "Aria · Daily digest");
    assert.equal(tr("en", "push.routine.failed"), "The run failed");
    assert.equal(tr("en", "gateway.machine.offlineNotice", { machine: "Air M5", count: 1 }), "From Threebot: Air M5 went offline with 1 thread running.");
    assert.equal(tr("en", "gateway.machine.offlineNotice", { machine: "Air M5", count: 3 }), "From Threebot: Air M5 went offline with 3 threads running.");

    // Every supported locale ships a populated, validated catalog and formats without throwing or exposing raw keys.
    for (const locale of SUPPORTED_LOCALES) {
      const cat = getServerCatalog(locale);
      assert.ok(cat);
      const rendered = tr(locale, "push.routine.failed");
      assert.ok(rendered.length > 0 && rendered !== "push.routine.failed");
      if (locale !== "en") {
        assert.notEqual(rendered, en["push.routine.failed"], `expected ${locale} translation for push.routine.failed`);
      }
      const check = validateCatalog(locale, cat);
      assert.equal(check.ok, true, `${locale} catalog invalid: ${check.issues.map((i) => i.message).join("; ")}`);
    }

    // Custom catalog overrides translate covered keys and fall back per-key to en for any missing ones.
    const i18n = createServerI18n({
      es: {
        "push.routine.failed": "Error personalizado",
        "gateway.machine.offlineNotice": "De Threebot: {machine} se desconectó con {count, plural, one {# hilo} other {# hilos}} en curso.",
      },
    });
    assert.equal(i18n.tr("es-MX", "push.routine.failed"), "Error personalizado");
    assert.equal(
      i18n.tr("es", "gateway.machine.offlineNotice", { machine: "Air M5", count: 2 }),
      "De Threebot: Air M5 se desconectó con 2 hilos en curso.",
    );
    assert.equal(i18n.tr("es", "push.bot.waiting"), "Waiting for you");

    const fmt = serverFormatters("de-AT");
    assert.equal(fmt.locale, "de");
    assert.equal(fmt.formatNumber(1024), "1.024");
  });
});

describe("validateCatalog strict parity & ICU syntax validator", () => {
  test("master en catalog passes validation with zero issues and covers all 9 namespaces", () => {
    const result = validateCatalog("en", en);
    assert.equal(result.ok, true, result.issues.map((issue) => issue.message).join("\n"));
    assert.equal(result.missingKeys.length, 0);
    assert.equal(result.extraKeys.length, 0);
    assert.equal(result.issues.length, 0);
    assert.ok(result.keyCount >= 250, `expected rich catalog, got ${result.keyCount} keys`);

    const keys = Object.keys(en);
    for (const prefix of ["common.", "nav.", "chat.", "cards.", "bots.", "settings.", "setup.", "push.", "gateway."]) {
      assert.ok(keys.some((key) => key.startsWith(prefix)), `en catalog covers namespace ${prefix}`);
    }
  });

  test("passes a valid full translation including idiomatic CJK plural reduction", () => {
    const jaCatalog: MessageCatalog = {
      ...en,
      "nav.botMapCount": "{count, plural, other {# 台の Bot}}",
      "nav.projectsOpenTodos": "{count, plural, zero {未完了なし} other {未完了 # 件}}",
      "chat.composer.placeholder": "{bot} に聞く",
    };
    const result = validateCatalog("ja", jaCatalog);
    assert.equal(result.ok, true, result.issues.map((issue) => issue.message).join("\n"));
  });

  test("flags missing keys, extra unknown keys, and empty values", () => {
    const broken: Record<string, unknown> = { ...en, "unknown.extraKey": "Oops" };
    delete broken["common.save"];
    broken["common.cancel"] = "   ";

    const result = validateCatalog("es", broken);
    assert.equal(result.ok, false);
    assert.deepEqual(result.missingKeys, ["common.save"]);
    assert.deepEqual(result.extraKeys, ["unknown.extraKey"]);
    assert.ok(result.issues.some((issue) => issue.code === "missing-key" && issue.key === "common.save"));
    assert.ok(result.issues.some((issue) => issue.code === "extra-key" && issue.key === "unknown.extraKey"));
    assert.ok(result.issues.some((issue) => issue.code === "empty-value" && issue.key === "common.cancel"));
  });

  test("flags placeholder mismatches, broken braces, missing plural other, and invalid categories", () => {
    const broken: Record<string, string> = {
      ...en,
      // Renamed placeholder `{bot}` -> `{nombre}`
      "chat.composer.placeholder": "Preguntar a {nombre}",
      // Missing placeholder `{machine}`
      "gateway.machine.offlineNotice": "{count, plural, one {# hilo} other {# hilos}}",
      // Broken unclosed brace
      "common.save": "Guardar {roto",
      // Stray closing brace
      "common.cancel": "Cancelar}",
      // Plural missing `other` branch
      "nav.botMapCount": "{count, plural, one {# Bot}}",
      // Invalid plural category `singular`
      "nav.roomsCount": "Salas, {count, plural, singular {# sala} other {# salas}}",
    };

    const result = validateCatalog("es", broken);
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((i) => i.code === "missing-placeholder" && i.key === "chat.composer.placeholder"));
    assert.ok(result.issues.some((i) => i.code === "extra-placeholder" && i.key === "chat.composer.placeholder"));
    assert.ok(result.issues.some((i) => i.code === "missing-placeholder" && i.key === "gateway.machine.offlineNotice"));
    assert.ok(result.issues.some((i) => i.code === "invalid-syntax" && i.key === "common.save"));
    assert.ok(result.issues.some((i) => i.code === "invalid-syntax" && i.key === "common.cancel"));
    assert.ok(result.issues.some((i) => i.code === "missing-plural-other" && i.key === "nav.botMapCount"));
    assert.ok(result.issues.some((i) => i.code === "invalid-plural-category" && i.key === "nav.roomsCount"));

    assert.equal(validateMessageSyntax("{count, plural, one {# item} other {# items}}"), null);
    assert.equal(validateMessageSyntax("Unclosed {brace")?.code, "invalid-syntax");
    assert.deepEqual(extractPlaceholders("{bot}: {count, plural, one {# item in {room}} other {# items in {room}}}"), ["bot", "count", "room"]);
  });
});

describe("Hermes client strings", () => {
  test("every hermes key ships in all 8 locales with the same placeholders, and pushes are translated", () => {
    const keys = (Object.keys(en) as Array<keyof typeof en>).filter((key) => key.startsWith("hermes.") || key.startsWith("push.hermes.") || key === "settings.pane.hermes");
    assert.ok(keys.length >= 80, `expected the Hermes block, found ${keys.length} keys`);
    for (const locale of SUPPORTED_LOCALES) {
      const cat = getServerCatalog(locale) as Partial<Record<keyof typeof en, string>>;
      for (const key of keys) {
        const value = cat[key];
        assert.ok(typeof value === "string" && value.trim().length > 0, `${locale} is missing ${key}`);
        assert.deepEqual(extractPlaceholders(value), extractPlaceholders(en[key]), `${locale} ${key} placeholders`);
        assert.equal(validateMessageSyntax(value), null, `${locale} ${key} syntax`);
      }
      const waiting = tr(locale, "push.hermes.waiting", { name: "NAS" });
      assert.match(waiting, /NAS/);
      if (locale !== "en") assert.notEqual(waiting, tr("en", "push.hermes.waiting", { name: "NAS" }), `${locale} translates push.hermes.waiting`);
      assert.match(tr(locale, "hermes.usage.tokens", { count: 2 }), /2/);
    }
  });
});
