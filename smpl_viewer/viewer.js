// label_mocap/smpl_viewer/viewer.js
import * as THREE from 'three';
import { createRenderer, applyContainerResize, CameraModes, withDataRotation } from '../smpl_render/index.js';
import { loadLocalA1SequenceFromFileList, loadLocalA1SequenceFromFiles, loadLocalA1SequenceFromDirSource, loadVideoSequence } from './local_data.js';
import { fsAccessSupported, DirSource, videoOpenSupported, pickVideoFile, jsonOpenSupported, pickJsonFile } from '../label/src/io/dir_source.js';
import { VideoSource } from '../label/src/io/video_source.js';
import { loadModel } from '../smpl_core/smpl_model.js';
import { AnnoTimeline } from '../smpl_edit/anno_timeline.js';
import { PersonPanel } from '../smpl_edit/person_panel.js';
import { findMarked, countMarked, markedSummary } from '../smpl_edit/frame_marks.js';
import { personLabel } from '../smpl_edit/person_files.js';

// Shared schema with kps3d_viewer.html
// BONES: [child_kp_idx, parent_kp_idx, group]
// SMPL joint indices match the 24-joint convention used by data_convert.
const BONES = [
  [0,3,0],[3,6,0],[6,9,0],[9,12,0],[12,15,0],
  [9,13,1],[13,16,1],[16,18,1],[18,20,1],[20,22,1],
  [9,14,2],[14,17,2],[17,19,2],[19,21,2],[21,23,2],
  [0,1,3],[1,4,3],[4,7,3],[7,10,3],
  [0,2,4],[2,5,4],[5,8,4],[8,11,4],
];
const BONE_COLORS = [0xd4b800, 0x4da6ff, 0xff7733, 0x33cc66, 0xcc44cc];

const ANGLES = [
  ['R-Elbow',16,18,20], ['L-Elbow',17,19,21],
  ['R-Knee',  1, 4, 7], ['L-Knee',  2, 5, 8],
  ['R-Shoulder',9,16,18], ['L-Shoulder',9,17,19],
  ['R-Hip',  0, 1, 4], ['L-Hip',  0, 2, 5],
  ['Spine',  0, 6,12],
];

const params = new URLSearchParams(location.search);
const validate = params.get('validate') === '1';

const $ = id => document.getElementById(id);
const status = $('status');
function setStatus(t) { status.textContent = t; }
const smplModelUrl = new URL('../smpl_web_viewer/public/models/smpl_neutral.meta.json', import.meta.url);

// ── Three.js skeleton ─────────────────────────────────────────────────────
const renderer = createRenderer({ canvas: $('c') });
const scene = new THREE.Scene();

// Lighting — hemisphere + key directional. Cheap, looks decent on white skin.
scene.add(new THREE.HemisphereLight(0xddeeff, 0x223344, 0.55));
const keyLight = new THREE.DirectionalLight(0xffffff, 0.85);
keyLight.position.set(3, 5, -2);
scene.add(keyLight);
scene.add(new THREE.AmbientLight(0xffffff, 0.15));

let cam = null;            // CameraModes instance, created after meta loads
let bgNear = null;         // 3D-mode near image plane (1.5m)
let bgFar = null;          // both-mode far image plane (50m)
let bgTex = null;          // shared texture for both planes
// `dataRotCw` rotates BOTH the SMPL geometry (vertices/joints) and the bg
// texture by N×90° clockwise about the camera -Z axis. Camera intrinsics &
// extrinsics never change. Each press of CCW/CW shifts dataRotCw by ∓1 mod 4.
// 0 = native capture, 1 = 90° CW (turns sideways portrait into "upright"
// from the camera's POV after flipping the canvas? no — just rotates
// content; user picks whichever orientation reads).
let dataRotCw = 0;
let mesh = null;
let bonesGroup = null;
let pointsGroup = null;
let frustum = null;
let grid = null;
let axes = null;
let gridSize = 20;
let gridStep = 0.5;

const flags = { mesh: true, points: true, bones: true, grid: true, axes: false, bg: true };
let personShown = true;    // 当前帧当前人物有无可渲染 SMPL(无则只显示底图)

// Re-evaluate visibility of mode-sensitive helpers (grid hidden in 2D).
function applyVisibility() {
  if (!cam) return;
  if (mesh) mesh.visible = flags.mesh && personShown;
  if (pointsGroup) pointsGroup.visible = flags.points && personShown;
  if (bonesGroup) bonesGroup.visible = flags.bones && personShown;
  if (grid) grid.visible = flags.grid && cam.mode === '3d';
  if (axes) axes.visible = flags.axes && cam.mode === '3d';
  // Two image planes: far always on (visible from both modes), near only in 3D.
  // 缺图帧 map=null:不画白板。
  if (bgFar) bgFar.visible = flags.bg && !!bgFar.material.map;
  if (bgNear) bgNear.visible = flags.bg && !!bgNear.material.map && cam.mode === '3d';
  if (frustum) frustum.visible = cam.mode === '3d';
}

// Rebuild grid geometry. Larger range + tighter spacing → cleaner read.
function buildGrid() {
  if (grid) {
    scene.remove(grid);
    grid.geometry.dispose();
    grid.material.dispose();
    grid = null;
  }
  // Rounded divisions ensures lines fall on integer offsets when step is whole.
  const divisions = Math.max(2, Math.round(gridSize / gridStep));
  grid = new THREE.GridHelper(gridSize, divisions, 0x6695c8, 0x4a6080);
  grid.position.y = -1.0;
  grid.material.opacity = 0.85;
  grid.material.transparent = true;
  grid.material.depthWrite = false;
  scene.add(grid);
}

function ensureGridAxes() {
  if (!grid) buildGrid();
  if (!axes) {
    axes = new THREE.AxesHelper(0.5);
    axes.visible = flags.axes;
    scene.add(axes);
  }
}

function makeFrustum(meta, rotN = 0) {
  // Frustum mirrors what camera_modes.js does: when N is odd the new
  // "vertical" axis is the original sensor width, so use fx; otherwise fy.
  // Result: 3D mode's wireframe always matches the rotated 2D-aligned fov.
  const odd = rotN % 2 === 1;
  const newH = odd ? meta.image_w : meta.image_h;
  const newFy = odd ? meta.K.fx : meta.K.fy;
  const fovY = 2 * Math.atan(newH / (2 * newFy));    // radians
  const aspect = odd ? meta.image_h / meta.image_w
                     : meta.image_w / meta.image_h;
  const d = 2.0;
  const h = 2 * Math.tan(fovY / 2) * d;
  const w = h * aspect;
  const corners = [
    new THREE.Vector3( w/2,  h/2, -d), new THREE.Vector3(-w/2,  h/2, -d),
    new THREE.Vector3(-w/2, -h/2, -d), new THREE.Vector3( w/2, -h/2, -d),
  ];
  const O = new THREE.Vector3();
  const segs = [
    O, corners[0], O, corners[1], O, corners[2], O, corners[3],
    corners[0], corners[1], corners[1], corners[2],
    corners[2], corners[3], corners[3], corners[0],
  ];
  const geom = new THREE.BufferGeometry().setFromPoints(segs);
  return new THREE.LineSegments(geom, new THREE.LineBasicMaterial({ color: 0x66aaff }));
}

function rebuildFrustum() {
  if (!cam || !curSeq) return;
  if (frustum) {
    scene.remove(frustum);
    frustum.geometry.dispose();
    frustum.material.dispose();
  }
  frustum = makeFrustum(curSeq.meta, dataRotCw);
  frustum.frustumCulled = false;
  scene.add(frustum);
}

// ── Sequence loading ──────────────────────────────────────────────────────
let curSeq = null;
let curFrame = 0;
let curN = 0;
let frameCache = new Map();
let playing = false;
let fps = 24;
let lastTickTs = 0;
let accT = 0;
let seqEpoch = 0;          // bumped on every selectSeq; stale loads bail
let frameBusy = false;     // gate for tick() to avoid concurrent setFrame
let smplModel = null;
let smplWorker = null;
let requestId = 0;
let fallbackJsonFile = null;
let fallbackImageFiles = [];
let curPersonId = 0;       // 多人物:当前查看的人物(curSeq.persons 里的 id)
let timeline = null, personPanel = null;

async function ensureSmplWorker() {
  if (!smplModel) {
    smplModel = await loadModel(smplModelUrl);
  }
  if (!smplWorker) {
    smplWorker = new Worker(new URL('../smpl_core/smpl_worker.js', import.meta.url), { type: 'module' });
    smplWorker.postMessage({ type: 'init', model: smplModel });
  }
  return smplWorker;
}

async function forwardFrame(frame) {
  const worker = await ensureSmplWorker();
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    const cleanup = () => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
    };
    // worker 脚本加载/运行失败只会触发 error 事件,不监听则这帧永远挂起。
    const onError = (event) => { cleanup(); reject(new Error(event.message || 'smpl worker error')); };
    const onMessage = (event) => {
      const msg = event.data;
      if (msg.requestId !== id && msg.type !== 'ready') return;
      if (msg.type === 'ready') return;
      cleanup();
      if (msg.type === 'error') {
        reject(new Error(msg.message));
        return;
      }
      resolve({
        verts: new Float32Array(msg.vertices),
        joints: new Float32Array(msg.joints),
      });
    };
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    worker.postMessage({ type: 'frame', requestId: id, frame });
  });
}

async function selectSeq(seqOrId) {
  // Stop the play loop and bump epoch — any in-flight setFrame from prior
  // sequence will see a stale epoch and bail before mutating scene state.
  playing = false;
  $('btn-play').textContent = '▶ 播放';
  $('btn-play').classList.remove('on');
  seqEpoch++;
  const myEpoch = seqEpoch;

  const localSeq = typeof seqOrId === 'string' ? curSeq : seqOrId;
  if (!localSeq) return;
  const seqId = `${localSeq.src}/${localSeq.name}`;
  setStatus(`loading ${seqId}…`);
  const meta = localSeq.meta;
  if (!smplModel) {
    smplModel = await loadModel(smplModelUrl);
  }
  const faces = smplModel.faces;
  if (myEpoch !== seqEpoch) return;

  if (mesh) { scene.remove(mesh); mesh.geometry.dispose(); mesh.material.dispose(); mesh = null; }
  if (bonesGroup) { scene.remove(bonesGroup); disposeGroup(bonesGroup); bonesGroup = null; }
  if (pointsGroup) { scene.remove(pointsGroup); disposeGroup(pointsGroup); pointsGroup = null; }
  if (frustum) { scene.remove(frustum); frustum.geometry.dispose(); frustum.material.dispose(); frustum = null; }
  if (bgNear) { scene.remove(bgNear); bgNear.geometry.dispose(); bgNear.material.dispose(); bgNear = null; }
  if (bgFar) { scene.remove(bgFar); bgFar.geometry.dispose(); bgFar.material.dispose(); bgFar = null; }
  if (bgTex) { bgTex.dispose(); bgTex = null; }
  if (cam) { cam.controls.dispose(); cam = null; }
  // 释放上一个序列的 VideoSource(纹理+<video>+objectURL),避免泄漏。新序列若也带
  // videoSource,经下面 spread 进 curSeq;不要把它和 bgTex 混淆——bgTex 在视频分支
  // 不持有 VideoTexture(见 applyFrame),故上面 bgTex.dispose() 不会误删视频纹理。
  if (curSeq?.videoSource && curSeq.videoSource !== localSeq.videoSource) {
    curSeq.videoSource.dispose();
  }
  clearFrameCache();

  curSeq = { ...localSeq, meta, faces };
  if (!curSeq.persons) curSeq.persons = [{ id: 0, frames: curSeq.frames, marks: new Uint8Array(meta.n_frames).fill(1) }];
  curPersonId = curSeq.persons[0].id;
  curSeq.frames = curSeq.persons[0].frames;
  curN = meta.n_frames;
  curFrame = 0;
  dataRotCw = 0;     // reset rotation per-sequence

  $('frame-slider').max = curN - 1;
  $('frame-info').textContent = `0 / ${curN - 1}`;

  ensureGridAxes();
  cam = withDataRotation(new CameraModes({ canvas: renderer.domElement, meta }));
  cam._followLiveTarget = true;  // 保 viewer 原本的 3D 逐帧跟随手感(同步 controls.target)。
  // 学习本序列真实图像尺寸：主点居中到 W/2,H/2(否则按写死的 1920×1080 主点落错像素
  // → 人体偏左上、偏小)。焦距保留工厂默认,用户可在内参面板微调。
  cam.configureForImage({ width: meta.image_w, height: meta.image_h });
  syncIntrinsicsPanel();
  resize();

  // Two image planes share one texture. Far plane (z=-50) is the 2D-aligned
  // backdrop and stays visible in 3D too; near plane (z=-1.5) is the
  // frustum-near preview, only shown in 3D. depthTest stays enabled so
  // the body mesh, which writes depth, occludes the near plane correctly
  // ("near bg inside is not erased" per spec — body sits between camera
  // and near plane only when user orbits inside the frustum).
  const bgMatNear = new THREE.MeshBasicMaterial({
    color: 0xffffff, depthWrite: false, side: THREE.DoubleSide,
  });
  const bgMatFar = new THREE.MeshBasicMaterial({
    color: 0xffffff, depthWrite: false, side: THREE.DoubleSide,
  });
  bgNear = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), bgMatNear);
  bgFar = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), bgMatFar);
  bgNear.renderOrder = 0;
  bgFar.renderOrder = -1;     // far renders before near
  scene.add(bgNear);
  scene.add(bgFar);

  // White skin + simple lighting (Lambert is cheap and looks fine here).
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(smplModel.v_templateShape[0] * 3), 3));
  geom.setIndex(new THREE.BufferAttribute(new Uint32Array(faces), 1));
  geom.computeVertexNormals();
  mesh = new THREE.Mesh(geom, new THREE.MeshLambertMaterial({
    color: 0xf0f0f0, side: THREE.DoubleSide,
  }));
  mesh.frustumCulled = false;   // bbox stays at origin since we update positions in-place
  mesh.renderOrder = 5;
  scene.add(mesh);

  pointsGroup = new THREE.Group();
  pointsGroup.frustumCulled = false;
  pointsGroup.renderOrder = 11;
  scene.add(pointsGroup);
  for (let i = 0; i < 24; i++) {
    const p = new THREE.Mesh(
      new THREE.SphereGeometry(0.025, 8, 6),
      new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, depthWrite: false }));
    p.frustumCulled = false;
    p.renderOrder = 11;
    pointsGroup.add(p);
  }
  bonesGroup = new THREE.Group();
  bonesGroup.frustumCulled = false;
  bonesGroup.renderOrder = 11;
  scene.add(bonesGroup);
  for (const [, , g] of BONES) {
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]),
      new THREE.LineBasicMaterial({ color: BONE_COLORS[g], depthTest: false }));
    line.frustumCulled = false;
    line.renderOrder = 11;
    bonesGroup.add(line);
  }
  frustum = makeFrustum(meta, dataRotCw);
  frustum.frustumCulled = false;
  scene.add(frustum);

  try { await applyFrame(0); }
  catch (_) { /* stale-epoch — outer return below */ }
  if (myEpoch !== seqEpoch) return;

  // applyFrame called set3DFollowTarget(pelvis_0), which re-aimed the saved
  // _pose3D quaternion to face pelvis. This is the "prime" step that prevents
  // the first 2D→3D switch from snap-correcting on the next OrbitControls
  // tick.

  // 用户偏好: 切换序列后立即跳到 2D 对齐, 让数据切换可视化.
  cam.snapTo('2d');
  applyMode('2d');
  resize();   // 关键: snapTo('2d') 后按 2D letterbox 策略重排 buffer+aspect,
              // 否则 buffer 仍是构造时 3D/fill 的容器全尺寸 → 与 2D 图像 aspect 错配,
              // 纵向数据缩放时被非等比拉伸(与 label app.js snapTo→resize 对齐)。
  refreshMarks();
  setStatus(`${seqId} ready (${curN} frames) · ${marksSummary()} · 2D`);
}

// ── 有/无标注条 + 人物切换 ────────────────────────────────────────────────
function curPerson() { return curSeq?.persons?.find((p) => p.id === curPersonId) ?? null; }

function refreshMarks() {
  if (!curSeq) return;
  timeline?.setData({
    n: curN, current: curFrame,
    rows: curSeq.persons.map((p) => ({ mask: p.marks, active: p.id === curPersonId, label: personLabel(p.id) })),
  });
  personPanel?.render(curSeq.persons.map((p) => ({ id: p.id, count: countMarked(p.marks), dirty: false })), curPersonId);
}

function marksSummary() {
  return markedSummary(curSeq.persons.map((p) => ({ label: personLabel(p.id), count: countMarked(p.marks) })));
}

function stopPlaying() {
  playing = false;
  $('btn-play').textContent = '▶ 播放';
  $('btn-play').classList.remove('on');
}

// 切人物:换 frames 源,停在原帧重绘(纹理缓存共用,SMPL 缓存按人物 id 分开)。
function selectPerson(id) {
  if (!curSeq || id === curPersonId) return;
  const p = curSeq.persons.find((q) => q.id === id); if (!p) return;
  curPersonId = id;
  curSeq.frames = p.frames;
  refreshMarks();
  setFrame(curFrame).catch(() => {});
  setStatus(`当前人物: ${personLabel(id)}(已标注 ${countMarked(p.marks)} 帧)`);
}

function jumpMarked(dir) {
  const p = curPerson(); if (!p) return;
  stopPlaying();
  const j = findMarked(p.marks, curFrame, dir);
  if (j < 0) { setStatus(dir > 0 ? '后面没有已标注帧' : '前面没有已标注帧'); return; }
  setFrame(j);
}

// 当前人物第 i 帧的 SMPL 前向(null = 该帧无 SMPL,只显示底图)。
// 缓存挂在 frameCache 项的 smpl Map 上(按人物 id),切人物不必重载纹理。
async function smplFor(i, cacheEntry) {
  const frame = curSeq.frames[i];
  if (!frame) return null;
  const hit = cacheEntry?.smpl.get(curPersonId);
  if (hit) return hit;
  const out = await forwardFrame(frame);
  const r = { verts: out.verts, joints: out.joints, rootPos: new Float32Array(frame.root_pos), rootRota: new Float32Array(frame.root_rota) };
  cacheEntry?.smpl.set(curPersonId, r);
  return r;
}

async function loadFrame(i) {
  // Returns {smpl|null, tex} — fetched in parallel, cached.
  // Caller must handle epoch/staleness; this is a pure data fetch.
  //
  // 视频分支:不进 frameCache(每次 seek 复用同一个共享 VideoTexture,缓存无意义且
  // 会让多个 frame 缓存项指向同一纹理 → selectSeq 清理时混淆生命周期)。图像分支
  // 才走 createObjectURL+TextureLoader 的 per-frame 纹理 + 缓存复用。
  if (curSeq.videoSource) {
    const myEpoch = seqEpoch;
    const [smpl] = await Promise.all([
      smplFor(i, null),
      curSeq.videoSource.seek(i),   // seek 完成后 texture.needsUpdate=true
    ]);
    if (myEpoch !== seqEpoch) throw new Error('stale-epoch');
    return { smpl, tex: curSeq.videoSource.texture, isVideo: true };   // 共享 VideoTexture,不缓存、不 dispose
  }
  const myEpoch = seqEpoch;
  let entry = frameCache.get(i);
  if (entry) {
    frameCache.delete(i); frameCache.set(i, entry);   // LRU:刷新为最近使用
  } else {
    const imageFile = curSeq.images[i]?.getFile ? await curSeq.images[i].getFile() : curSeq.images[i];
    // 缺图的帧照常显示人体,只是没有底图(matchImages 允许 null 项)。
    const tex = imageFile ? await loadImageTexture(imageFile) : null;
    if (myEpoch !== seqEpoch) {
      tex?.dispose();
      throw new Error('stale-epoch');
    }
    // 并发的同帧请求(拖滑条)可能先一步落了缓存:复用它,丢掉自己这份。
    const raced = frameCache.get(i);
    if (raced) { tex?.dispose(); entry = raced; }
    else {
      entry = { tex, smpl: new Map() };
      frameCache.set(i, entry);
      evictFrameCache();
    }
  }
  const smpl = await smplFor(i, entry);
  if (myEpoch !== seqEpoch) throw new Error('stale-epoch');
  return { smpl, tex: entry.tex };
}

// 图像纹理缓存上限:每张 1080p 纹理约 8MB 显存,不设上限会随浏览帧数无限增长。
const FRAME_CACHE_MAX = 32;

function loadImageTexture(imageFile) {
  const imageUrl = URL.createObjectURL(imageFile);
  return new Promise((resolve, reject) => {
    new THREE.TextureLoader().load(
      imageUrl,
      t => { URL.revokeObjectURL(imageUrl); t.colorSpace = THREE.SRGBColorSpace; resolve(t); },
      undefined,
      err => { URL.revokeObjectURL(imageUrl); reject(err); });
  });
}

function evictFrameCache() {
  for (const [k, e] of frameCache) {
    if (frameCache.size <= FRAME_CACHE_MAX) break;
    if (e.tex === bgTex) continue;   // 正在显示的不淘汰
    e.tex?.dispose();
    frameCache.delete(k);
  }
}

function clearFrameCache() {
  for (const e of frameCache.values()) e.tex?.dispose();
  frameCache.clear();
}

function disposeGroup(group) {
  group.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); });
}

// Atomically apply a fully-loaded frame to the scene.
// All geometry/texture updates land in the same RAF tick to avoid
// the "new mesh + old image" tear during playback or seq switch.
async function applyFrame(i) {
  const myEpoch = seqEpoch;
  const f = await loadFrame(i);
  if (myEpoch !== seqEpoch) return;

  curFrame = i;
  $('frame-slider').value = curFrame;
  $('frame-info').textContent = `${curFrame} / ${curN - 1}`;
  timeline?.setCurrent(curFrame);

  // background image — bind same texture to both planes
  bgNear.material.map = f.tex;
  bgNear.material.needsUpdate = true;
  bgFar.material.map = f.tex;
  bgFar.material.needsUpdate = true;
  // bgTex 只追踪图像 per-frame 纹理(供下次 selectSeq dispose)。视频分支的纹理是
  // VideoSource 持有的共享 VideoTexture,生命周期归 videoSource.dispose(),绝不让
  // bgTex 指向它,否则 selectSeq 的 bgTex.dispose() 会误删正在用的视频纹理。
  bgTex = f.isVideo ? null : f.tex;

  // 当前人物本帧无 SMPL:只显示底图,隐藏人体,角度/根面板清空。
  personShown = !!f.smpl;
  if (!f.smpl) {
    layoutBg();
    $('angle-list').innerHTML = '<div class="ar"><span>本帧无标注</span><span>—</span></div>';
    $('r-pos').textContent = '—'; $('r-rot').textContent = '—'; $('r-rotmag').textContent = '—';
    return;
  }
  const sm = f.smpl;

  // Rotation about camera -Z (i.e. the source-coord +Z axis comes out of
  // screen → +Z is "out". A clockwise rotation as seen looking *down* the
  // -Z direction maps (x, y) → (y, -x). N applications give Nx 90° CW.
  const cR = Math.cos(dataRotCw * Math.PI / 2);
  const sR = Math.sin(dataRotCw * Math.PI / 2);
  // CW rotation about -Z (camera-out) keeping right-hand frame:
  //   x' =  cos·x + sin·y
  //   y' = -sin·x + cos·y
  // (When dataRotCw=1 → x'=y, y'=-x.)
  function rot(x, y) {
    return [cR * x + sR * y, -sR * x + cR * y];
  }

  // mesh verts (rotated, write into geometry buffer in place)
  const pos = mesh.geometry.attributes.position;
  const dst = pos.array;
  for (let v = 0, vlen = sm.verts.length; v < vlen; v += 3) {
    const x = sm.verts[v], y = sm.verts[v + 1];
    dst[v] = cR * x + sR * y; dst[v + 1] = -sR * x + cR * y; dst[v + 2] = sm.verts[v + 2];
  }
  pos.needsUpdate = true;
  mesh.geometry.computeVertexNormals();

  // joints + bones (rotated)
  const rotJ = new Float32Array(24 * 3);
  for (let j = 0; j < 24; j++) {
    const x = sm.joints[j * 3], y = sm.joints[j * 3 + 1];
    const [rx, ry] = rot(x, y);
    rotJ[j * 3] = rx; rotJ[j * 3 + 1] = ry; rotJ[j * 3 + 2] = sm.joints[j * 3 + 2];
    pointsGroup.children[j].position.set(rx, ry, sm.joints[j * 3 + 2]);
  }
  // 原地写骨段端点:setFromPoints 在 r160 每次都新建 BufferAttribute(新 GL buffer)。
  for (let bi = 0; bi < BONES.length; bi++) {
    const [a, b] = BONES[bi];
    const attr = bonesGroup.children[bi].geometry.attributes.position;
    attr.setXYZ(0, rotJ[a * 3], rotJ[a * 3 + 1], rotJ[a * 3 + 2]);
    attr.setXYZ(1, rotJ[b * 3], rotJ[b * 3 + 1], rotJ[b * 3 + 2]);
    attr.needsUpdate = true;
  }
  cam.set3DFollowTarget(new THREE.Vector3(rotJ[0], rotJ[1], rotJ[2]));

  // SMPL root pos/rota — also rotated about camera -Z, then displayed.
  const [rpx, rpy] = rot(sm.rootPos[0], sm.rootPos[1]);
  const rotatedRootPos = [rpx, rpy, sm.rootPos[2]];
  // Compose camera-out rotation onto the root axis-angle.
  // Axis-angle (vec, magnitude=angle) → quaternion → premultiply → axis-angle.
  const rrAngle = Math.hypot(sm.rootRota[0], sm.rootRota[1], sm.rootRota[2]);
  const qRoot = new THREE.Quaternion();
  if (rrAngle > 1e-9) {
    qRoot.setFromAxisAngle(
      new THREE.Vector3(sm.rootRota[0] / rrAngle, sm.rootRota[1] / rrAngle, sm.rootRota[2] / rrAngle),
      rrAngle);
  }
  // CW rotation about camera-out (-Z world): rotation axis is +Z (camera out
  // is -Z, but data rotation is CW *seen by camera*, which is +Z in the
  // right-handed world frame), angle = -dataRotCw·π/2.
  const qCam = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 0, 1), -dataRotCw * Math.PI / 2);
  const qComposed = qCam.clone().multiply(qRoot);
  // back to axis-angle for display
  const composedAxis = new THREE.Vector3();
  let composedAngle = 2 * Math.acos(Math.min(1, Math.max(-1, qComposed.w)));
  const sinHalf = Math.sqrt(Math.max(0, 1 - qComposed.w * qComposed.w));
  if (sinHalf > 1e-9) {
    composedAxis.set(qComposed.x / sinHalf, qComposed.y / sinHalf, qComposed.z / sinHalf);
  } else {
    composedAxis.set(1, 0, 0);
    composedAngle = 0;
  }
  const rotatedRootRota = [
    composedAxis.x * composedAngle,
    composedAxis.y * composedAngle,
    composedAxis.z * composedAngle,
  ];

  layoutBg();
  renderAngles(rotJ);
  syncRootPanel(rotatedRootPos, rotatedRootRota);
}

// Old setFrame is now a thin wrapper used by UI handlers.
async function setFrame(i) {
  if (curN === 0) return;
  const target = Math.max(0, Math.min(curN - 1, i | 0));
  await applyFrame(target);
}

function layoutBg() {
  const p = cam.bgPlaneParams();
  // Plane geometry uses NATIVE image dims; rotation is applied to the plane
  // mesh's `rotation.z`. Texture sits in the rotated plane → pixels never get
  // resized to a non-image aspect. With native plane + same rotation as
  // mesh/joints, everything stays pixel-aligned through the camera matrix.
  // 每个 RAF 都会调用:尺寸没变就只同步位姿,不重建几何。
  setPlaneSize(bgNear, p.near.w, p.near.h);
  bgNear.position.set(0, 0, p.near.z);
  bgNear.rotation.set(0, 0, -dataRotCw * Math.PI / 2);
  setPlaneSize(bgFar, p.far.w, p.far.h);
  bgFar.position.set(0, 0, p.far.z);
  bgFar.rotation.set(0, 0, -dataRotCw * Math.PI / 2);
  applyVisibility();
}

function setPlaneSize(plane, w, h) {
  const prm = plane.geometry.parameters;
  if (prm && prm.width === w && prm.height === h) return;
  plane.geometry.dispose();
  plane.geometry = new THREE.PlaneGeometry(w, h);
}

function renderAngles(joints) {
  const html = ANGLES.map(([label, a, v, b]) => {
    const ax = joints[a*3]-joints[v*3], ay = joints[a*3+1]-joints[v*3+1], az = joints[a*3+2]-joints[v*3+2];
    const bx = joints[b*3]-joints[v*3], by = joints[b*3+1]-joints[v*3+1], bz = joints[b*3+2]-joints[v*3+2];
    const la = Math.hypot(ax,ay,az), lb = Math.hypot(bx,by,bz);
    let deg = 0;
    if (la > 1e-9 && lb > 1e-9) {
      const c = Math.min(1, Math.max(-1, (ax*bx + ay*by + az*bz) / (la*lb)));
      deg = Math.acos(c) * 180 / Math.PI;
    }
    return `<div class="ar"><span>${label}</span><span>${deg.toFixed(1)}°</span></div>`;
  }).join('');
  $('angle-list').innerHTML = html;
}

function applyMode(mode) {
  $('btn-mode-3d').classList.toggle('on', mode === '3d');
  $('btn-mode-2d').classList.toggle('on', mode === '2d');
  layoutBg();
}

// Single intrinsics panel: shows the *live* K (the one currently rendering).
// On data rotation, K rotates too (cx↔cy swap pattern + dims) and the panel
// reflects that automatically. User edits land directly on cam.K.
function syncIntrinsicsPanel() {
  if (!cam) return;
  $('k-fx').value = cam.K.fx;
  $('k-fy').value = cam.K.fy;
  $('k-cx').value = cam.K.cx;
  $('k-cy').value = cam.K.cy;
  $('k-wh').textContent = `${cam.imageW}×${cam.imageH}`;
}

// SMPL root state panel — shows the *world-coordinate* root pos / rotation
// for the currently-rendered frame (i.e. after dataRotN has been applied to
// SMPL pose). This is what the camera actually sees in 3D space.
function syncRootPanel(pos, rota) {
  const fmt = v => v.map(x => x.toFixed(3)).join(', ');
  const mag = Math.hypot(rota[0], rota[1], rota[2]);
  $('r-pos').textContent = fmt(pos);
  $('r-rot').textContent = fmt(rota);
  $('r-rotmag').textContent = `${mag.toFixed(3)} rad / ${(mag * 180 / Math.PI).toFixed(1)}°`;
}
function readIntrinsicsPanel() {
  return {
    fx: parseFloat($('k-fx').value),
    fy: parseFloat($('k-fy').value),
    cx: parseFloat($('k-cx').value),
    cy: parseFloat($('k-cy').value),
  };
}
['k-fx', 'k-fy', 'k-cx', 'k-cy'].forEach(id => {
  $(id).addEventListener('input', () => {
    if (!cam) return;
    cam.setIntrinsics(readIntrinsicsPanel());
    syncIntrinsicsPanel();    // mirror dims back if anything changed
    rebuildFrustum();
    layoutBg();
  });
});
$('btn-k-reset').addEventListener('click', () => {
  if (!cam) return;
  cam.resetIntrinsics();      // restores meta.K rotated by current dataRotN
  syncIntrinsicsPanel();
  rebuildFrustum();
  layoutBg();
});

// ── UI wiring ──────────────────────────────────────────────────────────────

// 加载好的序列直接渲染（viewer 单序列，无需序列下拉）。
async function mountSeq(seq) {
  await selectSeq(seq);
}

// 统一加载封装：跑 loader 拿 seq → mountSeq，捕获取消/错误。
async function runLoad(status, loader) {
  try {
    setStatus(status);
    await mountSeq(await loader());
  } catch (err) {
    if (err?.name === 'AbortError') return;   // 用户取消选择，静默
    setStatus(err instanceof Error ? err.message : String(err));
  }
}

// File System Access：选文件夹后自动检测 player_0.json + 图像（无需手选 json）。
// 用只读 showDirectoryPicker（viewer 不写盘），避免 label pickDirectory 的写权限弹窗。
function openLocalDirSource() {
  return runLoad('loading directory…', async () => {
    const handle = await window.showDirectoryPicker();
    const dirSource = new DirSource(handle);
    await dirSource.scan();
    return loadLocalA1SequenceFromDirSource(dirSource);
  });
}
function openLocalFileList(fileList) {
  return runLoad('loading directory…', () => loadLocalA1SequenceFromFileList(fileList));
}
function openFallbackFiles() {
  return runLoad('loading selected json and images…',
    () => loadLocalA1SequenceFromFiles(fallbackJsonFile, fallbackImageFiles));
}

// 选目录 → DirSource/webkitdirectory 分发；不支持目录选择时退回手选 json+图像。
function openLocalData() {
  if (fsAccessSupported()) { openLocalDirSource(); return; }
  const dirInput = $('local-dir-input');
  if ('webkitdirectory' in dirInput || 'directory' in dirInput) {
    dirInput.value = '';
    dirInput.click();
    return;
  }
  fallbackJsonFile = null;
  fallbackImageFiles = [];
  $('local-json-input').value = '';
  $('local-images-input').value = '';
  $('local-json-input').click();
}

// 视频加载(方案 A)：选视频 File + 一份 SMPL 标注 JSON → 视频逐帧作背景。
// 只读查看器，与 label openVideoData 语义一致(视频+标注)。需 showOpenFilePicker
// (Chrome/Edge)；不支持则提示。VideoSource.ready() 后才知 width/height/frameCount。
function openVideoData() {
  return runLoad('请选择视频文件…', async () => {
    const videoFile = await pickVideoFile();
    setStatus('请选择该视频对应的 SMPL 标注 JSON…');
    const jsonFile = await pickJsonFile();
    const jsonRaw = JSON.parse(await jsonFile.text());
    const videoSource = await new VideoSource(videoFile, { fps }).ready();
    return loadVideoSequence(videoSource, jsonRaw, { name: videoFile.name });
  });
}

// 「📂 选择数据 ▾」下拉菜单：不支持 FSA 时直接退回目录 input；否则切显隐。外点/Esc 关闭。
$('btn-open').addEventListener('click', (e) => {
  if (!fsAccessSupported()) { openLocalData(); return; }
  e.stopPropagation();
  const m = $('open-menu'); m.hidden = !m.hidden;
});
document.addEventListener('click', (e) => {
  const m = $('open-menu');
  if (m && !m.hidden && !e.target.closest('.menu-anchor')) m.hidden = true;
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $('open-menu').hidden = true;
});
$('open-dir').addEventListener('click', () => { $('open-menu').hidden = true; openLocalData(); });
$('open-video').addEventListener('click', () => {
  $('open-menu').hidden = true;
  if (!videoOpenSupported() || !jsonOpenSupported()) {
    setStatus('当前浏览器不支持打开视频文件,请用 Chrome/Edge');
    return;
  }
  openVideoData();
});
$('local-dir-input').addEventListener('change', e => {
  openLocalFileList(e.target.files);
});
$('local-json-input').addEventListener('change', e => {
  fallbackJsonFile = e.target.files?.[0] ?? null;
  if (fallbackJsonFile) {
    $('local-images-input').click();
  }
});
$('local-images-input').addEventListener('change', e => {
  fallbackImageFiles = Array.from(e.target.files ?? []);
  openFallbackFiles();
});
$('btn-mode-3d').addEventListener('click', () => { if (!cam) return; cam.switchTo('3d'); applyMode('3d'); resize(); });
$('btn-mode-2d').addEventListener('click', () => { if (!cam) return; cam.switchTo('2d'); applyMode('2d'); resize(); });
$('btn-play').addEventListener('click', () => {
  playing = !playing;
  $('btn-play').textContent = playing ? '⏸ 暂停' : '▶ 播放';
  $('btn-play').classList.toggle('on', playing);
});
$('btn-prev').addEventListener('click', () => setFrame(curFrame - 1));
$('btn-next').addEventListener('click', () => setFrame(curFrame + 1));
// 有/无标注条(点/拖跳帧)+ 上/下一有标注帧;人物切换(查看器只读:不增删改)。
timeline = new AnnoTimeline({
  host: $('anno-timeline'),
  onSeek: (i) => { if (!curN) return; stopPlaying(); setFrame(i); },
  onJump: jumpMarked,
});
personPanel = new PersonPanel({ host: $('person-panel'), onSelect: selectPerson, readOnly: true });
window.addEventListener('keydown', (e) => {
  if (!curN || e.target.matches('input,select,textarea')) return;
  if (e.key === '[' || e.key === ']') jumpMarked(e.key === ']' ? +1 : -1);
});

// Data rotation: rotate verts/joints/bg by N×90° about camera -Z (camera frame
// stays put, but its fov/aspect swap with N to follow rotated content).
// Apply to current frame; cache holds raw bin so rotation is re-applied on rebuild.
function rotateData(delta) {
  dataRotCw = ((dataRotCw + delta) % 4 + 4) % 4;
  if (cam) {
    cam.setDataRotation(dataRotCw);
    rebuildFrustum();
    syncIntrinsicsPanel();    // K + dims rotated together; panel reflects live values
    resize();
  }
  if (curN > 0) applyFrame(curFrame);
}
$('btn-rot-ccw').addEventListener('click', () => rotateData(-1));
$('btn-rot-cw').addEventListener('click', () => rotateData(+1));
$('btn-rot-reset').addEventListener('click', () => rotateData(-dataRotCw));

// ── 2D 缩放/平移 ────────────────────────────────────────────────────────────
// 照搬 label 的 2D viewOffset 假缩放：只改相机子窗口，不动内外参/数据/几何。
// viewer 无标注/手柄/root 深度 → 纯缩放纯平移，不带 label 的 Cmd 修饰键与手柄分支。
// 3D 模式不拦截滚轮(留给 OrbitControls dolly)；2D 时 OrbitControls 已 disabled。
$('c').addEventListener('wheel', (e) => {
  if (!cam || cam.intendedMode() !== '2d') return;
  const rect = $('c').getBoundingClientRect();
  const u = (e.clientX - rect.left) / rect.width;
  const v = (e.clientY - rect.top) / rect.height;
  if (u < 0 || u > 1 || v < 0 || v > 1) return;  // letterbox 黑边 → 放行页面滚动
  e.preventDefault();
  const unit = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? 400 : 1);
  const dy = e.deltaY * unit;
  cam.zoomAt(u, v, Math.exp(-dy * 0.0015));   // 上滚放大、下滚缩小
}, { passive: false });

// 2D 空白拖拽 = 平移视图。阈值 >4px 后才捕获并平移(纯点击不抖)。
let panStart = null, panning = false;
$('c').addEventListener('pointerdown', (e) => {
  if (!cam || cam.intendedMode() !== '2d') { panStart = null; return; }
  panStart = { x: e.clientX, y: e.clientY, id: e.pointerId }; panning = false;
});
$('c').addEventListener('pointermove', (e) => {
  if (!panStart) return;
  const rect = $('c').getBoundingClientRect();
  if (!panning && Math.hypot(e.clientX - panStart.x, e.clientY - panStart.y) > 4) {
    panning = true; $('c').setPointerCapture(panStart.id);
  }
  if (!panning) return;
  const du = (e.clientX - panStart.x) / rect.width;
  const dv = (e.clientY - panStart.y) / rect.height;
  panStart.x = e.clientX; panStart.y = e.clientY;
  cam.panByCanvas(du, dv);
});
const endPan = (e) => { if (panning) { try { $('c').releasePointerCapture(e.pointerId); } catch (_) {} } panStart = null; panning = false; };
$('c').addEventListener('pointerup', endPan);
$('c').addEventListener('pointercancel', endPan);

// Grid range/step inputs
function rebuildGrid() {
  const sz = parseFloat($('grid-size').value);
  const st = parseFloat($('grid-step').value);
  if (Number.isFinite(sz) && sz > 0) gridSize = sz;
  if (Number.isFinite(st) && st > 0) gridStep = st;
  buildGrid();
  applyVisibility();
}
$('grid-size').addEventListener('input', rebuildGrid);
$('grid-step').addEventListener('input', rebuildGrid);
$('frame-slider').addEventListener('input', e => {
  // Drag-to-scrub: stop playback so we don't fight the play loop on the same frame.
  if (playing) {
    playing = false;
    $('btn-play').textContent = '▶ 播放';
    $('btn-play').classList.remove('on');
  }
  setFrame(+e.target.value);
});
$('speed-slider').addEventListener('input', e => {
  fps = +e.target.value; $('speed-val').textContent = `${fps} fps`;
});
const flagBtns = [
  ['btn-mesh','mesh'], ['btn-points','points'], ['btn-bones','bones'],
  ['btn-grid','grid'], ['btn-axes','axes'], ['btn-bg','bg'],
];
flagBtns.forEach(([id, key]) => {
  $(id).addEventListener('click', e => {
    flags[key] = !flags[key];
    e.target.classList.toggle('on', flags[key]);
    applyVisibility();
  });
});

window.addEventListener('resize', resize);
function resize() {
  if (!cam) return;
  // 切到 smpl_render 的 applyContainerResize：拆分 backing buffer 与相机 aspect。
  // 2D 对齐 → letterbox(图像比例)，底图无变形；3D 自由 → fill(容器比例)，视野
  // 跟随窗口不被裁(这修了原 resize 里 3D 也按图像比例 letterbox 的视野 bug)。
  applyContainerResize({
    renderer,
    camera: cam.camera,
    canvas: renderer.domElement,
    container: renderer.domElement.parentElement,
    imageAspect: cam.effectiveAspect(),
    effectiveMode: cam.intendedMode(),
  });
}

function renderFrame() {
  if (!cam) return;
  // No setViewport / setScissor — canvas is sized by CSS aspect-ratio so
  // its pixel buffer already matches the (rotated) image aspect. Renderer
  // fills the entire backing buffer.
  renderer.render(scene, cam.camera);
}

// ── Render loop ────────────────────────────────────────────────────────────
async function tick(ts) {
  requestAnimationFrame(tick);

  // Frame advance: serial — never schedule a second setFrame while one is
  // still loading. Prevents the "stale-frame splash" on slow image fetches.
  if (playing && curN > 0 && !frameBusy) {
    accT += ts - lastTickTs;
    const iv = 1000 / fps;
    if (accT >= iv) {
      accT = accT % iv;
      const next = (curFrame + 1) % curN;
      frameBusy = true;
      try { await applyFrame(next); }
      catch (_) { /* stale-epoch or fetch err — drop */ }
      finally { frameBusy = false; }
    }
  }
  lastTickTs = ts;
  if (cam) {
    cam.update(ts);
    if (bgNear) layoutBg();
    renderFrame();
  }
}

// ── Boot ───────────────────────────────────────────────────────────────────
(async function () {
  resize();
  if (validate) {
    setStatus('validate mode requires selecting a local directory in the browser');
    return;
  }
  setStatus('请点击「选择数据」开始');
  requestAnimationFrame(ts => { lastTickTs = ts; tick(ts); });
})();
