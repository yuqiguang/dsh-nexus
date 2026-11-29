import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const text = (await readFile('src/message.txt', 'utf8')).trim();
assert.ok(text.length >= 3 && text.length <= 500, 'Example message must have 3–500 characters');
console.log('Source check passed');
