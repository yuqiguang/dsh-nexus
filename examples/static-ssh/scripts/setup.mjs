import { readFile, writeFile } from 'node:fs/promises';
const content = await readFile(new URL('../gitignore.template', import.meta.url), 'utf8');
try { await writeFile(new URL('../.gitignore', import.meta.url), content, { flag: 'wx' }); }
catch (error) { if (error.code !== 'EEXIST') throw error; }
console.log('Example Git ignore rules prepared');
