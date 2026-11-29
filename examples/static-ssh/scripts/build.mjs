import { mkdir, readFile, writeFile } from 'node:fs/promises';
const text = (await readFile('src/message.txt', 'utf8')).trim();
const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
await mkdir('dist', { recursive: true });
await writeFile('dist/index.html', `<!doctype html><meta charset="utf-8"><title>Nexus deployment example</title><h1>${escaped}</h1>\n`);
