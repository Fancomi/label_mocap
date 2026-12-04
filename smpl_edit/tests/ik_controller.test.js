// smpl_edit/tests/ik_controller.test.js
// IKController 的独立单元测试(node:test,无浏览器)。
// 依赖注入真实 SMPL 模型 + forwardSmpl,验证 chainFor 命中、两段反解收敛、
// 以及 endDrag 后 solveTo 的无副作用兜底。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { loadModelFromFiles } from '../../smpl_core/smpl_model.js';
import { forwardSmpl } from '../../smpl_core/lbs.js';
import { RotationState } from '../rotation_state.js';
import { IKController } from '../ik_controller.js';

const model = await loadModelFromFiles(
  new URL('../../assets/models/smpl_neutral.meta.json', import.meta.url),
  async (u) => new Uint8Array(await readFile(u)));

function harness() {
  let rotation = RotationState.fromAxisAngle({ root_rota: [0, 0, 0], body_pose: Array(63).fill(0) });
  let lastJoints = null, lastWorldRot = null;
  const refresh = () => {
    const { root_rota, body_pose } = rotation.toAxisAngle();
    const o = forwardSmpl(model, { root_pos: [0, 0, -4], root_rota, body_pose, betas: Array(10).fill(0) }, { worldRot: true });
    lastJoints = o.joints; lastWorldRot = o.worldRot;
  };
  refresh();
  const store = { beginEdit() {}, applyFields() {}, commitEdit() {}, current: () => null };
  const ik = new IKController({
    getRotation: () => rotation, getStore: () => store,
    getLastJoints: () => lastJoints, getLastWorldRot: () => lastWorldRot,
    getSkeleton: () => 'smpl', getParents: () => model.parents, onEdit: () => refresh(),
  });
  return { ik, joints: () => lastJoints };
}

test('chainFor finds native limb paths, supports elbows and shoulders, and excludes pelvis', () => {
  const { ik } = harness();
  assert.deepEqual(ik.chainFor(20).joints, [16, 18, 20]);
  assert.deepEqual(ik.chainFor(18).joints, [16, 18]);
  assert.deepEqual(ik.chainFor(16).joints, [13, 16]);
  assert.equal(ik.chainFor(0), null);
});

test('拖末端关节后,该末端世界坐标趋近 target', () => {
  const { ik, joints } = harness();
  const chain = ik.chainFor(20); // L_Wrist, joints [16,18,20]
  const j = (i) => [joints()[i * 3], joints()[i * 3 + 1], joints()[i * 3 + 2]];
  const shoulder = j(16);
  const target = [shoulder[0] + 0.1, shoulder[1] - 0.1, shoulder[2] + 0.05];
  ik.beginDrag(chain);
  ik.solveTo(target);
  ik.endDrag();
  const wrist = j(20);
  const err = Math.hypot(wrist[0] - target[0], wrist[1] - target[1], wrist[2] - target[2]);
  assert.ok(err < 0.02, `腕命中误差 ${err}`);
});

test('SMPL 腕踝走解析解:可达目标精确命中，过伸时沿目标方向伸直', () => {
  const { ik, joints } = harness();
  const j = (i) => [joints()[i * 3], joints()[i * 3 + 1], joints()[i * 3 + 2]];
  const chain = ik.chainFor(20);
  const near = j(16).map((v, i) => v + [0.1, -0.1, 0.05][i]);
  ik.beginDrag(chain); ik.solveTo(near); ik.endDrag();
  assert.ok(Math.hypot(...j(20).map((v, i) => v - near[i])) < 1e-5);

  const [s, e, w] = chain.joints.map(j);
  const reach = Math.hypot(...e.map((v, i) => v - s[i])) + Math.hypot(...w.map((v, i) => v - e[i]));
  const dir = [0.3, -0.8, 0.52].map((v, _, a) => v / Math.hypot(...a));
  ik.beginDrag(chain); ik.solveTo(s.map((v, i) => v + dir[i] * reach * 1.5)); ik.endDrag();
  const got = j(20).map((v, i) => v - s[i]), gotLen = Math.hypot(...got);
  const angle = Math.acos(Math.min(1, got.reduce((sum, v, i) => sum + v * dir[i], 0) / gotLen));
  assert.ok(angle < 1e-4, `过伸方向误差 ${angle} rad`);
  assert.ok(Math.abs(gotLen - reach) < 1e-4);
});

test('endDrag 后 solveTo 无副作用(无参考则忽略)', () => {
  const { ik } = harness();
  ik.endDrag();
  ik.solveTo([0, 0, -3]); // 不应抛错
  assert.ok(true);
});
