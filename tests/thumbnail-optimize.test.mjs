import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { optimizeThumbnail, getThumbnailMetrics } = require('../fb-ads-system/crawler/thumbnail-optimize.js');

function fakeSharp(out) {
  return () => ({ rotate: () => ({ resize: () => ({ webp: () => ({ toBuffer: async () => out }) }) }) });
}
test('optimizes to smaller webp and metrics saved', async () => {
  const before = getThumbnailMetrics().savedBytes;
  const r = await optimizeThumbnail(Buffer.alloc(1000), { sharpImpl: fakeSharp(Buffer.alloc(200)), env: {} });
  assert.equal(r.optimized, true); assert.equal(r.contentType, 'image/webp'); assert.equal(r.savedBytes, 800);
  assert.equal(getThumbnailMetrics().savedBytes - before, 800);
});
test('fallback original on sharp error', async () => {
  const bad = () => { throw new Error('bad image'); };
  const r = await optimizeThumbnail(Buffer.alloc(100), { sharpImpl: bad, env: {} });
  assert.equal(r.optimized, false); assert.equal(r.outputBytes, 100);
});
test('env toggle off skips', async () => {
  const r = await optimizeThumbnail(Buffer.alloc(100), { sharpImpl: fakeSharp(Buffer.alloc(10)), env: { THUMBNAIL_OPTIMIZE: '0' } });
  assert.equal(r.optimized, false);
});
test('keeps original if webp larger', async () => {
  const r = await optimizeThumbnail(Buffer.alloc(100), { sharpImpl: fakeSharp(Buffer.alloc(150)), env: {} });
  assert.equal(r.optimized, false); assert.equal(r.outputBytes, 100);
});
