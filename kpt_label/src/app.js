// kpt_label/src/app.js
// 2D 关键点标注器装配层（DOM/canvas 耦合，浏览器内验证）。
import { orderedImageNames } from '../../smpl_io/image_order.js';
import { DirSource, fsAccessSupported, pickDirectory, videoOpenSupported, pickVideoFile, jsonOpenSupported, pickJsonFile } from '../../smpl_io/dir_source.js';
import { isKptProject } from '../../smpl_io/anno_validate.js';
import { getSkeleton } from './skeleton.js';
import { KptStore } from './kpt_store.js';
import { resizeBboxByCorner, normRect } from './bbox_geom.js';
import { hitKeypoint, hitBboxCorner, hitPerson } from './hit_test.js';
import { drawImage, drawPersons } from './render.js';
import { BodyDiagram } from './body_diagram.js';
import { VideoSource, fpsNote } from '../../smpl_io/video_source.js';
import { buildExport } from './yolo_export.js';
import { transform, clampCenter, screenToImg, zoomAt, ZOOM_MIN } from './viewport.js';
import { installRecorder } from '../../smpl_render/recorder.js';

const $ = (id) => document.getElementById(id);
const skel = getSkeleton('coco17');
const PROJECT_FILE = 'kpt_label_project.json';   // 工程文件（可载入续标）；区别于 export 的单向产物
// YOLO-pose 导出目录(自带 dataset.yaml)。与源图分开:导出的图像副本绝不能再被当成数据帧读回。
const EXPORT_DIR = 'yolo_pose/';
// 扫描时跳过:本工具的导出目录;旧版导出直接写在根下的 images/{train,val}、labels/(根下有 dataset.yaml 为标志)。
const LEGACY_EXPORT_DIRS = ['images/train/', 'images/val/', 'labels/'];
async function scanSource(src, opts = {}) {
  await src.scan({ ...opts, skipDirs: [EXPORT_DIR] });
  const legacy = src.paths.includes('dataset.yaml');
  return legacy ? src.scan({ ...opts, skipDirs: [EXPORT_DIR, ...LEGACY_EXPORT_DIRS] }) : src.classification;
}

const state = {
  store: null, dirSource: null, video: null, images: null /* Map<idx,File> */,
  imgW: 1920, imgH: 1080, bitmap: null,
  zoom: 1, cx: 960, cy: 540,        // zoom≥1（1=fit）；(cx,cy)=显示在视口中心的图像点
  mode: 'pose', armed: -1,
  diagram: null,
  playing: false, fps: 10,          // 播放状态与帧率
};

const canvas = $('canvas');
const ctx = canvas.getContext('2d');

// 视口几何参数（视口尺寸即 canvas 像素尺寸，铺满 stage）。
function vp() {
  return { vw: canvas.width, vh: canvas.height, imgW: state.imgW, imgH: state.imgH, zoom: state.zoom, cx: state.cx, cy: state.cy };
}
function xform() { return transform(vp()); }
// 把中心点钳制回有效区间（图像不完全移出、无黑边）并写回 state。
function clampView() {
  const { cx, cy } = clampCenter(vp());
  state.cx = cx; state.cy = cy;
}
// 鼠标事件 → 图像像素坐标。
function eventToImage(ev) {
  const r = canvas.getBoundingClientRect();
  // canvas CSS 尺寸=绘制像素尺寸（无 DPR 缩放），rect 与像素一一对应。
  return screenToImg(ev.clientX - r.left, ev.clientY - r.top, xform());
}
// 编辑写入的坐标钳到图像内:letterbox 黑边上的点击/拖拽不能产出越界关键点或框
// (YOLO 归一化坐标须在 [0,1],越界的标签文件会被 Ultralytics 丢弃)。命中测试仍用原坐标。
function clampToImage([x, y]) {
  return [Math.min(state.imgW, Math.max(0, x)), Math.min(state.imgH, Math.max(0, y))];
}
// 屏幕命中半径(px) → 图像像素半径（除以当前 scale）。
function hitRadius(px = 8) { return px / xform().scale; }

// canvas 铺满整个 stage（不再按图像宽高比 letterbox）。fit 由 viewport 内部处理：
// zoom=1 时图像长边顶住 canvas、短边在 canvas 内留黑边；放大后图像覆盖超出区域可见。
function fitCanvas() {
  const stage = $('stage');
  canvas.width = Math.round(stage.clientWidth);
  canvas.height = Math.round(stage.clientHeight);
  clampView();
}

function render() {
  if (!state.bitmap) return;
  const t = xform();
  drawImage(ctx, state.bitmap, t, state.imgW, state.imgH, canvas.width, canvas.height);
  if (state.store) drawPersons(ctx, state.store.persons(), state.store.selectedId(), skel, t, state.armed);
}

function syncUI() {
  if (state.store) {
    $('frame-label').textContent = `${state.store.currentFrame() + 1} / ${state.store.frameCount()}`;
    $('frame-slider').value = String(state.store.currentFrame());
  }
  for (const t of document.querySelectorAll('#tabs .tab')) t.classList.toggle('on', t.dataset.mode === state.mode);
  const list = $('person-list'); list.innerHTML = '';
  if (state.store) for (const p of state.store.persons()) {
    const el = document.createElement('div');
    el.className = 'item' + (p.id === state.store.selectedId() ? ' on' : '');
    const nk = p.keypoints.filter((k) => k[2] > 0).length;
    el.innerHTML = `<span>Person ${p.id}</span><span>${p.bbox ? '▢' : '·'} ${nk}/${skel.names.length}</span>`;
    el.addEventListener('click', () => { state.store.select(p.id); state.armed = -1; refresh(); });
    list.appendChild(el);
  }
  const sel = state.store?.selected();
  state.diagram?.update(sel ? sel.keypoints : null, state.armed);
}

function refresh() { render(); syncUI(); }

// 播放：自调度定时器，await 每帧加载完再排下一帧，避免解码重叠。到尾循环回 0。
let playTimer = null;
function setPlaying(on) {
  state.playing = on && !!state.store && state.store.frameCount() > 1;
  $('play').textContent = state.playing ? '⏸ 暂停' : '▶ 播放';
  $('play').classList.toggle('on', state.playing);
  clearTimeout(playTimer); playTimer = null;
  if (state.playing) tickPlay();
}
async function tickPlay() {
  if (!state.playing || !state.store) return;
  const next = (state.store.currentFrame() + 1) % state.store.frameCount();
  await loadFrame(next);
  if (state.playing) playTimer = setTimeout(tickPlay, 1000 / state.fps);
}

// 重置视口到 fit：zoom=1，中心=图像中心。
function resetView() {
  state.zoom = ZOOM_MIN; state.cx = state.imgW / 2; state.cy = state.imgH / 2;
}

// 请求令牌:拖滑条/播放时 loadFrame 会重叠,解码可能乱序返回 → 只认最后一次请求。
let frameReq = 0;
async function loadFrame(idx) {
  const req = ++frameReq;
  state.store.setFrame(idx);
  let bmp = null;
  if (state.video) { await state.video.seek(idx); bmp = state.video.videoEl; }
  else if (state.images) {
    const f = state.images.get(idx);
    if (f) bmp = await createImageBitmap(f);
  }
  if (req !== frameReq) { closeBitmap(bmp); return; }
  if (state.bitmap !== bmp) closeBitmap(state.bitmap);   // 换下的 ImageBitmap 立即释放原生内存
  state.bitmap = bmp;
  state.armed = -1;
  fitCanvas();
  refresh();
}

function closeBitmap(bmp) {
  if (typeof ImageBitmap !== 'undefined' && bmp instanceof ImageBitmap) bmp.close();
}

// 只读不改 state:目录无可用图像时抛错,调用方保持原数据不变。
// projImages(续标工程的 images[]):按 file_name 逐帧找图,帧序以工程为准;缺图的帧报出来而不是错位。
async function readImageSet(dirSource, cls, projImages = null) {
  const names = projImages
    ? projImages.map((im) => im.file_name)
    : orderedImageNames({ cocoImages: null, availableNames: cls.imagePaths });
  const images = new Map();
  const metas = [];
  const missing = [];
  for (let i = 0; i < names.length; i++) {
    const f = await dirSource.imageFileByName(names[i]);
    if (!f) { if (projImages) missing.push(names[i]); else continue; }
    else images.set(metas.length, f);
    metas.push({ file_name: names[i], width: 0, height: 0 });
  }
  if (missing.length) throw new Error(`工程里 ${missing.length} 帧的图像不在目录中(如 ${missing[0]}),未打开`);
  if (!metas.length) throw new Error('目录无可用图像');
  const first = await createImageBitmap(images.get(0));
  const width = first.width, height = first.height;
  first.close();
  for (const m of metas) { m.width = width; m.height = height; }
  return { images, metas, width, height };
}

async function openDirectory() {
  if (!fsAccessSupported()) { $('status').textContent = '浏览器不支持目录访问，请用 Chrome/Edge'; return; }
  const handle = await pickDirectory();
  const src = new DirSource(handle);
  const cls = await scanSource(src);
  if (cls.hasManifest) { $('status').textContent = '该目录是点云序列，请用 pcd 标注器'; return; }
  // 先读完新目录(工程文件 + 图像),成功后才替换 state:否则失败时保存会把原工程写进新目录。
  // 目录内若有本工具的工程文件，载入续标（fromJSON 往返保真），图像按工程 images[] 的 file_name 对齐。
  const proj = await readProjectFile(src);
  const set = await readImageSet(src, cls, proj?.schema === 'kpt-label/v1' ? proj.images : null);
  setPlaying(false);
  state.video?.dispose();
  state.dirSource = src; state.video = null; state.images = set.images;
  state.imgW = set.width; state.imgH = set.height;
  const resumed = proj?.schema === 'kpt-label/v1';
  state.store = resumed
    ? KptStore.fromJSON(proj, skel.names.length)
    : new KptStore({ images: set.metas, skeleton: 'coco17', nkpt: skel.names.length });
  resetView();
  $('frame-slider').max = String(state.store.frameCount() - 1);
  await loadFrame(0);
  $('status').textContent = resumed ? `已加载图像目录 + 续接工程（${PROJECT_FILE}）` : '已加载图像目录';
}

// 直接按固定文件名读工程，不走 DirSource 的 SMPL 命名约定。
async function readProjectFile(src) {
  const file = await src.readFile(PROJECT_FILE);
  if (!file) return null;
  try { return JSON.parse(await file.text()); }
  catch { return null; }
}

async function openVideo() {
  if (!videoOpenSupported()) { $('status').textContent = '浏览器不支持视频选择'; return; }
  const file = await pickVideoFile();
  setPlaying(false);
  // 仿 label：再选一个可写目录，标注/导出原地写回该目录（Chrome/Edge）。
  let dir = null;
  if (fsAccessSupported()) {
    $('status').textContent = '请选择用于读写标注的文件夹（可选视频所在目录）';
    try { dir = new DirSource(await pickDirectory()); await scanSource(dir); } catch { dir = null; }
  }
  const vf = await new VideoSource(file).ready();   // 原生帧率实测,帧名 frame_%06d 才对得上真实帧号
  state.video?.dispose();
  state.video = vf; state.images = null; state.dirSource = dir;
  state.imgW = vf.width; state.imgH = vf.height;
  const n = vf.frameCount();
  const metas = Array.from({ length: n }, (_, i) => ({ file_name: `frame_${String(i).padStart(6, '0')}.jpg`, width: vf.width, height: vf.height }));
  // 目录内若有本工具工程文件，续标。
  const proj = dir ? await readProjectFile(dir) : null;
  state.store = proj?.schema === 'kpt-label/v1'
    ? KptStore.fromJSON(proj, skel.names.length)
    : new KptStore({ images: metas, skeleton: 'coco17', nkpt: skel.names.length });
  resetView();
  $('frame-slider').max = String(state.store.frameCount() - 1);
  await loadFrame(0);
  $('status').textContent = (dir ? `已加载视频（${n} 帧）+ 可原地保存` : `已加载视频（${n} 帧，无目录权限，保存将下载）`) + fpsNote(vf);
}

$('stage').addEventListener('wheel', (ev) => {
  if (!state.bitmap) return;
  ev.preventDefault();
  const r = canvas.getBoundingClientRect();
  const sx = ev.clientX - r.left, sy = ev.clientY - r.top;
  if (sx < 0 || sx > canvas.width || sy < 0 || sy > canvas.height) return;
  const factor = Math.exp(-ev.deltaY * 0.0015);
  const next = zoomAt(vp(), sx, sy, factor);   // 以光标为锚缩放
  state.zoom = next.zoom; state.cx = next.cx; state.cy = next.cy;
  clampView();
  render();
}, { passive: false });

let drag = null;
canvas.addEventListener('pointerdown', (ev) => {
  if (!state.store) return;
  const [ix, iy] = eventToImage(ev);
  const [cx, cy] = clampToImage([ix, iy]);
  const r = hitRadius();
  if (ev.shiftKey) { drag = { kind: 'pan', x: ev.clientX, y: ev.clientY, cx: state.cx, cy: state.cy }; canvas.setPointerCapture(ev.pointerId); return; }
  const sel = state.store.selected();
  if (sel && state.mode === 'pose') {
    // 命中已标关节：选中它（=SVG 点它，进入 armed），并预备拖动微调。move 超阈值才算拖。
    const ki = hitKeypoint(sel, [ix, iy], r);
    if (ki >= 0) { armKeypoint(ki); state.store.beginEdit(); drag = { kind: 'kpt', idx: ki, moved: false, x: ev.clientX, y: ev.clientY }; canvas.setPointerCapture(ev.pointerId); return; }
  }
  if (sel && state.mode === 'bbox') {
    const corner = hitBboxCorner(sel, [ix, iy], r);
    if (corner) { state.store.beginEdit(); drag = { kind: 'corner', corner }; canvas.setPointerCapture(ev.pointerId); return; }
  }
  if (state.mode === 'pose' && state.armed >= 0 && sel) {
    if (sel.keypoints[state.armed][2] === 0) {
      // 待标关节：点图放置，自动跳下一未标关节。
      state.store.setKeypoint(state.armed, cx, cy, 2);
      state.armed = nextUnset(sel, state.armed);
    } else {
      // 已标关节被选中、却点到其命中范围外的空白 → 取消选中（不把点挪过去；挪点请直接拖该点）。
      state.armed = -1;
    }
    refresh(); return;
  }
  if (state.mode === 'bbox' && sel) { state.store.beginEdit(); drag = { kind: 'bbox', x0: cx, y0: cy }; canvas.setPointerCapture(ev.pointerId); return; }
  const hid = hitPerson(state.store.persons(), [ix, iy], r);
  if (hid != null) { state.store.select(hid); state.armed = -1; refresh(); }
});

canvas.addEventListener('pointermove', (ev) => {
  if (!drag) return;
  if (drag.kind === 'pan') {
    // 屏幕位移 → 图像位移（除以 scale）；中心点反向移动。
    const s = xform().scale;
    state.cx = drag.cx - (ev.clientX - drag.x) / s;
    state.cy = drag.cy - (ev.clientY - drag.y) / s;
    clampView(); render(); return;
  }
  const [ix, iy] = clampToImage(eventToImage(ev));
  if (drag.kind === 'kpt') {
    if (!drag.moved && Math.hypot(ev.clientX - drag.x, ev.clientY - drag.y) < 3) return;  // 阈值内只算点选不微调
    drag.moved = true;
    state.store.applyKeypoint(drag.idx, ix, iy, state.store.selected().keypoints[drag.idx][2] || 2); render();
  }
  else if (drag.kind === 'corner') { state.store.applyBbox(resizeBboxByCorner(state.store.selected().bbox, drag.corner, [ix, iy])); render(); }
  else if (drag.kind === 'bbox') { state.store.applyBbox(normRect(drag.x0, drag.y0, ix, iy)); render(); }
});

canvas.addEventListener('pointerup', (ev) => {
  // kpt 若没真正拖动（moved=false），提交的是空事务——commit 仍安全（无变化的快照）。
  if (drag && drag.kind !== 'pan') state.store.commitEdit();
  if (drag) { try { canvas.releasePointerCapture(ev.pointerId); } catch {} }
  drag = null; refresh();
});

// 图像画布右键：仅阻止系统菜单，不做任何标注操作（切可见性收敛到 SVG 人体图）。
$('stage').addEventListener('contextmenu', (ev) => ev.preventDefault());

// 按 skeleton.order（深度优先）找 from 之后的下一个未标关节；都标完返回 -1。
function nextUnset(person, from) {
  const ord = skel.order;
  const start = ord.indexOf(from);
  for (let i = 1; i <= ord.length; i++) {
    const j = ord[(start + i) % ord.length];
    if (person.keypoints[j][2] === 0) return j;
  }
  return -1;
}

// —— 关节统一操作入口：SVG 点击 / 图上点中 都走 armKeypoint；右键/按钮走下面两个 ——
// 选中（armed）某关节：切到 pose 模式并高亮；需已有选中人。用于打点流程。
function armKeypoint(idx) {
  if (!state.store?.selected()) { $('status').textContent = '请先新建/选中一个人'; return; }
  state.mode = 'pose'; state.armed = idx; refresh();
}
// 右键切可见性：仅在已标点(v>0)上 2(可见)↔1(遮挡) 切换；不触碰未标点、不清除、不影响 armed/打点流程。
function toggleVisibility(idx) {
  const sel = state.store?.selected();
  if (!sel) { $('status').textContent = '请先选中一个人'; return; }
  const [x, y, v] = sel.keypoints[idx];
  if (v === 0) { $('status').textContent = `${skel.names[idx]} 尚未标注，右键仅切换已标点的可见/遮挡`; return; }
  const nv = v === 2 ? 1 : 2;
  state.store.setKeypoint(idx, x, y, nv);
  $('status').textContent = `${skel.names[idx]} → ${nv === 2 ? '可见' : '遮挡'}`;
  refresh();
}
// 删除当前 armed 选中的关键点（置回未标 [0,0,0]）。
function deleteKeypoint() {
  const sel = state.store?.selected();
  if (!sel) { $('status').textContent = '请先选中一个人'; return; }
  if (state.armed < 0) { $('status').textContent = '请先选中一个关键点（点人体图或图上已标点）'; return; }
  state.store.setKeypoint(state.armed, 0, 0, 0);
  $('status').textContent = `已删除 ${skel.names[state.armed]}`;
  refresh();
}

// 「选择数据」下拉菜单（对齐 label）。
$('btn-open').addEventListener('click', () => { $('open-menu').hidden = !$('open-menu').hidden; });
document.addEventListener('click', (e) => { if (!e.target.closest('.menu-anchor')) $('open-menu').hidden = true; });
$('open-dir').addEventListener('click', () => { $('open-menu').hidden = true; openDirectory().catch(reportErr); });
$('open-video').addEventListener('click', () => { $('open-menu').hidden = true; openVideo().catch(reportErr); });
$('open-json').addEventListener('click', () => {
  $('open-menu').hidden = true;
  if (!state.store) { $('status').textContent = '请先打开数据（图像目录/视频）'; return; }
  if (jsonOpenSupported()) { pickJsonFile().then((f) => loadProjectJson(f)).catch(reportErr); }
  else { $('json-input').click(); }
});
$('json-input').addEventListener('change', (e) => {
  const f = e.target.files?.[0]; if (f) loadProjectJson(f).catch(reportErr);
  e.target.value = '';
});
$('prev').addEventListener('click', () => { if (!state.store) return; setPlaying(false); loadFrame(Math.max(0, state.store.currentFrame() - 1)); });
$('next').addEventListener('click', () => { if (!state.store) return; setPlaying(false); loadFrame(Math.min(state.store.frameCount() - 1, state.store.currentFrame() + 1)); });
$('play').addEventListener('click', () => { if (state.store) setPlaying(!state.playing); });
$('speed').addEventListener('input', (e) => { state.fps = +e.target.value; $('speed-val').textContent = `${state.fps} fps`; });
$('frame-slider').addEventListener('input', (e) => { if (!state.store) return; setPlaying(false); loadFrame(Number(e.target.value)); });
$('add-person').addEventListener('click', () => { if (!state.store) return; state.store.addPerson(); state.armed = state.mode === 'pose' ? 0 : -1; refresh(); });
$('del-person').addEventListener('click', () => { if (!state.store) return; state.store.deletePerson(); state.armed = -1; refresh(); });
$('del-kpt').addEventListener('click', () => deleteKeypoint());
$('copy-prev').addEventListener('click', () => copyPrev());
for (const t of document.querySelectorAll('#tabs .tab')) t.addEventListener('click', () => { state.mode = t.dataset.mode; state.armed = -1; refresh(); });
$('save-json').addEventListener('click', () => saveProject().catch(reportErr));
$('export').addEventListener('click', () => exportYolo().catch(reportErr));

// 用户取消文件/目录选择器（AbortError）是正常操作，不报错。
function reportErr(e) {
  if (e?.name === 'AbortError') return;
  $('status').textContent = String(e?.message || e);
}

function copyPrev() {
  if (!state.store) return;
  if (state.store.copyFromPrevForEmpty()) { state.armed = -1; refresh(); }
  else $('status').textContent = '仅空帧可复制，且前方需有已标注帧';
}

// 只有文本/数字输入框吞快捷键;进度条、复选框获得焦点时快捷键照常可用。
function typingTarget(el) {
  if (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  return el.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'button'].includes(el.type);
}

window.addEventListener('keydown', (ev) => {
  if (!state.store || typingTarget(ev.target)) return;
  // 带修饰键的组合键留给浏览器(⌘/Ctrl+C 复制、⌘/Ctrl+S 另存…),唯一例外是 Ctrl/⌘+Z 撤销。
  if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && (ev.key === 'z' || ev.key === 'Z')) {
    ev.preventDefault(); state.store.undo(); refresh(); return;
  }
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (ev.key === ' ' || ev.code === 'Space') { ev.preventDefault(); setPlaying(!state.playing); return; }  // 空格随时暂停/播放
  if (ev.key === 'n' || ev.key === 'N') { state.store.addPerson(); state.armed = state.mode === 'pose' ? 0 : -1; refresh(); }
  else if (ev.key === 'Delete' || ev.key === 'Backspace') {
    if (ev.shiftKey) { state.store.deletePerson(); state.armed = -1; refresh(); }  // Shift+Del 删整个人
    else deleteKeypoint();                                                          // Del 删选中关键点
  }
  else if (ev.key === 'c' || ev.key === 'C') { copyPrev(); }
  else if (ev.key === 's' || ev.key === 'S') { saveProject().catch(reportErr); }
  else if (ev.key === 'Tab') { ev.preventDefault(); cycleSelect(); }
  else if (ev.key === 'b' || ev.key === 'B') { state.mode = 'bbox'; state.armed = -1; refresh(); }
  else if (ev.key === 'k' || ev.key === 'K') { state.mode = 'pose'; refresh(); }
  else if (ev.key === 'f' || ev.key === 'F') focusSelected();
  else if (ev.key === 'r' || ev.key === 'R') { resetView(); render(); }
  else if (ev.key === 'z' || ev.key === 'Z') { state.store.undo(); refresh(); }
});

function cycleSelect() {
  const ps = state.store.persons(); if (!ps.length) return;
  const i = ps.findIndex((p) => p.id === state.store.selectedId());
  state.store.select(ps[(i + 1) % ps.length].id); refresh();
}

// F 聚焦：把选中人的框（或关键点包围盒）放大居中。
function focusSelected() {
  const sel = state.store?.selected(); if (!sel) return;
  let box = sel.bbox;
  if (!box) {
    const pts = sel.keypoints.filter((k) => k[2] > 0);
    if (!pts.length) return;
    const xs = pts.map((k) => k[0]), ys = pts.map((k) => k[1]);
    box = [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
  }
  const [bx, by, bw, bh] = box;
  state.zoom = Math.min(8, Math.max(2, 0.6 * Math.min(state.imgW / Math.max(1, bw), state.imgH / Math.max(1, bh))));
  state.cx = bx + bw / 2; state.cy = by + bh / 2;
  clampView(); render();
}

// 保存工程（可再次载入续标）：优先原地写回目录的 PROJECT_FILE，否则下载；
// 原地写入仍抛异常时退回下载，避免标注丢失。
async function saveProject() {
  if (!state.store) return;
  const text = JSON.stringify(state.store.serialize(), null, 2);
  if (state.dirSource) {
    try {
      await state.dirSource.writeFile(PROJECT_FILE, new Blob([text], { type: 'application/json' }));
      $('status').textContent = '工程已原地保存';
      return;
    } catch (e) {
      console.warn('原地保存失败，退回下载：', e);
      $('status').textContent = `⚠ 原地保存失败（${e?.name || e}），改为下载 ${PROJECT_FILE}`;
      triggerDownload(new Blob([text], { type: 'application/json' }), PROJECT_FILE);
      return;
    }
  }
  triggerDownload(new Blob([text], { type: 'application/json' }), PROJECT_FILE);
  $('status').textContent = '工程已下载（载入续标需用图像目录）';
}

// 手动加载 kpt 工程 JSON：覆盖内存，保存仍写回已打开目录的 PROJECT_FILE。
// 需先打开数据；用工程的 images[] 重建（fromJSON 往返保真），保留当前帧。
async function loadProjectJson(file) {
  if (!state.store) { $('status').textContent = '请先打开数据（图像目录/视频）'; return; }
  const obj = JSON.parse(await file.text());
  if (!isKptProject(obj)) { $('status').textContent = '该文件不是 kpt 工程（schema 不符），未加载'; return; }
  const at = state.store.currentFrame();
  state.store = KptStore.fromJSON(obj, skel.names.length);
  $('frame-slider').max = String(state.store.frameCount() - 1);
  await loadFrame(Math.min(at, state.store.frameCount() - 1));
  $('status').textContent = `已加载工程（${file.name}）`;
}

async function exportYolo() {
  if (!state.store) return;
  const valRatio = Number($('val-ratio').value) || 0;
  const doc = state.store.serialize();
  const out = buildExport(doc, skel, { valRatio });
  if (state.dirSource) {
    for (const lf of out.labelFiles) await state.dirSource.writeFile(EXPORT_DIR + lf.path, new Blob([lf.text]));
    await state.dirSource.writeFile(EXPORT_DIR + 'dataset.yaml', new Blob([out.yaml]));
    for (let idx = 0; idx < out.images.length; idx++) {
      const im = out.images[idx];
      const f = state.images?.get(idx);
      if (f) await state.dirSource.writeFile(`${EXPORT_DIR}images/${im.split}/${im.file_name}`, f);
    }
    // 视频源没有逐帧图像文件可写,只导出了 labels 与 yaml。
    $('status').textContent = state.images
      ? `已导出 YOLO-pose 到 ${EXPORT_DIR}（labels/ images/ dataset.yaml）`
      : `已导出 labels/ 与 dataset.yaml 到 ${EXPORT_DIR}（视频源未导出图像，请自行抽帧放入 ${EXPORT_DIR}images/）`;
  } else {
    const parts = [out.yaml, ...out.labelFiles.map((f) => `# ${f.path}\n${f.text}`)].join('\n\n');
    triggerDownload(new Blob([parts]), 'yolo_pose_labels.txt');
    $('status').textContent = '已下载 labels + yaml（图像请自行放入 images/）';
  }
}

function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

state.diagram = new BodyDiagram($('diagram-host'), skel, {
  onPick: (idx) => armKeypoint(idx),         // SVG 左键选关节 = 图上点中关节，进入打点流程
  onToggle: (idx) => toggleVisibility(idx),  // SVG 右键仅切已标点可见/遮挡，不 armed、不延续打点
});
$('show-kpt-label').addEventListener('change', (e) => state.diagram.setLabelVisible(e.target.checked));
window.addEventListener('resize', () => { if (state.bitmap) { fitCanvas(); render(); } });
syncUI();
// 录制视图区(右下角「● 录制」):画布按需重绘,录制器自己每帧取样。
installRecorder({ canvas, frame: $('stage'), name: 'kpt_label', corner: 'bottom-right', poll: true });
