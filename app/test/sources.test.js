// Source text extraction: what Claude reads and cites. Run with `npm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transcriptText } from '../server/sources/acquire.js';
import { htmlToMarkdown } from '../server/sources/html.js';

test('rolling auto-captions keep only new words, with a [m:ss] marker about once a minute', () => {
  const vtt = [
    'WEBVTT',
    '00:00:01.000 --> 00:00:03.000\nhello there',
    '00:00:03.000 --> 00:00:05.000\nhello there general', // repeats the line above, then adds a word
    '00:00:05.000 --> 00:00:07.000\n<c>kenobi</c> &amp; friends', // tags dropped, entities decoded
    '00:01:10.000 --> 00:01:12.000\nlater on',
  ].join('\n\n');
  assert.equal(transcriptText(vtt), '[0:01] hello there general kenobi & friends \n\n[1:10] later on');
});

test('web pages keep the main content, links made absolute, code exactly', () => {
  const html = '<html><head><title>A &amp; B</title></head><body><nav><a href="/x">Menu</a></nav><main>' +
    '<h1>Title</h1><p>Some <b>bold</b> text with a <a href="/doc">link</a>.</p>' +
    `<p>${'filler '.repeat(80)}</p>` +
    '<pre><code>if (a &lt; b) {\n  go();\n}</code></pre><ul><li>one</li><li>two</li></ul></main><footer>Footer</footer></body></html>';
  const { title, markdown } = htmlToMarkdown(html, 'https://ex.com/page');
  assert.equal(title, 'A & B');
  assert.ok(markdown.startsWith('# Title\n\nSome **bold** text with a [link](https://ex.com/doc).'));
  assert.ok(markdown.includes('```\nif (a < b) {\n  go();\n}\n```'), 'code kept with its indentation');
  assert.ok(markdown.endsWith('- one\n- two'));
  assert.ok(!/Menu|Footer/.test(markdown), 'navigation and footer dropped');
});
