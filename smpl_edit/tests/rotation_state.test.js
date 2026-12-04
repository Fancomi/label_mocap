import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RotationState } from '../rotation_state.js';
import { quatToAxisAngle } from '../../smpl_core/rotations.js';

const arrClose = (a, b, eps = 1e-5) => { assert.equal(a.length, b.length); a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) <= eps, `${v} != ${b[i]}`)); };

test('fromAxisAngle stores root + 21 joints as quaternions', () => {
  const s = RotationState.fromAxisAngle({ root_rota: [0, 0, 0], body_pose: Array(63).fill(0) });
  arrClose(s.getJointQuat(0), [0, 0, 0, 1]);
  assert.equal(s.jointCount, 21);
});

test('toAxisAngle round-trips root_rota and body_pose', () => {
  const root = [0.1, -0.2, 0.3];
  const body = Array.from({ length: 63 }, (_, i) => (i % 7) * 0.01);
  const s = RotationState.fromAxisAngle({ root_rota: root, body_pose: body });
  const out = s.toAxisAngle();
  arrClose(out.root_rota, root);
  arrClose(out.body_pose, body);
});

test('setJointEuler updates the quaternion source', () => {
  const s = RotationState.fromAxisAngle({ root_rota: [0, 0, 0], body_pose: Array(63).fill(0) });
  s.setJointEuler(2, [0, Math.PI / 2, 0]);
  arrClose(quatToAxisAngle(s.getJointQuat(2)), [0, Math.PI / 2, 0]);
});

test('euler draft is preserved until quaternion changes elsewhere', () => {
  const s = RotationState.fromAxisAngle({ root_rota: [0, 0, 0], body_pose: Array(63).fill(0) });
  s.setJointEuler(0, [Math.PI, 0, 0]); // a pole-ish value
  arrClose(s.getJointEuler(0), [Math.PI, 0, 0]);
  s.setJointEuler(1, [0.1, 0, 0]);     // different joint changes
  arrClose(s.getJointEuler(0), [Math.PI, 0, 0]); // joint 0 draft intact
});

test('root-only state (no body_pose, e.g. MHR) round-trips root_rota without emitting body_pose', () => {
  const s = RotationState.fromAxisAngle({ root_rota: [0.2, -0.4, 0.1] });
  assert.equal(s.jointCount, 0);
  const out = s.toAxisAngle();
  arrClose(out.root_rota, [0.2, -0.4, 0.1]);
  assert.equal('body_pose' in out, false);
});

test('editedFields writes only touched joints and keeps other stored values bit-exact', () => {
  const body_pose = new Array(63).fill(0).map((_, i) => (i === 5 ? 7.0 : i * 1e-3 + 1e-17));
  const base = { root_rota: [0.1, 0.2, 0.3], body_pose };
  const rs = RotationState.fromAxisAngle(base);
  assert.deepEqual(rs.editedFields(base), {});
  rs.setRootQuat([0, 0, Math.sin(0.25), Math.cos(0.25)]);
  assert.deepEqual(Object.keys(rs.editedFields(base)), ['root_rota']);
  rs.setJointQuat(3, [Math.sin(0.1), 0, 0, Math.cos(0.1)]);
  const out = rs.editedFields(base);
  for (let i = 0; i < 63; i++) if (i < 9 || i > 11) assert.equal(out.body_pose[i], body_pose[i]);
  assert.ok(Math.abs(out.body_pose[9] - 0.2) < 1e-12);
});
