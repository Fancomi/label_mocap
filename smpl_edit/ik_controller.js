// Freeze current model pose at pointer-down; solve every pointer update from that reference.
import { endEffectorChain, upstreamChain } from './ik_chains.js';
import { beginChainIK, solveChainIK } from './ik_chain_solver.js';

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
    const state = beginChainIK(chain, joints, worldRot, this._getParents?.(),
      this._getRotation(), this._getStore().current?.() ?? {});
    this._ref = state ? { chain, state, limb: limbReference(chain, joints, worldRot) } : null;
    this._lastPoleWorld = null;
  }

  endDrag() { this._ref = null; this._lastPoleWorld = null; }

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
    const guide = ref.limb && len(sub(target, ref.limb.end)) > 1e-7
      ? endpointGuide(ref.limb, target, this.storedPole(ref.chain.name)) : undefined;
    this._solve(target, { guide });
  }

  beginPoleDrag(chain) { this.beginDrag(chain); }

  solveToPole(worldPole) {
    const ref = this._ref?.limb;
    if (!ref || !worldPole.every(Number.isFinite)) return;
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
