import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estimateFps } from '../video_source.js';

const frames = (fps, n, skip = new Set()) => {
  const out = [];
  for (let i = 0; i < n; i++) if (!skip.has(i)) out.push(i / fps);
  return out;
};

test('estimateFps snaps exact frame intervals to common rates', () => {
  assert.equal(estimateFps(frames(25, 10)), 25);
  assert.equal(estimateFps(frames(30000 / 1001, 10)), 29.97);
  assert.equal(estimateFps(frames(60, 10)), 60);
});

test('estimateFps ignores dropped frames (larger gaps)', () => {
  assert.equal(estimateFps(frames(30, 12, new Set([3, 4, 7]))), 30);
});

test('estimateFps returns null with too few samples', () => {
  assert.equal(estimateFps([0, 0.04]), null);
  assert.equal(estimateFps([0, 0, 0, 0]), null);
});
