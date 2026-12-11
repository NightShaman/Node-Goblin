import test from 'node:test';
import assert from 'node:assert/strict';
import { boundedHostDescription, normalizeHostMetadata } from './lib/host-metadata.mjs';

const stamp = '2026-12-11T00:00:00.000Z';
const size = value => Buffer.byteLength(JSON.stringify(value));
test('preserves all runner capabilities, reports partial normalized coverage and isolates siblings', () => {
  const capabilities = Object.fromEntries(['codex', 'claude', 'gemini', 'antigravity'].map(name => [name, { protocol: 1, available: true }]));
  const host = normalizeHostMetadata({ hostname: 'a', platform: 'linux', ...capabilities,
    addresses: Array.from({ length: 64 }, (_, i) => ({ family: 'IPv4', address: `10.1.0.${i + 1}`, interface: 'e'.repeat(64) })) });
  const result = boundedHostDescription(host, stamp);
  assert.ok(size(result) <= 8192);
  assert.deepEqual(result.addressCoverage, { partial: true, reported: 64 });
  assert.ok(result.addresses.length > 0 && result.addresses.length < 64);
  assert.deepEqual(result.addresses, host.addresses.slice(0, result.addresses.length));
  for (const key of Object.keys(capabilities)) assert.deepEqual(result[key], capabilities[key]);
  const sibling = { ...host, addresses: [] };
  assert.deepEqual(boundedHostDescription(sibling, stamp), { ...sibling, observedAt: stamp });
});
test('UTF-8 exact limit and one byte over, including timestamp and coverage overhead', () => {
  // Exercise the packer independently; normalization still rejects Unicode hostnames.
  const host = { hostname: '界😀', addresses: [{ interface: 'a'.repeat(128) }] };
  host.hostname += 'x'.repeat(8192 - size({ ...host, observedAt: stamp }));
  assert.equal(size(boundedHostDescription(host, stamp)), 8192);
  host.hostname += 'x';
  const packed = boundedHostDescription(host, stamp);
  assert.deepEqual(packed.addresses, []);
  assert.ok(size(packed) <= 8192 && packed.addressCoverage.partial);
});
