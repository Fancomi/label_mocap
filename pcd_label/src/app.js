// pcd_label/src/app.js — 点云 SMPL 标注器装配。复用 smpl_edit 的世界系编辑内核。
import { bindShortcuts, shortcutHintHtml } from '../../smpl_edit/shortcuts.js';
import { loadModel } from '../../smpl_core/smpl_model.js';
import { forwardSmpl } from '../../smpl_core/lbs.js';
import { JOINT_NAMES } from '../../smpl_core/joint_names.js';
import { bodyModelNameOf } from '../../smpl_core/body_model.js';
import { CocoDocument } from '../../smpl_edit/coco_document.js';
import { AnnotationStore } from '../../smpl_edit/annotation_store.js';
import { RotationState } from '../../smpl_edit/rotation_state.js';
import { UIController } from '../../smpl_edit/ui_controller.js';
import { JointPicker } from '../../smpl_edit/joint_picker.js';
import { RootHandle } from '../../smpl_edit/root_handle.js';
import { GizmoSpace } from '../../smpl_edit/gizmo_space.js';
import { mountSpaceToggles } from '../../smpl_edit/space_toggle.js';
import { jointWorldQuat } from '../../smpl_edit/gizmo_frame.js';
import { PoseGizmo } from '../../smpl_edit/pose_gizmo.js';
import { installIK } from '../../smpl_edit/ik_plugin.js';
import { PcdScene } from './scene/pcd_scene.js';
import { OrbitCam } from '../../smpl_render/orbit_cam.js';
import { installRecorder } from '../../smpl_render/recorder.js';
import { PcdPanels } from './ui/pcd_panels.js';
import { decodeXYZ } from './scene/point_cloud_decode.js';
import { decodePngFile } from './io/png_pixels.js';
import { PcdDirSource, FileListSource, PRIMARY_ANNO, downloadJson } from './io/pcd_dir_source.js';
import { BackgroundLoop } from './io/background_loop.js';
import { FRONT_OPTIONS, viewFrame, axisName } from '../../smpl_core/view_frame.js';
import { Viewport } from '../../smpl_edit/viewport.js';
import { ViewportManager } from '../../smpl_edit/viewport_manager.js';
import { focusTarget, bodyBounds, centerDelta } from '../../smpl_core/framing.js';
import { fsAccessSupported, pickDirectory, jsonOpenSupported, pickJsonFile } from '../../smpl_io/dir_source.js';
import { isCocoDoc } from '../../smpl_io/anno_validate.js';
import { AnnoTimeline } from '../../smpl_edit/anno_timeline.js';
import { PersonPanel } from '../../smpl_edit/person_panel.js';
import { findMarked, countMarked, markedSummary } from '../../smpl_edit/frame_marks.js';
import { personLabel, discoverPersons } from '../../smpl_edit/person_files.js';
import { loadPersonSet, addEmptyPerson, renumberPerson, savePersonSet, parsePersonId, probeAnnotation, padImages } from '../../smpl_edit/person_io.js';

const $ = (id) => document.getElementById(id);
const setStatus = (t) => { $('status').textContent = t; };
const MODEL_URL = new URL('../../assets/models/smpl_neutral.meta.json', import.meta.url);

let model = null, scene = null, cam = null, store = null;
// 多人物:persons 持有全部人物(各自 store/undo);store 恒指向当前人物的 store。
let persons = null, timeline = null, personPanel = null, personPanelKey = '';
let source = null, manifest = null;
let background = null;   // 背景 loop（可选，独立目录；见 io/background_loop.js）
let rotation = null, ui = null, panels = null;
const gizmoSpace = new GizmoSpace();
mountSpaceToggles(gizmoSpace); // 所有 SMPL 编辑手柄共用的参考系:世界轴 / 自身轴
let rootHandle = null, poseGizmo = null, jointPicker = null;
let jointGridButtons = [];
let lastVertices = null, lastJoints = null, lastWorldRot = null;
let syncUI = null, syncHooks = [], dragGuards = [], engageGuards = [];
let mgr = null;
let placeBordersAndCaps = () => {}; // boot2 赋值;onActiveChange 可在赋值前安全调(占位)
const camConsumers = []; // active 视口切换时,把新相机推给各交互组件(运行时填充)
let playing = false, fps = 10, lastTick = 0, acc = 0, framePending = false;
// 坐标轴(上轴/前轴)只影响观察者相机,不旋转点云/SMPL。AXIS_TO_IDX 给「高度配色」用。
let axisUp = 'Z', axisFront = 'X';
const AXIS_TO_IDX = { X: 0, Y: 1, Z: 2 };
let lastDecoded = null;
let frameToken = 0;       // showFrame 的帧序号令牌:丢弃被更新请求取代的旧帧结果(见 showFrame)
let lockPerson = false;   // 「📌 跟随人物」开关：开启后切帧刚性跟随【当前人物】位移（见 followLockedPerson）
let lockCenter = null;    // 跟随基准：上次人体中心（图像系）；null=尚无基准

async function loadModelWithProgress() {
  const box = $('loading'), bar = $('loading-bar'), txt = $('loading-text');
  if (box) box.hidden = false;
  try {
    return await loadModel(MODEL_URL, { onProgress: ({ loaded, total }) => {
      if (!bar) return;
      if (total > 0) { const pct = Math.min(100, Math.round(loaded / total * 100)); bar.style.width = `${pct}%`; if (txt) txt.textContent = `加载模型… ${pct}%`; }
      else if (txt) txt.textContent = `加载模型… ${(loaded / 1048576).toFixed(1)} MB`;
    } });
  } finally { if (box) box.hidden = true; }
}

function buildFrame() {
  const a = store.current();
  const { root_rota, body_pose } = rotation.toAxisAngle();
  return { root_pos: a.root_pos, root_rota, body_pose, betas: a.betas };
}

function applyAnnotation() {
  if (!rotation || !store.hasSmpl()) return;
  const out = forwardSmpl(model, buildFrame(), { worldRot: true });
  lastVertices = out.vertices; lastJoints = out.joints; lastWorldRot = out.worldRot;
  rootHandle?.syncFromState(); poseGizmo?.syncFromState();
  scene.updateMesh(out.vertices, out.joints);
  scene.setFollowCenter(lastJoints ? (bodyBounds(lastJoints)?.center ?? null) : null);
  if (panels) panels.syncFromState();
  refreshMarks();   // 拖拽中改动 → 人物列表的未保存标记(*)即时更新(掩码按 revision 缓存,开销很小)
}

// 解码本帧的前景 + 背景（都是 async）。背景按帧号取模跟随，且解一次即缓存。
async function renderPointCloud(i) {
  const file = await source.frameFile(i);
  const { pixels, channels } = await decodePngFile(file);
  const fg = decodeXYZ(pixels, {
    pointWidth: manifest.pointWidth, pointHeight: manifest.pointHeight,
    scale: manifest.scale, center: manifest.center, channels,
  });
  return { fg, bg: background ? await background.frameFor(i) : null };
}

// 把已解码点云写入场景（同步）。与 mesh 写入同一同步块调用，保证两者同帧渲染。
// 高度轴只在换上轴时变(applyAxisFrame 负责),这里不再 setHeightAxis —— 它会先拿上一帧数据重建一次。
// 背景按帧号取模缓存,循环里多帧复用同一份解码结果:同一对象不重复上色。
let lastBgData = null;
function commitPointCloud(decoded) {
  lastDecoded = decoded.fg;
  scene.pointCloud.setData(decoded.fg);
  if (decoded.bg && decoded.bg !== lastBgData) { scene.background.setData(decoded.bg); lastBgData = decoded.bg; }
}

// 三视口统一取景源:有人体用人体包围,无人体用点云包围。开新数据与 R 共用,保证一致。
function viewBounds() {
  return bodyBounds(lastJoints) ?? scene.pointCloud.bounds(); // 两者皆 {center,radius}|null
}

// 三视口重置取景:三视(主/侧/正)都按同一 center+radius 重置位置+距离。
// recenter=false 时只重算 frustum/朝向、不挪 center(尺寸变化用)。
function frameViewports(recenter) {
  const b = viewBounds();
  const center = recenter && b ? b.center : null;
  const radius = b ? b.radius : null;
  cam.setFrame(axisUp, axisFront, center, radius); // 主视(与下方 setResetAxes 同轴,R 走同一 cameraPlacement)
  const rightAxis = axisName(viewFrame(axisUp, axisFront).right);
  const main = mgr.viewport('main'), side = mgr.viewport('side'), front = mgr.viewport('front');
  // 三视基准轴同步;换坐标轴/开新数据时清掉用户锁定方位(回标准朝向),三视一致重置距离。
  if (main) main.setResetAxes(axisFront, axisUp);
  if (side) { side.setResetAxes(rightAxis, axisUp); side.clearResetBearing(); side.resetOrientation(center ?? undefined, radius ?? undefined); }
  if (front) { front.setResetAxes(axisFront, axisUp); front.clearResetBearing(); front.resetOrientation(center ?? undefined, radius ?? undefined); }
  mgr.syncControlsEnabled();
}

// 上轴/前轴变化 / 开新数据:只动相机(up 向量 + 环绕方位)与地面网格朝向,几何不变。
function applyAxisFrame(recenter) {
  scene.orientGroundTo(axisUp);
  scene.pointCloud.setHeightAxis(AXIS_TO_IDX[axisUp]); // 高度配色取上轴分量(若为 height 模式会自动重算)
  scene.background.setHeightAxis(AXIS_TO_IDX[axisUp]);
  frameViewports(recenter);
}

// 有/无标注条 + 人物列表:掩码按 store.revision 缓存,逐帧调用只是重画一条 canvas。
function refreshMarks() {
  if (!persons || !store) return;
  const curId = persons.currentId();
  const list = persons.list();
  timeline?.setData({
    n: store.frameCount(), current: store.currentFrame(),
    rows: list.map((p) => ({ mask: p.store.annotatedMask(), active: p.id === curId, label: plabel(p.id) })),
  });
  const rows = list.map((p) => ({ id: p.id, label: plabel(p.id), count: countMarked(p.store.annotatedMask()), dirty: persons.dirty(p) }));
  const key = JSON.stringify([curId, rows]);
  if (key !== personPanelKey) { personPanelKey = key; personPanel?.render(rows, curId); }
}

function marksSummary() {
  return markedSummary(persons.list().map((p) => ({ label: plabel(p.id), count: countMarked(p.store.annotatedMask()) })));
}

function renderAnnoActions() {
  refreshMarks();
  const host = $('anno-actions'); if (!host) return;
  // 本页只编辑 SMPL:只有框(bbox)的帧按「无 SMPL」处理,可在其上新建(setAnnotation 保留原框)。
  const has = store && store.hasSmpl();
  const who = persons && persons.size() > 1 ? `${plabel(persons.currentId())} ` : '';
  $('anno-state').textContent = !store ? '—'
    : has ? `✅ ${who}本帧已标注` : store.hasBbox() ? `— ${who}本帧只有框,无 SMPL` : `— ${who}本帧无标注`;
  host.innerHTML = '';
  if (!store || ui?.readOnly) return;
  const row = document.createElement('div'); row.className = 'row'; host.appendChild(row);
  const mk = (label, cls, fn) => { const b = document.createElement('button'); b.textContent = label; if (cls) b.className = cls; b.onclick = fn; row.appendChild(b); };
  if (has) mk('🗑 删除本帧标注', '', () => { store.deleteCurrent(); showFrame(store.currentFrame()); });
  else { mk('＋ 新建:T-pose', 'primary', () => {
      // T-pose 放到点云质心:一次 applyFields 写全套默认字段 → 一个 undo 单元。
      const c = scene.pointCloud.centroid();
      if (c) { store.beginEdit(); store.applyFields({ ...store.document().bodySchema().defaultFields(), root_pos: c }); store.commitEdit(); }
      else store.addTpose();
      showFrame(store.currentFrame());
    }); mk('＋ 复制上一帧', '', () => { store.addFromPrevious(); showFrame(store.currentFrame()); }); }
}

async function showFrame(i) {
  // 帧序号令牌:点云解码是 async(读文件 + createImageBitmap + 逐像素解码)。播放/拖动
  // 进度条时 showFrame 会重叠调用,先发起的旧帧可能后返回 —— 若不加闸,旧帧会覆盖新帧的
  // 人体可见性/网格,表现为「人偶尔丢失」和「人体与点云不是同一帧(串位)」。只认最后一次请求。
  const token = ++frameToken;
  $('slider').value = String(i);
  timeline?.setCurrent(i);
  $('frame-info').textContent = `${i + 1} / ${store.frameCount()}`; // 1-based 显示;内部仍 0-based(对齐不变)
  // 先把点云解码完(async)，再与 mesh 写入同一同步块——两者下一帧 rAF 一起出现，消除“一快一慢”。
  let decoded = null, err = null;
  try { decoded = await renderPointCloud(i); } catch (e) { err = e; }
  if (token !== frameToken) return;   // 已有更新的帧请求 → 本次结果作废(不碰场景、不报状态)
  // 换帧放在解码之后、与姿态状态同一同步块:解码期间的面板/手柄编辑仍落在画面上那一帧,
  // 不会把旧帧的姿态写进新帧。
  store.setFrame(i);
  const a = store.hasSmpl() ? store.current() : null;   // 只有框的帧:无人体可画
  if (err) {
    setStatus(`点云解码失败: ${err}`);
    scene.pointCloud.setData(null); lastDecoded = null;   // 不把上一帧的点云留在新帧的人体下面
  }
  // 同步提交：mesh + 点云一起写，确保同帧渲染。
  if (a) {
    rotation = RotationState.fromAxisAngle({ root_rota: a.root_rota, body_pose: a.body_pose });
    applyAnnotation();
    scene.setPersonVisible(true);
  } else {
    rotation = null; lastVertices = null; lastJoints = null; lastWorldRot = null;
    scene.setPersonVisible(false);
    if (panels) panels.syncFromState();
  }
  if (decoded) commitPointCloud(decoded);
  renderAnnoActions();
  followLockedPerson();   // 📌 跟随人物：刚性跟随当前人物位移（保持距离/朝向/相对位置）
  if (syncUI) syncUI();
}

// 📌 跟随人物：开启时先做一次 F(居中当前人物),之后按人物中心的帧间位移刚性平移三视口
// （相机+target 同步加 delta）→ 人物持续居中。之后用户自己转/缩/挪的视角照样保持,
// 不解锁用户操作。切换人物时同样按两人中心差平移,新人物落在原人物的画面位置上。过渡规则：
//   有→无：本帧无人 → 不更新基准、相机不动（延续最后位置）；
//   尚无基准(开启时本帧无人)：人物首次出现即居中一次(等同 F),之后照常跟随。
function followLockedPerson() {
  if (!lockPerson) return;
  const body = bodyBounds(lastJoints);
  const cur = body?.center ?? null;
  if (!cur) return;                                   // 本帧无人：保持不动
  if (!lockCenter) { focusViewports(body.center, body.radius); lockCenter = cur; return; }
  const delta = centerDelta(lockCenter, cur);
  if (delta[0] || delta[1] || delta[2]) {
    for (const n of ['main', 'side', 'front']) mgr.viewport(n)?.translateBy(delta);
  }
  lockCenter = cur;
}

// 统一 focus 入口：三视口各自 focus 到 center（保持朝向、按 radius 调距离）。
function focusViewports(center, radius) {
  if (!center) return;
  for (const n of ['main', 'side', 'front']) mgr.viewport(n)?.focus(center, radius);
}

const curPersonLabel = () => (persons ? plabel(persons.currentId()) : '人物');

// F：居中当前人物(一次性)。本帧当前人物无标注 → 退回居中点云,并明说退回了。
// F:当前人物 = 最后选定的人物(多人时由人物面板 / 切换决定)。选中了关节 → 聚焦该关节;
// 否则聚焦该人物;该人物本帧无标注 → 退到点云。见 docs/CONTRACTS.md。
function focusCurrent() {
  const sel = ui?.mode === 'pose' && ui.selectedJoint != null ? ui.selectedJoint + 1 : null;   // SMPL:姿态序号 k ↔ 关节 k+1
  const t = focusTarget(lastJoints, sel);
  const b = t ?? scene.pointCloud.bounds();
  if (!b) { setStatus('本帧无人物、无点云，无可居中'); return; }
  focusViewports(b.center, b.radius);
  const body = bodyBounds(lastJoints);
  if (lockPerson && body) lockCenter = body.center;   // 跟随基准对齐到居中后的画面:之后持续居中
  const who = curPersonLabel();
  setStatus(t?.kind === 'joint' ? `已居中 ${who} 的 ${JOINT_NAMES[sel]}`
    : t ? `已居中 ${who}${lockPerson ? '（跟随中：之后持续居中）' : ''}`
    : `本帧 ${who} 无标注 → 已居中点云`);
}

function paintLockButton() {
  const btn = $('btn-lock-person');
  btn.classList.toggle('on', lockPerson);
  btn.textContent = lockPerson ? `📌 跟随中: ${curPersonLabel()}` : '📌 跟随人物';
}

// 新目录先在局部变量里读完、校验完,全部成功才替换 source/manifest/persons:
// 任何一步抛错都保持原序列不变(否则保存会把原序列的标注写进新目录)。
async function mountSequence(src) {
  const m = await src.readManifest();
  if (m.kind === 'background') {
    // 背景 loop 目录被误当主序列打开：明确报错胜过让人对着一片静止的场景点云调试。
    throw new Error('该目录是背景 loop(kind=background)，请用「载入背景点云」按钮打开');
  }
  const loaded = await readPersons(src, m);
  if (!model) { model = await loadModelWithProgress(); scene.setTopology(model.faces); }
  source = src; manifest = m;
  const skipped = commitPersons(loaded);
  ui = new UIController({ modes: ['root', 'pose', 'beta'] });
  if (syncUI) ui.onChange(syncUI);
  $('slider').max = String(Math.max(0, store.frameCount() - 1));
  $('slider').value = '0';
  $('right').classList.remove('disabled');
  fps = manifest.fps || 10; $('speed').value = String(fps); $('speed-val').textContent = `${fps} fps`;
  scene.resize();
  await showFrame(0);
  // 初次取景:相机按当前上轴/前轴环绕点云包围球,几何不动。
  applyAxisFrame(true);
  if (syncUI) syncUI();
  setStatus(`已加载 ${manifest.frameCount} 帧 · ${marksSummary()}${skipped}`);
  $('btn-load-json').disabled = false;
  $('btn-load-bg').disabled = false;
}

// 读目录里全部 player_N.json + 同目录其他合格的标注 json → persons;一份都没有则 0 号人物为空标注(保存时写 player_0.json)。
// keepId:重置时尽量留在原人物上。返回附加到状态栏的提示(未载入原因 / 帧数提醒)。
// 人物显示名:player_N,或独立标注文件的文件名(如 player_pred)。
const plabel = (id) => (persons ? persons.labelOf(id) : personLabel(id));

// 只读不改全局:返回 { persons, note },由 commitPersons 落地。
async function readPersons(src, m, keepId = null) {
  const fallbackRaw = { images: Array.from({ length: m.frameCount }, (_, i) => ({ id: i })), annotations: [], categories: [] };
  // 本页只编辑 SMPL。非 SMPL(如 MHR)的文件不能当 SMPL 载入:player_N 是 MHR → 整个目录拒绝
  // (否则 0 号人物退回空标注,保存会覆盖原 MHR 文件);同目录其他 json 是 MHR → 跳过并说明。
  const otherModel = {};
  const readJson = async (n) => {
    const raw = await src.readJsonNamed(n);
    const bm = raw ? bodyModelNameOf(raw) : 'smpl';
    if (bm !== 'smpl') { otherModel[n] = bm; return null; }
    return raw;
  };
  const paths = await src.listNames();
  // 打开即快速探测目录里的其他 json(gt 的 player_N 之外,如预测 player_pred.json):格式合格就列入人物。
  const r = await loadPersonSet({ paths, primaryPath: PRIMARY_ANNO, readJson, fallbackRaw, extras: true, frameCount: m.frameCount });
  const bad = discoverPersons(paths, PRIMARY_ANNO).map((f) => f.path).filter((p) => p in otherModel);
  if (bad.length) throw new Error(`${bad.join(', ')} 是 ${otherModel[bad[0]]} 数据，点云标注器只支持 SMPL；MHR 数据请用 /mhr_label/`);
  for (const p of Object.keys(otherModel)) r.reasons[p] = `${otherModel[p]} 数据(本页只支持 SMPL)`;
  // 状态栏附带:未载入的文件及原因、已载入但需要留意的(如只覆盖前 N 帧)。
  const msg = [...r.skipped.map((p) => `⚠ 未载入 ${p}: ${r.reasons[p] ?? '格式不符'}`),
    ...Object.entries(r.notes).map(([p, n]) => `ℹ ${p} ${n}`)];
  if (keepId != null && r.persons.has(keepId)) r.persons.select(keepId);
  return { persons: r.persons, note: msg.length ? ` · ${msg.join(' · ')}` : '' };
}

function commitPersons(loaded) {
  persons = loaded.persons;
  store = persons.current().store;
  personPanelKey = '';
  return loaded.note;
}

const isDragging = () => dragGuards.some((g) => g.isDragging());
// 拖拽中撤销会把半截事务的前快照压到撤销栈之下(与 label / mhr_label 同一守卫)。
const undo = () => { if (store && !isDragging() && store.canUndo()) { store.undo(); showFrame(store.currentFrame()); } };

// 切换/新建/改号/删除人物后的公共收尾:store 指向新的当前人物,停在原帧重绘。
async function afterPersonChange(msg) {
  const at = store.currentFrame();
  store = persons.current().store;
  store.setFrame(Math.min(at, store.frameCount() - 1));
  if (ui?.mode === 'pose') ui.clearSelection();   // 关节选择不跨人物沿用
  await showFrame(store.currentFrame());
  paintLockButton();   // 跟随对象随当前人物变化
  if (msg) setStatus(msg);
}

function selectPerson(id) {
  if (!persons || isDragging()) return;
  persons.select(id, store.currentFrame());
  afterPersonChange(`当前人物: ${plabel(id)}`);
}

function addPerson() {
  if (!persons || isDragging()) return;
  const p = addEmptyPerson(persons, PRIMARY_ANNO, store.currentFrame());
  afterPersonChange(`已新建 ${plabel(p.id)}(未保存)— 在需要的帧上「新建」或「复制上一帧」开始标注`);
}

function renumberCurrent(id) {
  if (!persons || isDragging()) return;
  const text = window.prompt(`把 ${plabel(id)} 改为几号?(文件名随之改为 player_N.json)`, String(persons.nextId()));
  if (text == null) return;
  try {
    const n = parsePersonId(text, persons);
    renumberPerson(persons, PRIMARY_ANNO, id, n);
    afterPersonChange(`已改号 ${plabel(id)} → ${plabel(n)}(保存后生效)`);
  } catch (e) { setStatus(String(e.message ?? e)); }
}

function removePerson(id) {
  if (!persons || isDragging()) return;
  if (!window.confirm(`删除 ${plabel(id)}?\n其标注文件 ${persons.get(id)?.path ?? ''} 将在「保存」时从目录删除;保存前可「重置」反悔。`)) return;
  try { persons.remove(id); } catch (e) { setStatus(String(e.message ?? e)); return; }
  afterPersonChange(`已删除 ${plabel(id)}(保存后生效)`);
}

// 上/下一个有标注帧(当前人物)。
function jumpMarked(dir) {
  if (!store) return;
  setPlaying(false);
  const j = findMarked(store.annotatedMask(), store.currentFrame(), dir);
  if (j < 0) { setStatus(dir > 0 ? '后面没有已标注帧' : '前面没有已标注帧'); return; }
  showFrame(j);
}

async function openDirectory() {
  const h = await pickDirectory();
  await mountSequence(new PcdDirSource(h));
}

// 载入背景点云 loop（独立目录，任意 png-sequence 均可，不再限定 kind=background）。
// 与前景同一套 manifest/解码路径，且两者都存原始传感器坐标，所以直接叠加即对齐。
async function mountBackground(src) {
  const loop = new BackgroundLoop(src);
  const m = await loop.open();
  background = loop;
  $('t-background').classList.add('on');
  scene.setFlag('background', true);
  if (store) await showFrame(store.currentFrame());   // 立刻显示，不必等切帧
  setStatus(`已载入背景 ${m.frameCount} 帧 loop（按帧号取模跟随）`);
}

// 保存:当前人物 + 所有有未保存修改的人物各写回自己的 player_N.json,并删掉已删除人物的文件。
// PcdDirSource 原地写(已具抗只读重建);写入抛异常时把当前人物退回下载,避免标注丢失。
async function saveAnnotation() {
  if (!persons) return;
  try {
    const { written, removed } = await savePersonSet(persons, {
      serialize: (s) => s.document().serialize(),
      writeJson: (name, obj) => source.writeJsonNamed(name, obj),
      removeFile: (name) => source.removeNamed(name),
    });
    const rmNote = removed.length ? (source.canWrite ? ` · 已删除 ${removed.join(', ')}` : ` · ⚠ 请手动删除 ${removed.join(', ')}`) : '';
    setStatus(`已保存 ${written.join(', ')}${rmNote}`);
  } catch (e) {
    console.warn('原地保存失败，退回下载：', e);
    const p = persons.current();
    downloadJson(p.path, p.store.document().serialize());
    setStatus(`⚠ 原地保存失败（${e?.name || e}），改为下载 ${p.path} — 请手动覆盖回数据目录`);
  }
  personPanelKey = ''; refreshMarks();
}

// 手动加载标注 JSON：整份替换【当前人物】的标注，保存仍写回该人物的 player_N.json。
// 需先打开序列目录（按钮在 mountSequence 后才启用）。
async function loadAnnotationJson(file) {
  const raw = JSON.parse(await file.text());
  if (!isCocoDoc(raw)) { setStatus('该文件不是 SMPL 标注（COCO）格式，未加载'); return; }
  const bm = bodyModelNameOf(raw);
  if (bm !== 'smpl') { setStatus(`该文件是 ${bm} 数据，点云标注器只支持 SMPL；MHR 数据请用 /mhr_label/`); return; }
  // 与打开目录时同一帧数规则(CONTRACTS §3):多于序列拒收,少于序列按位置对齐前 N 帧并补齐帧轴。
  const pr = probeAnnotation(raw, manifest.frameCount);
  if (!pr.ok) { setStatus(`未加载 ${file.name}: ${pr.reason}`); return; }
  const at = store.currentFrame();   // 新 store 从 0 帧起，先记住当前帧再重建以保留
  const p = persons.replaceStore(persons.currentId(), new AnnotationStore(new CocoDocument(padImages(raw, manifest.frameCount))));
  store = p.store;
  ui = new UIController({ modes: ['root', 'pose', 'beta'] });
  if (syncUI) ui.onChange(syncUI);
  $('slider').max = String(Math.max(0, store.frameCount() - 1));
  await showFrame(Math.min(at, store.frameCount() - 1));
  setStatus(`已加载标注 JSON（${file.name}）到 ${plabel(p.id)} — 保存写回 ${p.path}${pr.note ? ` · ℹ ${pr.note}` : ''}`);
}

// 重置:丢弃全部人物的未保存修改(含新建/改号/删除),从目录重读。
async function resetFromDisk() {
  if (!source || !store) return;
  if (persons.anyDirty() && !window.confirm('丢弃所有人物的未保存修改(含新建/改号/删除),从目录重新读取?')) return;
  const at = store.currentFrame();
  commitPersons(await readPersons(source, manifest, persons.currentId()));
  ui = new UIController({ modes: ['root', 'pose', 'beta'] });
  if (syncUI) ui.onChange(syncUI);
  $('slider').max = String(Math.max(0, store.frameCount() - 1));
  await showFrame(Math.min(at, store.frameCount() - 1));
  setStatus(`已重置 · ${marksSummary()}`);
}

function boot() {
  scene = new PcdScene($('c'));
  cam = new OrbitCam({ canvas: $('c') });

  // 三视口装配:主视复用 OrbitCam 的相机+控件(透视);侧/正新建正交视口。
  const rightAxis = axisName(viewFrame(axisUp, axisFront).right);
  const vpMain = new Viewport({ name: 'main', kind: 'perspective', dirAxis: axisFront, upAxis: axisUp, camera: cam.camera, controls: cam.controls });
  const vpSide = new Viewport({ name: 'side', kind: 'ortho', canvas: $('c'), dirAxis: rightAxis, upAxis: axisUp });
  const vpFront = new Viewport({ name: 'front', kind: 'ortho', canvas: $('c'), dirAxis: axisFront, upAxis: axisUp });
  mgr = new ViewportManager({
    viewports: [vpMain, vpSide, vpFront], canvas: $('c'),
    onActiveChange: () => { const c = mgr.activeCamera(); camConsumers.forEach((fn) => fn(c)); placeBordersAndCaps(); },
  });
  scene.setManager(mgr);
  scene.setCamera(cam); // resize 防 null + 单视口回退仍走 cam
  scene.resize();

  $('btn-open').addEventListener('click', () => {
    if (!fsAccessSupported()) { $('dir-input').click(); return; }
    openDirectory().catch((e) => { if (e?.name !== 'AbortError') setStatus(String(e)); });
  });
  // 退化路径(Firefox/Safari 无 FS Access):webkitdirectory 选目录 → 内存持有 FileList。
  $('dir-input').addEventListener('change', (e) => {
    const files = e.target.files;
    if (!files || !files.length) return;
    setStatus('⚠ 当前浏览器不支持原地保存,保存将下载 player_0.json,需手动覆盖回数据目录(原地保存请用 Chrome/Edge)');
    mountSequence(new FileListSource(files)).catch((err) => setStatus(String(err)));
  });

  // 背景点云 loop：与前景同样两条路径（FS Access / webkitdirectory）。
  $('btn-load-bg').addEventListener('click', () => {
    if (!fsAccessSupported()) { $('bg-input').click(); return; }
    pickDirectory()
      .then((h) => mountBackground(new PcdDirSource(h)))
      .catch((e) => { if (e?.name !== 'AbortError') setStatus(String(e)); });
  });
  $('bg-input').addEventListener('change', (e) => {
    const files = e.target.files;
    if (!files || !files.length) return;
    mountBackground(new FileListSource(files)).catch((err) => setStatus(String(err)));
  });

  $('slider').addEventListener('input', (e) => { if (!store) return; setPlaying(false); showFrame(+e.target.value); });
  $('btn-prev').addEventListener('click', () => { if (!store) return; setPlaying(false); showFrame(Math.max(0, store.currentFrame() - 1)); });
  $('btn-next').addEventListener('click', () => { if (!store) return; setPlaying(false); showFrame(Math.min(store.frameCount() - 1, store.currentFrame() + 1)); });
  $('btn-play').addEventListener('click', () => { if (store) setPlaying(!playing); });
  // 📌 跟随人物：开启即居中一次当前人物(同 F),之后切帧刚性跟随位移。
  $('btn-lock-person').addEventListener('click', () => {
    lockPerson = !lockPerson;
    lockCenter = null;
    paintLockButton();
    if (!lockPerson) { setStatus('已关闭跟随'); return; }
    const who = curPersonLabel();
    if (bodyBounds(lastJoints)) {
      followLockedPerson();   // 无基准 → 居中一次(等同 F)并立基准
      setStatus(`已开启跟随 ${who}：已居中，切帧持续居中`);
    } else {
      setStatus(`已开启跟随 ${who}：本帧无标注，${who} 出现时自动居中`);
    }
  });
  $('speed').addEventListener('input', (e) => { fps = +e.target.value; $('speed-val').textContent = `${fps} fps`; });
  $('btn-undo').addEventListener('click', undo);
  $('btn-save').addEventListener('click', () => saveAnnotation().catch((e) => setStatus(String(e))));
  $('btn-load-json').addEventListener('click', () => {
    if (!store) { setStatus('请先打开序列目录'); return; }
    if (jsonOpenSupported()) {
      pickJsonFile().then((f) => loadAnnotationJson(f)).catch((e) => { if (e?.name !== 'AbortError') setStatus(String(e)); });
    } else { $('json-input').click(); }
  });
  $('json-input').addEventListener('change', (e) => {
    const f = e.target.files?.[0]; if (f) loadAnnotationJson(f).catch((err) => setStatus(String(err)));
    e.target.value = '';
  });
  $('btn-reset').addEventListener('click', () => resetFromDisk().catch((e) => setStatus(String(e))));

  // 有/无标注条(点/拖跳帧)+ 上/下一有标注帧;人物面板(切换/新建/改号/删除)。
  timeline = new AnnoTimeline({
    host: $('anno-timeline'),
    onSeek: (i) => { if (!store) return; setPlaying(false); showFrame(i); },
    onJump: jumpMarked,
  });
  personPanel = new PersonPanel({ host: $('person-panel'), onSelect: selectPerson, onAdd: addPerson, onRenumber: renumberCurrent, onRemove: removePerson });
  window.addEventListener('beforeunload', (e) => { if (persons?.anyDirty()) { e.preventDefault(); e.returnValue = ''; } });

  const toggle = (id, key) => $(id).addEventListener('click', () => { const on = !$(id).classList.contains('on'); $(id).classList.toggle('on', on); scene.setFlag(key, on); });
  toggle('t-points', 'points'); toggle('t-background', 'background'); toggle('t-mesh', 'mesh');
  toggle('t-joints', 'joints'); toggle('t-bones', 'bones'); toggle('t-grid', 'grid'); toggle('t-axes', 'axes');

  boot2();
}

function populateFrontAxis() {
  const sel = $('axis-front'); sel.innerHTML = '';
  for (const f of FRONT_OPTIONS[axisUp]) { const o = document.createElement('option'); o.value = f; o.textContent = `${f}-front`; sel.appendChild(o); }
  if (!FRONT_OPTIONS[axisUp].includes(axisFront)) axisFront = FRONT_OPTIONS[axisUp][0];
  sel.value = axisFront;
}

function setPlaying(on) {
  const was = playing;
  playing = on && store && store.frameCount() > 0;
  if (playing) { poseGizmo?.detach(); rootHandle?.detach(); }
  $('btn-play').textContent = playing ? '⏸ 暂停' : '▶ 播放';
  $('btn-play').classList.toggle('on', playing);
  if (was && !playing && syncUI) syncUI();   // 播放时手柄被收起;停下即按当前模式/选择重新挂上
}

function boot2() {
  $('color-mode').addEventListener('change', (e) => scene.pointCloud.setColorMode(e.target.value));
  $('decimation').addEventListener('input', (e) => scene.pointCloud.setDecimation(+e.target.value));
  $('point-size').addEventListener('input', (e) => scene.pointCloud.setPointSize(+e.target.value));
  $('mesh-opacity').addEventListener('input', (e) => scene.setMeshOpacity(+e.target.value));
  // 背景 loop 单独一套渲染参数：它点数远多于前景（整场静态场景），默认抽稀更狠。
  // 初值也走一遍 setter，避免 DOM 上写着 30% 而实际是 100%。
  const bindBg = (id, apply) => {
    const el = $(id);
    el.addEventListener('input', (e) => apply(+e.target.value));
    apply(+el.value);
  };
  bindBg('bg-opacity', (v) => scene.background.setOpacity(v));
  bindBg('bg-size', (v) => scene.background.setPointSize(v));
  bindBg('bg-decimation', (v) => scene.background.setDecimation(v));
  populateFrontAxis();
  $('axis-up').addEventListener('change', (e) => { axisUp = e.target.value; populateFrontAxis(); applyAxisFrame(false); });
  $('axis-front').addEventListener('change', (e) => { axisFront = e.target.value; applyAxisFrame(false); });

  panels = new PcdPanels({ getRotation: () => rotation, getStore: () => store, getUI: () => ui, getLastJoints: () => lastJoints, onEdit: applyAnnotation });

  const grid = $('joint-grid'); jointGridButtons = [];
  for (let j = 0; j < 21; j++) {
    const b = document.createElement('button'); b.textContent = JOINT_NAMES[j + 1];
    b.addEventListener('click', () => { setPlaying(false); ui && ui.selectJoint(j); });
    grid.appendChild(b); jointGridButtons.push(b);
  }
  document.querySelectorAll('#tabs .tab').forEach((btn) => btn.addEventListener('click', () => {
    if (dragGuards.some((g) => g.isDragging())) return;
    if (btn.dataset.mode === 'root' || btn.dataset.mode === 'pose') setPlaying(false);
    if (ui) ui.setMode(btn.dataset.mode);
  }));

  // 视口工具条:分隔条拖动 + 布局预设 + 锁侧/正 + F聚焦/R重置朝向。
  const placeSplits = () => {
    const stage = $('stage'); const W = stage.clientWidth, H = stage.clientHeight;
    const sv = $('vp-split-v'), sh = $('vp-split-h');
    const s = mgr._splits;
    const single = mgr._preset === 'single';
    sv.style.left = `${W * s.v - 3}px`; sv.style.display = single ? 'none' : 'block';
    sh.style.top = `${H * s.h - 3}px`; sh.style.left = `${W * s.v}px`; sh.style.right = '0'; sh.style.display = single ? 'none' : 'block';
  };
  const setPreset = (p, btn) => {
    mgr.setLayout(p);
    ['vp-single', 'vp-tri'].forEach((id) => $(id).classList.toggle('on', id === btn));
    placeSplits(); placeBordersAndCaps();
  };
  $('vp-single').addEventListener('click', () => setPreset('single', 'vp-single'));
  $('vp-tri').addEventListener('click', () => setPreset('tri', 'vp-tri'));
  // DOM 视口边框(active 高亮)+ 各视口右上角「⊙ 锁定为重置视角」按钮的定位。
  placeBordersAndCaps = () => {
    const stage = $('stage'); const W = stage.clientWidth, H = stage.clientHeight;
    const host = $('vp-borders'); if (!host) return; host.innerHTML = '';
    const rects = mgr.visibleRects();
    const active = mgr.activeViewport()?.name;
    for (const r of rects) {
      const d = document.createElement('div');
      d.className = 'vp-border' + (r.name === active ? ' active' : '');
      d.style.left = `${r.x * W}px`; d.style.top = `${r.y * H}px`;
      d.style.width = `${r.w * W}px`; d.style.height = `${r.h * H}px`;
      host.appendChild(d);
    }
    for (const [capId, vpName] of [['vp-cap-side', 'side'], ['vp-cap-front', 'front']]) {
      const cap = $(capId); const rect = rects.find((x) => x.name === vpName);
      if (!rect) { cap.style.display = 'none'; continue; }
      cap.style.display = 'block';
      cap.style.left = `${(rect.x + rect.w) * W - 24}px`;
      cap.style.top = `${rect.y * H + 4}px`;
    }
  };
  const dragSplit = (el, axis) => {
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault(); const stage = $('stage');
      const move = (ev) => {
        const r = stage.getBoundingClientRect();
        if (axis === 'v') mgr.setSplits({ v: Math.min(0.92, Math.max(0.4, (ev.clientX - r.left) / r.width)) });
        else mgr.setSplits({ h: Math.min(0.85, Math.max(0.15, (ev.clientY - r.top) / r.height)) });
        placeSplits(); placeBordersAndCaps();
      };
      const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
    });
  };
  dragSplit($('vp-split-v'), 'v'); dragSplit($('vp-split-h'), 'h');
  // ⊙ 角按钮:把该视口当前相机相对人体中心的方位记为「重置视角」(R 据此还原)。
  const capBtn = (id, name) => $(id).addEventListener('click', () => {
    const vp = mgr.viewport(name); if (!vp) return;
    const b = bodyBounds(lastJoints);
    vp.captureAsReset(b ? b.center : undefined);
    $(id).classList.add('on'); setTimeout(() => $(id).classList.remove('on'), 400);
    setStatus(`已锁定${name === 'side' ? '侧' : '正'}视为重置视角`);
  });
  capBtn('vp-cap-side', 'side'); capBtn('vp-cap-front', 'front');
  window.addEventListener('resize', () => { placeSplits(); placeBordersAndCaps(); });
  placeSplits(); placeBordersAndCaps();

  // 快捷键提示面板最小化。
  $('kbd-hint-toggle').addEventListener('click', () => {
    const min = $('kbd-hint').classList.toggle('min');
    $('kbd-hint-toggle').textContent = min ? '▸' : '▾';
  });

  // 快捷键:与 label / mhr_label 同一张表(smpl_edit/shortcuts.js)。
  const shortcutActions = {
    undo,
    play: () => setPlaying(!playing),
    prevFrame: () => $('btn-prev').click(),
    nextFrame: () => $('btn-next').click(),
    prevMarked: () => jumpMarked(-1),
    nextMarked: () => jumpMarked(+1),
    focus: () => focusCurrent(),   // 居中当前人物(三视口,一次性)
    reset: () => {                 // 重置当前视口朝向+距离,走与「开新数据」同一取景源(viewBounds)
      const vp = mgr.activeViewport(); if (!vp) return;
      const b = viewBounds();
      vp.resetOrientation(b ? b.center : undefined, b ? b.radius : undefined);
    },
  };
  // 拖拽进行中一律不响应快捷键:播放/撤销会在半截事务中途换帧或回滚。
  bindShortcuts({ actions: shortcutActions, enabled: () => !!store && !isDragging() });
  document.querySelector('#kbd-hint .kbd-hint-body').innerHTML = shortcutHintHtml(shortcutActions, [
    '<b>📌</b> 跟随：开启即居中(同 F)，切帧持续居中', '<b>⊙</b> 锁定为重置视角(侧/正)', '<span class="kbd-hint-note">点击视口设为当前视口(滚轮缩放鼠标所在视口)</span>']);

  boot3();
}

function boot3() {
  jointPicker = new JointPicker({
    canvas: $('c'), camera: cam.camera, getJointMeshes: () => scene.jointMeshes(),
    onPick: (smpl) => { setPlaying(false); if (smpl === 0) ui.setMode('root'); else if (smpl >= 1 && smpl <= 21) ui.selectJoint(smpl - 1); },
    // 点人体网格 = 调整整体;点人体以外 = 取消调整(收起手柄,视角自由拖动)。见 docs/CONTRACTS.md。
    getBodyMesh: () => scene.meshObject(),
    onPickBody: () => { setPlaying(false); ui.setMode('root'); },
    onMiss: () => ui?.release(),
    canPick: () => !engageGuards.some((g) => g.isEngaged()),
    getNdc: (e) => mgr.pointerToNdc(e), // 多视口:按 active 视口子矩形算 NDC(单视口时等价整块 canvas)
  });
  rootHandle = new RootHandle({ scene: scene.threeScene(), camera: cam.camera, canvas: $('c'), getStore: () => store, getRotation: () => rotation, onEdit: applyAnnotation, space: gizmoSpace });
  poseGizmo = new PoseGizmo({ scene: scene.threeScene(), camera: cam.camera, canvas: $('c'), getRotation: () => rotation, getStore: () => store, onEdit: applyAnnotation, space: gizmoSpace });
  dragGuards.push(poseGizmo, rootHandle); engageGuards.push(poseGizmo, rootHandle);

  // 多视口:把指针按 active 视口子矩形重映射成 NDC(覆写 TC 的整块-canvas getPointer)。
  // mapper 只依赖 mgr,不随 active 相机变化,固定设一次即可。
  const ndcMapper = (e) => mgr.pointerToNdc(e);
  poseGizmo.setNdcMapper(ndcMapper);
  rootHandle.setNdcMapper(ndcMapper);

  // active 视口切换时把新相机推给各交互组件(此刻三件套已建好,可安全注册)。
  camConsumers.push((c) => poseGizmo.setCamera(c));
  camConsumers.push((c) => rootHandle.setCamera(c));
  camConsumers.push((c) => jointPicker.setCamera(c));

  // 注册手柄场景对象给 manager:逐区渲染时仅 active 视口那一遍可见(否则三视口都画出 gizmo)。
  mgr.registerHandleObjects([...poseGizmo.sceneObjects(), ...rootHandle.sceneObjects()]);

  syncUI = () => {
    if (!ui) return;
    document.querySelectorAll('#tabs .tab').forEach((b) => b.classList.toggle('on', b.dataset.mode === ui.mode));
    document.querySelectorAll('.tabpanel').forEach((p) => { p.hidden = p.dataset.mode !== ui.mode; });
    jointGridButtons.forEach((b, j) => b.classList.toggle('on', ui.mode === 'pose' && ui.selectedJoint === j));
    $('sel-joint').textContent = ui.selectedJoint == null ? '未选择关节' : `已选择: ${JOINT_NAMES[ui.selectedJoint + 1]}`;
    const prb = $('pose-rot-block'); if (prb) prb.hidden = !(ui.mode === 'pose' && ui.selectedJoint != null);
    scene.setSelectedJoint(ui.mode === 'pose' && ui.selectedJoint != null ? ui.selectedJoint + 1 : -1);
    if (jointPicker) jointPicker.setEnabled(ui.mode === 'pose' || ui.mode === 'root');
    let claimed = false;
    for (const h of syncHooks) { if (h()) claimed = true; }
    if (claimed) { poseGizmo.detach(); rootHandle.detach(); }
    else if (!playing && ui.mode === 'pose' && ui.selectedJoint != null && rotation && lastWorldRot) {
      const j = ui.selectedJoint, smplJ = j + 1, parent = model.parents[smplJ];
      const qParentWorld = jointWorldQuat(lastWorldRot, parent);
      poseGizmo.attach(j, scene.jointWorldPosition(smplJ), qParentWorld); rootHandle.detach();
    } else if (!playing && ui.mode === 'root' && !ui.released && store && store.hasSmpl()) { rootHandle.attach(store.current().root_pos); poseGizmo.detach(); }
    else { poseGizmo.detach(); rootHandle.detach(); }
    renderAnnoActions(); panels.syncFromState();
  };

  $('root-translate').addEventListener('click', () => { setPlaying(false); if (ui?.released) ui.setMode('root'); rootHandle.setMode('translate'); $('root-translate').classList.add('on'); $('root-rotate').classList.remove('on'); if (syncUI) syncUI(); });
  $('root-rotate').addEventListener('click', () => { setPlaying(false); if (ui?.released) ui.setMode('root'); rootHandle.setMode('rotate'); $('root-rotate').classList.add('on'); $('root-translate').classList.remove('on'); if (syncUI) syncUI(); });

  boot4();
}

function boot4() {
  const renderHooks = new Set();
  installIK({
    scene, camera: cam.camera, canvas: $('c'),
    getStore: () => store, getRotation: () => rotation,
    getLastJoints: () => lastJoints, getLastWorldRot: () => lastWorldRot,
    getUI: () => ui, getParents: () => model && model.parents, isPlaying: () => playing,
    onEdit: applyAnnotation, jointGridButtons, setStatus,
    requestSync: () => { if (syncUI) syncUI(); },
    toggleButton: $('ik-toggle'),
    gizmoSpace,
    registerSyncHook: (fn) => syncHooks.push(fn),
    registerRenderHook: (fn) => { renderHooks.add(fn); return () => renderHooks.delete(fn); },
    registerGuard: (g) => { dragGuards.push(g); engageGuards.push(g); },
    registerCameraConsumer: (fn) => camConsumers.push(fn),
    registerHandleObjects: (objs) => mgr.registerHandleObjects(objs),
    ndcMapper: (e) => mgr.pointerToNdc(e), // 多视口:IK 两柄的指针→NDC 重映射(单视口等价整块 canvas)
  });

  window.addEventListener('resize', () => scene.resize());
  // 首屏 #stage 可能从 0→非零(布局未就绪时 scene.resize 早退 → canvas 0×0 → scissor 全黑)。
  // ResizeObserver 兜底:stage 尺寸一就绪/变化即重新 resize,并按当前坐标轴重取景。
  if (typeof ResizeObserver !== 'undefined') {
    let lastW = 0, lastH = 0;
    const ro = new ResizeObserver(() => {
      const st = $('stage'); const w = st.clientWidth, h = st.clientHeight;
      if (w === lastW && h === lastH) return;
      lastW = w; lastH = h;
      scene.resize();
      if (store && mgr) applyAxisFrame(false); // 尺寸变 → 正交 frustum/aspect 重算,几何不动
    });
    ro.observe($('stage'));
  }

  const recorder = installRecorder({ canvas: $('c'), frame: $('stage'), name: 'pcd_label', corner: 'bottom-left', inset: [42, 8] });   // 状态栏上方;右上角是子视口的锁定按钮
  function loop(now) {
    if (playing && store && store.frameCount() > 0) {
      acc += now - lastTick;
      const interval = 1000 / fps;
      // 上一帧还在解码就不发下一帧:否则解码慢于帧间隔时每次结果都被新请求作废,画面不再刷新。
      if (acc >= interval && !framePending) {
        acc %= interval;
        const next = (store.currentFrame() + 1) % store.frameCount();
        framePending = true;
        showFrame(next).finally(() => { framePending = false; });
      }
    }
    lastTick = now;
    const gizmoBusy = engageGuards.some((g) => g.isEngaged());
    mgr.setActiveControlsEnabled(!gizmoBusy);
    for (const hook of renderHooks) hook();
    scene.render();
    recorder?.afterRender();
    requestAnimationFrame(loop);
  }
  requestAnimationFrame((now) => { lastTick = now; loop(now); });
}

boot();
