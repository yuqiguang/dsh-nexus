import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const text = (await readFile('src/message.txt', 'utf8')).trim().replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const html = await readFile('dist/index.html', 'utf8');
assert.ok(html.includes(`<h1>${text}</h1>`), 'Built page must contain the current source message');
console.log('Artifact check passed');
