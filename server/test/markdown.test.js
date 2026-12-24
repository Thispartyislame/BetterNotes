import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendHTML, htmlToMarkdown, htmlToText, markdownToHTML } from '../markdown.js';

test('checkboxes become checklist items and come back', () => {
  const md = '- [ ] milk\n- [x] bread\n  - [ ] rye';
  const html = markdownToHTML(md);
  assert.equal(html, '<ul class="checklist"><li>milk</li><li data-checked="true">bread<ul class="checklist"><li>rye</li></ul></li></ul>');
  assert.equal(htmlToMarkdown(html), md);
});

test('Markdown survives a round trip', () => {
  for (const md of [
    '# Title\n\nText with **bold**, *italic*, ~~gone~~ and `code`',
    'line one\nline two',
    '1. one\n2. two\n   - nested',
    '> quote\n> more',
    '```\nif (a < b) {}\n\n  indented\n```',
    '| a | b |\n| --- | --- |\n| 1 | x<br>y |',
    '[site](https://example.com/?a=1&b=2)',
    'see https://example.com/ now',
    '- [ ]',
    'Fish & chips < 5 > 3',
  ]) assert.equal(htmlToMarkdown(markdownToHTML(md)), md);
});

test('a list with and without checkboxes is split', () => {
  assert.equal(markdownToHTML('- [ ] a\n- b'), '<ul class="checklist"><li>a</li></ul><ul><li>b</li></ul>');
});

test('HTML, scripts and unsafe links in Markdown are never active', () => {
  const html = markdownToHTML('<script>alert(1)</script>\n\nx <img src=x onerror=alert(1)> [a](javascript:alert(1)) ![p](https://example.com/p.png)\n\n[q](https://e.com/"onclick="x)');
  assert.doesNotMatch(html, /<script|<img|href="javascript|"onclick/i);
  assert.match(html, /&lt;script&gt;/);
});

test('appending never changes what is there', () => {
  const old = '<p style="color:red">x&nbsp;<b>y</b></p>';
  assert.equal(appendHTML(old, '<p>z</p>'), `${old}<p>z</p>`);
  assert.equal(appendHTML('<ul class="checklist"><li>a</li></ul>', markdownToHTML('- [x] b\n\nend')), '<ul class="checklist"><li>a</li><li data-checked="true">b</li></ul><p>end</p>');
  assert.equal(appendHTML('<ul><li>a</li></ul>', markdownToHTML('- [ ] b')), '<ul><li>a</li></ul><ul class="checklist"><li>b</li></ul>');
});

test('images stored in a note are named, not returned', () => {
  assert.equal(htmlToMarkdown('<p>a <img src="data:image/png;base64,AAAA" alt="cat"></p>'), 'a [image: cat]');
  assert.equal(htmlToMarkdown('<a class="attachment" download="x.pdf" href="data:application/pdf;base64,AAAA">x.pdf</a>'), '[attachment: x.pdf]');
});

test('plain text matches what the app stores', () => {
  assert.equal(htmlToText('<h1>T</h1><p>a<br>b &amp; c</p><ul class="checklist"><li>d</li></ul>'), 'T\na\nb & c\nd');
});
