import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FileListSource } from '../src/io/pcd_dir_source.js';

const fakeFile = (rel, text) => ({ name: rel.slice(rel.lastIndexOf('/') + 1), webkitRelativePath: rel, text: async () => text });
const MANIFEST = (kind) => JSON.stringify({ format: 'png-sequence', frame_pattern: 'frame_%06d.png', frame_count: 2, point_width: 4, point_height: 2, scale: 1, center: 0, kind });

test('FileListSource only reads top-level files of the picked directory', async () => {
  const src = new FileListSource([
    fakeFile('seq/manifest.json', MANIFEST('full')),
    fakeFile('seq/player_0.json', '{"images":[],"annotations":[],"tag":"root"}'),
    // 子目录里的同名文件不能覆盖顶层(Map 按文件名建索引,后到者会赢)。
    fakeFile('seq/bg/manifest.json', MANIFEST('background')),
    fakeFile('seq/old/player_0.json', '{"images":[],"annotations":[],"tag":"old"}'),
  ]);
  assert.equal((await src.readManifest()).kind, 'full');
  assert.equal((await src.readJsonNamed('player_0.json')).tag, 'root');
  assert.deepEqual((await src.listNames()).sort(), ['manifest.json', 'player_0.json']);
});

test('FileListSource keeps files without webkitRelativePath (plain file input)', async () => {
  const src = new FileListSource([{ name: 'manifest.json', webkitRelativePath: '', text: async () => MANIFEST('full') }]);
  assert.equal((await src.readManifest()).frameCount, 2);
});
