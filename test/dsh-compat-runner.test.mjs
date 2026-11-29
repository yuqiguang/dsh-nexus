import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compatibilityManifest, compatibilityOptions } from '../scripts/check-dsh-compat.mjs';

test('host snapshots pin all public DSH packages and preserve unrelated locked dependencies', () => {
  const source = { engines: { dsh: '>=0.2.0-0 <0.3.0-0' }, version: '0.2.72',
    devDependencies: { '@deepseek-ai/dsh': '0.2.1-rc.2', typescript: '6.0.3' },
    peerDependencies: { '@deepseek-ai/dsh-workspace': '>=0.2.0-0 <0.3.0-0', react: '18.3.1' } };
  const snapshot = compatibilityManifest(source, '0.2.2-rc.5');
  assert.equal(snapshot.private, true);
  assert.equal(snapshot.devDependencies['@deepseek-ai/dsh'], '0.2.2-rc.5');
  assert.equal(snapshot.peerDependencies['@deepseek-ai/dsh-workspace'], '0.2.2-rc.5');
  assert.equal(snapshot.devDependencies.typescript, '6.0.3');
  assert.equal(snapshot.peerDependencies.react, '18.3.1');
  assert.equal(source.devDependencies['@deepseek-ai/dsh'], '0.2.1-rc.2');
  assert.equal(source.private, undefined);
  const current = compatibilityManifest(source, '0.2.2-rc.5', { '@deepseek-ai/cordis': '~4.1.0', zod: '4.6.6' });
  assert.equal(current.devDependencies.zod, '4.6.6');
  assert.equal(current.peerDependencies['@deepseek-ai/cordis'], '~4.1.0');
  const preview = compatibilityManifest(source, '0.2.3-alpha.3', { '@deepseek-ai/cordis': '~4.2.0-alpha.2', react: '^19.3.1', 'react-dom': '^19.3.1' });
  assert.equal(preview.peerDependencies.react, '^19.3.1');
  assert.equal(preview.devDependencies.react, '^19.3.1');
  assert.equal(preview.devDependencies['react-dom'], '^19.3.1');
  assert.equal(preview.peerDependencies['react-dom'], undefined);
  assert.equal(source.peerDependencies.react, '18.3.1');
  assert.throws(() => compatibilityManifest(source, '0.2.2-rc.5', { 'react-router': '*' }));
  for (const version of ['0.3.0-alpha.1', '../profile', 'latest', '0.1.9']) assert.throws(() => compatibilityManifest(source, version));
});

test('compatibility targets are exact, deduplicated and parsed before work begins', () => {
  assert.deepEqual(compatibilityOptions([], '0.2.2-rc.5'), { versions: ['0.2.2-rc.5'], smoke: false, offline: false });
  assert.deepEqual(compatibilityOptions(['--version', '0.2.1-rc.2', '--version', '0.2.2-rc.5', '--version', '0.2.1-rc.2', '--smoke', '--offline'], '0.2.2-rc.5'),
    { versions: ['0.2.1-rc.2', '0.2.2-rc.5'], smoke: true, offline: true });
  for (const args of [['--version'], ['--version', 'latest'], ['--version', '../profile'], ['--unknown']]) assert.throws(() => compatibilityOptions(args, '0.2.2-rc.5'));
});
