// Freeze current model pose at pointer-down; solve every pointer update from that reference.
// SMPL 腕踝两段链(无限位的 3 自由度球关节)用余弦定理解析解，精确且过伸、大角度极向量都稳定;
// MHR(铰链 + rig 限位)及其余链走 ik_chain_solver 的数值求解，直接在模型原生参数内求解。
import { endEffectorChain, upstreamChain } from './ik_chains.js';
import { beginChainIK, solveChainIK } from './ik_chain_solver.js';
import { solveTwoBoneIK, shortestArcQuat } from './ik_solver.js';
import { mat3ToQuat, quatConjugate, quatMultiply, quatNormalize } from '../smpl_core/rotations.js';

const sub = (a, b) => a.map((value, i) => value - b[i]);
const add = (a, b) => a.map((value, i) => value + b[i]);
const scale = (a, s) => a.map(value => value * s);
const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
const len = (a) => Math.hypot(...a);
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => len(a) < 1e-9 ? [0, 0, 0] : scale(a, 1 / len(a));
const reject = (a, axis) => sub(a, scale(axis, dot(a, axis)));
const j3 = (joints, i) => Array.from(joints.slice(i * 3, i * 3 + 3));
const SMPL_POSE_JOINTS = Array.from({ length: 21 }, (_, i) => i + 1);

function limbReference(chain, joints, worldRot) {
  if (!joints || chain.kind || chain.joints.length !== 3) return null;
  const [root, mid, end] = chain.joints.map(index => j3(joints, index));
  const upper = sub(mid, root);
  const axis = norm(sub(end, root));
  const current = norm(reject(upper, axis));
  const [upperLength, lowerLength] = [len(upper), len(sub(end, mid))];
  if (upperLength < 1e-8 || lowerLength < 1e-8) return null;
  let hinge = cross(axis, current);
  if (chain.flex && worldRot) {
    const offset = chain.joints[1] * 9 + chain.flex.ch;
    hinge = scale(norm([worldRot[offset], worldRot[offset + 3], worldRot[offset + 6]]), -chain.flex.sign);
  }
  return { root, mid, end, axis, upper, upperLength, lowerLength, hinge };
}

function bendDirection(ref, axis, worldPole) {
  if (worldPole) {
    const guide = reject(sub(worldPole, ref.root), axis);
    if (len(guide) > 1e-6) return norm(guide);
  }
  const native = cross(ref.hinge, axis);
  if (len(native) > 1e-6) return norm(native);
  const fallback = Math.abs(axis[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  return norm(reject(fallback, axis));
}

// Place the bend guide on the cone implied by the two measured segment lengths.
// This supplies an extra position constraint to the same model-native solver.
function endpointGuide(ref, target, worldPole) {
  const relative = sub(target, ref.root);
  const distance = len(relative);
  const axis = distance > 1e-8 ? norm(relative) : ref.axis;
  const a = ref.upperLength, b = ref.lowerLength;
  const radius = Math.max(Math.abs(a - b), Math.min(distance, a + b), 1e-6);
  const along = (a * a - b * b + radius * radius) / (2 * radius);
  const across = Math.sqrt(Math.max(0, a * a - along * along));
  const point = add(ref.root, add(scale(axis, along), scale(bendDirection(ref, axis, worldPole), across)));
  return { index: 1, target: point, weight: 0.75 };
}

const m9 = (worldRot, i) => worldRot.slice(i * 9, i * 9 + 9);
const isAnalyticLimb = chain => !chain.model && !chain.kind && chain.joints.length === 3;

// 解析两段链的冻结参考:铰链轴 + 屈伸符号(防反关节)、肩/肘世界朝向、肩父系朝向。
function beginAnalyticLimb(chain, joints, worldRot, parents) {
  if (!joints || !worldRot || !parents) return null;
  const [root, mid, end] = chain.joints.map(index => j3(joints, index));
  const upper0 = sub(mid, root), lower0 = sub(end, mid);
  const dir0 = norm(sub(end, root));
  let hinge = cross(upper0, lower0);
  if (len(hinge) < 1e-5) hinge = cross(upper0, [0, 1, 0]);
  if (len(hinge) < 1e-5) hinge = cross(upper0, [1, 0, 0]);
  hinge = norm(hinge);
  const perp0 = norm(reject(upper0, dir0));
  const sign = dot(perp0, cross(hinge, dir0)) >= 0 ? 1 : -1;
  const parent = parents[chain.joints[0]];
  return {
    root, mid, end, upper0, lower0, hinge, sign, perp0,
    shoulderWorld0: mat3ToQuat(m9(worldRot, chain.joints[0])),
    elbowWorld0: mat3ToQuat(m9(worldRot, chain.joints[1])),
    parentWorld: parent >= 0 ? mat3ToQuat(m9(worldRot, parent)) : [0, 0, 0, 1],
  };
}

// 末端拖到 target:从冻结参考绝对求解，对参考世界朝向施加单次最短弧(不累积、无 twist 漂移)。
function analyticLimbLocals(ref, target, userPole) {
  const dir = norm(sub(target, ref.root));
  let bend = null;
  if (userPole) {
    const proj = reject(sub(userPole, ref.root), dir);
    if (len(proj) >= 1e-5) bend = norm(proj);
  }
  if (!bend) {
    bend = cross(ref.hinge, dir);
    if (len(bend) < 1e-5) bend = ref.perp0;
    bend = scale(norm(bend), ref.sign);
  }
  const { mid, end } = solveTwoBoneIK({ root: ref.root, mid: ref.mid, end: ref.end, target, pole: bend });
  const shoulderWorld = quatNormalize(quatMultiply(shortestArcQuat(ref.upper0, sub(mid, ref.root)), ref.shoulderWorld0));
  const elbowWorld = quatNormalize(quatMultiply(shortestArcQuat(ref.lower0, sub(end, mid)), ref.elbowWorld0));
  return [
    quatNormalize(quatMultiply(quatConjugate(ref.parentWorld), shoulderWorld)),
    quatNormalize(quatMultiply(quatConjugate(shoulderWorld), elbowWorld)),
  ];
}

// 极向量:末端锁定，整条肢体绕(根→末端)轴刚性旋转，只改根关节。
function analyticSwivelLocal(ref, worldPole) {
  const dir = norm(sub(ref.end, ref.root));
  const bend = reject(sub(worldPole, ref.root), dir);
  if (len(bend) < 1e-6) return null;
  const shoulderWorld = quatNormalize(quatMultiply(shortestArcQuat(ref.perp0, norm(bend)), ref.shoulderWorld0));
  return quatNormalize(quatMultiply(quatConjugate(ref.parentWorld), shoulderWorld));
}

export class IKController {
  constructor({ getRotation, getStore, getLastJoints, getLastWorldRot, getSkeleton, getParents, getPoseJoints, onEdit }) {
    this._getRotation = getRotation;
    this._getStore = getStore;
    this._getLastJoints = getLastJoints;
    this._getLastWorldRot = getLastWorldRot;
    this._getSkeleton = getSkeleton ?? (() => 'smpl');
    this._getParents = getParents;
    this._getPoseJoints = getPoseJoints ?? (() => this._getSkeleton() === 'smpl' ? SMPL_POSE_JOINTS : []);
    this._onEdit = onEdit;
    this._ref = null;
    this._lastPoleWorld = null;
  }

  chainFor(joint) {
    const skeleton = this._getSkeleton();
    const primary = endEffectorChain(skeleton, joint);
    if (primary || !skeleton) return primary;
    const parents = this._getParents?.(), poseJoints = this._getPoseJoints() ?? [];
    const points = this._getLastJoints();
    if (this._chainCache?.skeleton !== skeleton || this._chainCache.parents !== parents || this._chainCache.poseJoints !== poseJoints) {
      this._chainCache = { skeleton, parents, poseJoints, entries: new Map() };
    }
    const cached = this._chainCache.entries.get(joint);
    if (cached && cached.points === points) return cached.chain;
    let chain = upstreamChain(skeleton, joint, parents, poseJoints, points);
    if (chain && cached?.chain?.joints.length === chain.joints.length && cached.chain.joints.every((j, i) => j === chain.joints[i])) {
      chain = cached.chain;
    }
    this._chainCache.entries.set(joint, { points, chain });
    return chain;
  }

  _poleVectors() { return this._getStore().current?.()?.pole_vectors ?? {}; }

  storedPole(chainName) { return this._poleVectors()[chainName] ?? null; }

  autoPoleViz(chain) {
    const ref = limbReference(chain, this._getLastJoints(), this._getLastWorldRot());
    return ref ? add(ref.root, scale(bendDirection(ref, ref.axis), ref.upperLength)) : null;
  }

  beginDrag(chain) {
    const joints = this._getLastJoints(), worldRot = this._getLastWorldRot();
    this._lastPoleWorld = null;
    if (isAnalyticLimb(chain)) {
      const analytic = beginAnalyticLimb(chain, joints, worldRot, this._getParents?.());
      this._ref = analytic ? { chain, analytic } : null;
      return;
    }
    const state = beginChainIK(chain, joints, worldRot, this._getParents?.(),
      this._getRotation(), this._getStore().current?.() ?? {});
    this._ref = state ? { chain, state, limb: limbReference(chain, joints, worldRot) } : null;
  }

  endDrag() { this._ref = null; this._lastPoleWorld = null; }

  _applyLocals(entries) {
    const rotation = this._getRotation();
    if (!rotation) return false;
    for (const [slot, q] of entries) rotation.setJointQuat(slot, q);
    this._getStore().applyFields(rotation.editedFields(this._getStore().current?.()));
    this._onEdit();
    return true;
  }

  _solve(target, options) {
    const fields = solveChainIK(this._ref.state, target, options);
    if (!fields) return false;
    this._getStore().applyFields(fields);
    this._onEdit();
    return true;
  }

  solveTo(target) {
    const ref = this._ref;
    if (!ref || !target.every(Number.isFinite)) return;
    if (ref.analytic) {
      const [shoulder, elbow] = analyticLimbLocals(ref.analytic, target, this.storedPole(ref.chain.name));
      this._applyLocals([[ref.chain.bodyIdx[0], shoulder], [ref.chain.bodyIdx[1], elbow]]);
      return;
    }
    const guide = ref.limb && len(sub(target, ref.limb.end)) > 1e-7
      ? endpointGuide(ref.limb, target, this.storedPole(ref.chain.name)) : undefined;
    this._solve(target, { guide });
  }

  beginPoleDrag(chain) { this.beginDrag(chain); }

  solveToPole(worldPole) {
    if (!worldPole.every(Number.isFinite)) return;
    const analytic = this._ref?.analytic;
    if (analytic) {
      const shoulder = analyticSwivelLocal(analytic, worldPole);
      if (shoulder && this._applyLocals([[this._ref.chain.bodyIdx[0], shoulder]])) this._lastPoleWorld = worldPole.slice();
      return;
    }
    const ref = this._ref?.limb;
    if (!ref) return;
    const bend = reject(sub(worldPole, ref.root), ref.axis);
    const originalBend = reject(ref.upper, ref.axis);
    const across = len(originalBend);
    if (len(bend) < 1e-6) return;
    let direction = norm(bend);
    // At the exact opposite point the bend residual has no tangential gradient.
    if (dot(norm(originalBend), direction) < -0.999999) {
      direction = norm(add(direction, scale(cross(ref.axis, direction), 0.002)));
    }
    const point = add(ref.root, add(scale(ref.axis, dot(ref.upper, ref.axis)), scale(direction, across)));
    // Preserve the flex angle and the wrist/ankle pose while swivelling the chain.
    if (this._solve(ref.end, {
      guide: { index: 1, target: point, weight: 3 }, endWeight: 50, maxEndError: 0.0007, movable: 0,
    })) {
      this._lastPoleWorld = worldPole.slice();
    }
  }

  endPoleDrag() {
    if (this._ref && this._lastPoleWorld) {
      this._getStore().applyFields({ pole_vectors: { ...this._poleVectors(), [this._ref.chain.name]: this._lastPoleWorld } });
    }
    this.endDrag();
  }
}
