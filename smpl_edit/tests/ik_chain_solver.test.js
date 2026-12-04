import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { BODY_ASSETS, createBody } from '../../smpl_core/body_model.js';
import { mhrPoseChannels } from '../../smpl_core/mhr_pose.js';
import { loadModelFromFiles } from '../../smpl_core/smpl_model.js';
import { beginChainIK, solveChainIK } from '../ik_chain_solver.js';
import { chainsFor, resolveChains, upstreamChain } from '../ik_chains.js';
import { createPoseState } from '../pose_state.js';

const joint = (points, index) => Array.from(points.slice(index * 3, index * 3 + 3));
const distance = (a, b) => Math.hypot(...a.map((value, i) => value - b[i]));

test('an independent dataset can inject its own measurement and writeback', () => {
  const calls = [];
  const state = {
    start: [0, 0, -0.4],
    limits: [[-1, 1], [-2, 2], [-0.4, 0.3]],
    scale: 2,
    evaluate(values) { return values.map(value => value * this.scale); },
    apply(values) { calls.push(values); return { result: values }; },
  };
  const { result } = solveChainIK(state, [0.6, -1.2, 3], { maxSteps: 40, tolerance: 0.0001 });
  assert.deepEqual(state.start, [0, 0, -0.4]);
  assert.equal(calls.length, 1);
  assert(distance(result, [0.3, -0.6, 0.3]) < 0.0001);
  assert.equal(solveChainIK(state, [NaN, 1, 2]), null);
  assert.equal(calls.length, 1);
});

for (const name of ['smpl', 'mhr']) {
  test(`${name.toUpperCase()} native wrists, ankles, and an upstream sparse chain use the same solver`, async () => {
    const model = await loadModelFromFiles(
      new URL('../../smpl_web_viewer/public/models/' + BODY_ASSETS[name], import.meta.url),
      async url => new Uint8Array(await readFile(url)),
    );
    const body = createBody(name, model);
    const skeleton = name === 'smpl' ? 'smpl' : resolveChains(body);
    const [arm, rightArm, leg, rightLeg, head] = chainsFor(skeleton);
    const chest = body.jointNames.indexOf(name === 'smpl' ? 'Spine2' : 'c_spine2');
    const extended = { ...arm, joints: [chest, ...arm.joints], bodyIdx: [body.poseJoints.indexOf(chest), ...arm.bodyIdx] };
    const original = { ...body.defaultFields(), root_pos: [0.2, -0.1, -4], root_rota: [0.08, 0.12, -0.04] };
    const from = body.forward(original, { worldRot: true });
    const elbow = upstreamChain(skeleton, arm.joints[1], body.parents, body.poseJoints, from.joints);
    const knee = upstreamChain(skeleton, leg.joints[1], body.parents, body.poseJoints, from.joints);
    const neck = upstreamChain(skeleton, head.joints.at(-2), body.parents, body.poseJoints, from.joints);
    const shoulder = upstreamChain(skeleton, arm.joints[0], body.parents, body.poseJoints, from.joints);
    assert.deepEqual(elbow.joints, arm.joints.slice(0, 2));
    assert.deepEqual(knee.joints, leg.joints.slice(0, 2));
    assert.deepEqual(neck.joints, head.joints.slice(0, -1));
    assert.equal(shoulder.joints.at(-1), arm.joints[0]);
    assert.equal(upstreamChain(skeleton, body.rootJoint, body.parents, body.poseJoints, from.joints), null);
    for (const chain of [arm, rightArm, leg, rightLeg, extended, elbow, knee, neck, shoulder]) {
      const pose = createPoseState(body, original);
      const state = beginChainIK(chain, from.joints, from.worldRot, body.parents, pose, original);
      assert.ok(state, `${name} ${chain.name}`);
      const end = chain.joints.at(-1);
      const start = joint(from.joints, end);
      assert(distance(state.evaluate(state.start), start) < 1e-6);
      const goal = state.start.map((value, i) => Math.min(state.limits[i][1], Math.max(state.limits[i][0], value + 0.12 * Math.sin(i + 1))));
      const target = state.evaluate(goal);
      assert(distance(target, start) > 0.003);
      const patch = solveChainIK(state, target);
      const result = body.forward({ ...original, ...patch });
      const actual = joint(result.joints, end);
      assert(distance(actual, target) < 0.005, `${name} ${chain.name}: ${distance(actual, target)} m`);
      assert.deepEqual(joint(result.joints, body.rootJoint), joint(from.joints, body.rootJoint));

      const key = name === 'smpl' ? 'body_pose' : 'mhr_pose';
      const controlled = new Set(chain.joints.slice(0, -1).flatMap((index, i) => name === 'smpl'
        ? [0, 1, 2].map(axis => chain.bodyIdx[i] * 3 + axis)
        : mhrPoseChannels(model, index).map(channel => channel.param - 6)));
      for (const [index, value] of patch[key].entries()) {
        if (!controlled.has(index)) assert.equal(value, original[key][index]);
      }
    }
  });
}
