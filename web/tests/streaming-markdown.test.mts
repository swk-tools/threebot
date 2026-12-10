import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildOnce, entryChunk } from './support.mts';

// The real Markdown pipeline (GFM, math, prose and Bot links), rendered to HTML on the server: a
// message split into blocks while it streams must read exactly as the whole message does.
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({
  configFile: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'streaming-markdown', resolveId: (id) => id.endsWith('virtual:streaming-markdown') ? '\0streaming-markdown' : undefined,
    load: (id) => id === '\0streaming-markdown' ? `
      export { createElement, Fragment } from 'react';
      export { renderToStaticMarkup } from 'react-dom/server';
      export { RichMarkdown } from ${JSON.stringify(src + 'components/RichMarkdown.tsx')};
      export { markdownBlocks } from ${JSON.stringify(src + 'lib/streamingMarkdown.ts')};` : undefined }],
  ssr: { noExternal: true, external: ['mermaid', 'dompurify', 'katex', 'shiki'] }, build: { ssr: 'virtual:streaming-markdown', write: false },
});
const directory = await mkdtemp(join(tmpdir(), 'bot-streaming-markdown-'));
await symlink(fileURLToPath(new URL('../node_modules/', import.meta.url)), join(directory, 'node_modules'), 'junction');
for (const output of bundle.output) if (output.type === 'chunk') await writeFile(join(directory, output.fileName), output.code);
after(() => rm(directory, { recursive: true, force: true }));
const { createElement: h, Fragment, renderToStaticMarkup, RichMarkdown, markdownBlocks } = await import(pathToFileURL(join(directory, entryChunk(bundle).fileName)).href);

const bots = [{ slug: 'ada', name: 'Ada' }];
const html = (blocks: string[]) => renderToStaticMarkup(h(Fragment, null, ...blocks.map((text, key) => h(RichMarkdown, { key, bots }, text)))).replace(/>\s+</g, '><');

const samples: Record<string, string> = {
  paragraphs: 'One **bold** line.\n\nTwo with a [link](https://example.com) and https://example.org.\n\n\nThree after two blank lines.',
  'code fence with blank lines': 'Before:\n\n```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\nAfter.',
  'tilde fence holding backticks': '~~~md\n```\n\nnot a fence end\n```\n~~~\n\nDone.',
  'indented fence end is code': '```\nline\n\n    ```\n\nstill code\n```\n\nOut.',
  'unclosed fence while streaming': 'Intro.\n\n```py\nprint(1)\n\nprint(2)',
  'loose list': '- one\n\n- two\n\n  continued under two\n\n- three\n\nAfter the list.',
  'ordered lists': '1. first\n2. second\n\nBreak.\n\n3. third\n\n4) other',
  'nested list with code': '- item\n\n  ```js\n  x();\n\n  y();\n  ```\n\n- next',
  'indented code block': 'Text.\n\n    code a\n\n    code b\n\nText.',
  table: 'Intro.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n| C |\n| - |\n| 3 |',
  blockquotes: '> quoted\n> more\n\n> second quote\n\nPlain.',
  'display math with blank line': 'Formula:\n\n$$\na = b\n\n+ c\n$$\n\nAnd \\[\nx\n\n\\]\n\nthen $x^2$ inline.',
  headings: '# Title\n\nSetext\n---\n\n***\n\n## End',
  'reference links': 'See [docs][d].\n\nMore.\n\n[d]: https://example.com',
  footnotes: 'Claim.[^1]\n\nMore.\n\n[^1]: Source.',
  'bot mention and thread link': 'Ask @Ada about it.\n\nThen [thread](t3-thread://abc).',
  'html comment': 'A\n\n<!-- hidden\n\nstill hidden -->\n\nB',
  'thematic break after list': '- a\n- b\n\n---\n\nTail',
  // Counterexamples from review: indented fence ends, long math fences, definitions in quotes.
  'indented fence and indented end': '  ```\nline\n    ```\n\nstill code\n  ```\n\nafter',
  'four-dollar math fence': '$$$$\na\n\nb\n$$$$\n\nend',
  'one-line display math': '$$x = 1$$\n\nText.\n\n$$\ny\n\nz\n$$\n\nDone.',
  'definition in a quote': 'See [docs][d].\n\nMore.\n\n> [d]: https://example.com',
  'escaped bracket definition': 'See [a\\]b].\n\nMore.\n\n[a\\]b]: https://example.com',
  'fence inside a list item end': '- item\n  ```\n  a\n\n```\n\nb\n```\n\nc',
  'quoted fence': '> ```\n> a\n\n> b\n\nc',
  'indented math fence end': '$$\na = 1\n $$\n\nParagraph\n\n$$\nb = 2\n\nc = 3\n$$',
  'HTML declaration': 'Before\n\n<!DOCTYPE html\n\nnot a paragraph>\n\nAfter',
  'CRLF line ends': '```js\na\n```\r\n\n```\nb\n\nc\n```\r\n\r\nDone.',
};

for (const [name, text] of Object.entries(samples)) test(`streaming blocks render the same as the whole message: ${name}`, () => {
  const whole = html([text]);
  // Every prefix, as the message arrives token by token.
  for (let end = 1; end <= text.length; end++) {
    const prefix = text.slice(0, end);
    const blocks = markdownBlocks(prefix);
    assert.equal(html(blocks), html([prefix]), `prefix ${end} of ${name}`);
  }
  assert.equal(html(markdownBlocks(text)), whole);
});

test('a long message splits into blocks, and definitions that span the message keep it whole', () => {
  assert.deepEqual(markdownBlocks('a\n\nb\n\n```\nc\n\nd\n```\n\ne'), ['a', 'b', '```\nc\n\nd\n```', 'e']);
  assert.deepEqual(markdownBlocks('- a\n\n- b\n\nc'), ['- a\n\n- b', 'c']);
  assert.deepEqual(markdownBlocks('a\n\n$$\nx\n\ny\n$$\n\nb'), ['a', '$$\nx\n\ny\n$$', 'b']);
  assert.deepEqual(markdownBlocks('a\n\n> ```\nx\n\ny'), ['a', '> ```\nx\n\ny'], 'after a fence in a container the rest stays whole');
  assert.equal(markdownBlocks('x\n\n[r]: https://example.com').length, 1);
  assert.equal(markdownBlocks('x\n\ny[^1]\n\n[^1]: note').length, 1);
});
