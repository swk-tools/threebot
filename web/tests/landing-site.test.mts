// The static site at threebot.dev (web/public/welcome, assembled by .github/workflows/landing.yml): every page's
// canonical URL, structured data and local links, the sitemap and robots.txt, the calls to action, and the files
// the workflow publishes. Reads the files only; nothing is built or served.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { landingPath } from '../../server/exposure.mts';

const site = fileURLToPath(new URL('../public/welcome/', import.meta.url));
const repo = fileURLToPath(new URL('../../', import.meta.url));
const read = (file: string) => readFileSync(site + file, 'utf8');
// Like assert.match, but names the pattern instead of printing the whole page when it fails.
const has = (text: string, pattern: RegExp, where: string) => assert.ok(pattern.test(text), `${where}: expected ${pattern}`);
const lacks = (text: string, pattern: RegExp, where: string) => assert.ok(!pattern.test(text), `${where}: unexpected ${pattern}`);

// Each page, by the URL it is published at.
const PAGES: Record<string, string> = {
  'https://threebot.dev/': 'index.html',
  'https://threebot.dev/docs/': 'docs/index.html',
  'https://threebot.dev/roadmap/': 'roadmap/index.html',
  'https://threebot.dev/vs/grok-bot/': 'vs/grok-bot/index.html',
  'https://threebot.dev/vs/openclaw/': 'vs/openclaw/index.html',
};
const RELEASES = 'https://github.com/swk-tools/threebot/releases/latest';
const SOURCE = 'https://github.com/swk-tools/threebot';

const jsonLd = (html: string) => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
const types = (html: string) => jsonLd(html).flatMap((doc) => (doc['@graph'] ?? [doc]).flatMap((node: { '@type': string | string[] }) => node['@type']));

// The workflow copies welcome/ to the site root and to /welcome/, so a site path maps back to a file in welcome/.
const fileFor = (url: string) => {
  let file = url.replace(/[?#].*$/, '').replace(/^\/welcome\//, '/').slice(1);
  if (file === '' || file.endsWith('/')) file += 'index.html';
  return file;
};
// Built by the workflow (npm run build:ball), not checked in.
const BUILT = new Set(['img/ball.js']);

for (const [url, file] of Object.entries(PAGES)) {
  test(`${url} names itself canonical, with valid structured data and working local links`, () => {
    const html = read(file);
    has(html, new RegExp(`<link rel="canonical" href="${url.replace(/[.]/g, '\\.')}"\\s*/?>`), file);
    has(html, /<link rel="icon" href="\/welcome\/img\/favicon-32\.png"/, file);
    assert.ok(jsonLd(html).length > 0, 'has JSON-LD');
    // The workflow writes the latest release into this exact shape; anything else would silently go stale.
    const versions = html.match(/"softwareVersion": "[^"]*"/g) ?? [];
    assert.ok(versions.length > 0 && versions.every((v) => /"softwareVersion": "\d+\.\d+\.\d+"/.test(v)), `softwareVersion in ${file}`);
    for (const [, ref] of html.matchAll(/(?:href|src|poster)="(\/[^"]*)"/g)) {
      const target = fileFor(ref);
      if (!BUILT.has(target)) assert.ok(existsSync(site + target), `${file} links to ${ref}, but ${target} is missing`);
    }
    for (const [, id] of html.matchAll(/<use href="#([^"]+)"/g)) has(html, new RegExp(`id="${id}"`), `${file} uses #${id}`);
    lacks(html, /raw\.githubusercontent\.com|RokaSwK\/threebot/, `${file} points installs and links at threebot.dev and swk-tools`);
    lacks(html, /Star on GitHub/, file);
  });
}

test('the landing page also works where the gateway serves it at /welcome/: it links only to what the gateway serves', () => {
  // Every other page lives only on threebot.dev, so the landing page names it by its full URL.
  for (const [, ref] of read('index.html').matchAll(/(?:href|src|poster)="(\/[^"]*)"/g)) {
    assert.ok(landingPath(ref.replace(/[?#].*$/, '')), `index.html links to ${ref}, which the gateway does not serve; use https://threebot.dev${ref}`);
  }
});

test('the landing page describes the app and answers the common questions', () => {
  const html = read('index.html');
  const app = jsonLd(html).flatMap((doc) => doc['@graph'] ?? [doc]).find((node) => [node['@type']].flat().includes('SoftwareApplication'));
  assert.equal(app.codeRepository, SOURCE);
  assert.ok(app.featureList.length >= 8);
  assert.ok(types(html).includes('FAQPage'));
});

test('the comparison pages carry an app and an FAQ, and are linked from the landing page and docs', () => {
  for (const page of ['vs/grok-bot/index.html', 'vs/openclaw/index.html']) {
    const found = types(read(page));
    assert.ok(found.includes('SoftwareApplication') && found.includes('FAQPage'), `${page} has ${found}`);
  }
  for (const page of ['index.html', 'docs/index.html']) {
    has(read(page), /href="(https:\/\/threebot\.dev)?\/vs\/grok-bot\/"/, page);
    has(read(page), /href="(https:\/\/threebot\.dev)?\/vs\/openclaw\/"/, page);
    has(read(page), /href="(https:\/\/threebot\.dev)?\/roadmap\/"/, page);
  }
});

test('the landing page ships an interactive Model Picker with latest Claude, Codex, Gemini and Meta models', () => {
  const html = read('index.html');
  has(html, /data-mp-sheet/, 'interactive model picker sheet');
  has(html, /id="i-gemini"/, 'Gemini symbol');
  has(html, /id="i-meta"/, 'Meta symbol');
  for (const model of [
    'Claude Opus 5.5', 'Claude Sonnet 5.5', 'Claude Fable 5.2', 'Claude Haiku 5.5',
    'GPT-6.2 Astra', 'GPT-6.2 Sol', 'GPT-6.1 Terra', 'GPT-6 Luna',
    'Gemini 4 Neon', 'Gemini 4 Hydrogen', 'Gemini 4 Carbon', 'Gemini 4 Argon',
    'Muse Wonder', 'Muse Spark 1.3', 'Muse Ember 1.1',
  ]) has(html, new RegExp(model.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `model ${model}`);
  lacks(html, /model-sheet\.webp/, 'static model-sheet image replaced');
  lacks(html, /Claude Opus 4\.|Claude Fable 5\.[01]\b|Claude Opus 5(?!\.5)\b|GPT-[45]\b|Gemini [23]\b/, 'no legacy models');
  has(html, /Google Gemini/, 'Google Gemini listed');
  has(html, /Meta Muse Code/, 'Meta Muse Code listed');
});

test('the roadmap page shows upcoming Soon™ work and dated shipped releases with live stars', () => {
  const html = read('roadmap/index.html');
  has(html, /data-filter="upcoming"/, 'upcoming filter');
  has(html, /data-filter="shipped"/, 'shipped filter');
  has(html, /Soon&trade;/, 'Soon™ badge');
  has(html, /https:\/\/github\.com\/swk-tools\/threebot\/releases\/tag\/v0\.1\.40/, 'v0.1.40 release link');
  has(html, /https:\/\/github\.com\/swk-tools\/threebot\/releases\/tag\/v0\.1\.0/, 'v0.1.0 release link');
  has(html, /<span data-star-count>\d+(?:\.\d+)?[KMBT]?<\/span>/, 'roadmap star badge');
  has(html, /https:\/\/api\.github\.com\/repos\/swk-tools\/threebot["']/, 'roadmap live star fetch');
});

test('every call to action offers Download and the GitHub source', () => {
  for (const file of ['index.html', 'vs/grok-bot/index.html', 'vs/openclaw/index.html']) {
    const ctas = [...read(file).matchAll(/<div class="cta[^"]*">([\s\S]*?)<\/div>/g)].map((m) => m[1]);
    assert.ok(ctas.length >= 2, `${file} has a hero and a closing call to action`);
    for (const cta of ctas) {
      has(cta, new RegExp(`href="${RELEASES}"[^>]*>[\\s\\S]*?Download`), file);
      has(cta, new RegExp(`href="${SOURCE}"[^>]*>[\\s\\S]*?View (?:source )?on GitHub`), file);
    }
  }
});

test('the landing page leads with Download and shows the GitHub star count in the nav and both GitHub CTAs', () => {
  const html = read('index.html');
  const counts = [...html.matchAll(/<span data-star-count>(\d+(?:\.\d+)?[KMBT]?)<\/span>/g)];
  assert.equal(counts.length, 3, 'nav, hero CTA, and closing CTA each carry a star count');
  has(html, new RegExp(`<nav[\\s\\S]*?href="${SOURCE}"[^>]*>[\\s\\S]*?GitHub[\\s\\S]*?data-star-count[\\s\\S]*?</nav>`), 'nav GitHub button');
  has(html, new RegExp(`<nav[\\s\\S]*?<a class="btn sm[^"]*" href="${RELEASES}"[^>]*>Download</a>[\\s\\S]*?</nav>`), 'nav Download button');
  const ctas = [...html.matchAll(/<div class="cta[^"]*">([\s\S]*?)<\/div>/g)].map((m) => m[1]);
  assert.equal(ctas.length, 2, 'index.html has a hero and a closing CTA');
  for (const cta of ctas) {
    has(cta, new RegExp(`href="${SOURCE}"[^>]*>[\\s\\S]*?View on GitHub[\\s\\S]*?data-star-count`), 'index.html CTA');
  }
  has(html, /https:\/\/api\.github\.com\/repos\/swk-tools\/threebot["']/, 'live star count fetch');
  // Download and the star count come straight after the lede, before the install box, so they sit above the fold.
  const hero = html.slice(html.indexOf('<header class="hero"'), html.indexOf('</header>'));
  const [heroCta, heroInstall] = [hero.indexOf('<div class="cta'), hero.indexOf('id="install"')];
  assert.ok(heroCta >= 0 && heroCta < heroInstall, 'the hero CTA comes before the install box');
});

test('the sitemap and robots.txt list every page', () => {
  const urls = [...read('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  const docGuideUrls = readdirSync(site + 'docs', { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(`${site}docs/${entry.name}/index.html`))
    .map((entry) => `https://threebot.dev/docs/${entry.name}/`);
  assert.deepEqual(
    urls.sort(),
    [...Object.keys(PAGES), ...docGuideUrls, 'https://threebot.dev/llms.txt', 'https://threebot.dev/llms-full.txt'].sort(),
  );
  const robots = read('robots.txt');
  assert.match(robots, /^Allow: \/$/m);
  assert.match(robots, /^Sitemap: https:\/\/threebot\.dev\/sitemap\.xml$/m);
  assert.match(robots, /llms\.txt/);
  assert.match(robots, /llms-full\.txt/);
});

test('the deploy workflow publishes the pages, the llms files and both installers', () => {
  const workflow = readFileSync(repo + '.github/workflows/landing.yml', 'utf8');
  for (const line of [
    'cp -R web/public/welcome/vs _site/vs',
    'cp -R web/public/welcome/docs _site/docs',
    'cp -R web/public/welcome/roadmap _site/roadmap',
    'cp web/public/welcome/llms.txt _site/llms.txt',
    'cp web/public/welcome/llms-full.txt _site/llms-full.txt',
    'cp install.sh _site/install.sh',
    'cp install.ps1 _site/install.ps1',
    'cp web/src/landing/sw-reset.js _site/sw.js',
  ]) assert.ok(workflow.includes(line), line);
  assert.match(workflow, /_site\/vs\/\*\/index\.html/, 'the release version is written into the comparison pages too');
  assert.match(workflow, /_site\/roadmap\/index\.html/, 'the release version and stars are written into the roadmap page too');
  assert.match(workflow, /data-star-count/, 'the live star count is written into the landing page on deploy');
  assert.ok(existsSync(repo + 'install.ps1') && existsSync(repo + 'install.sh'));
  for (const file of ['llms.txt', 'llms-full.txt']) assert.match(read(file), /threebot\.dev\/install\.sh/);
});
