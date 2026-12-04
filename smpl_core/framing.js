// smpl_core/framing.js
// 取景纯逻辑:人体关节包围 + 「聚焦」相机摆位。无 DOM / 无 three.js。
// F 键聚焦与视角重置都基于此。joints 为 Float32Array(nJoints*3) 世界坐标。
const DIST_FACTOR = 2.4; // 距离 = radius * DIST_FACTOR,使人体充满又留余白

// 人体 AABB 中心 + 包围半径(到中心的最大距离)。null/空返回 null。
export function bodyBounds(joints) {
  if (!joints || joints.length < 3) return null;
  const n = Math.floor(joints.length / 3);
  let minx = Infinity, miny = Infinity, minz = Infinity;
  let maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = joints[i*3], y = joints[i*3+1], z = joints[i*3+2];
    if (x < minx) minx = x; if (x > maxx) maxx = x;
    if (y < miny) miny = y; if (y > maxy) maxy = y;
    if (z < minz) minz = z; if (z > maxz) maxz = z;
  }
  const center = [(minx+maxx)/2, (miny+maxy)/2, (minz+maxz)/2];
  const radius = Math.max(
    Math.hypot(maxx-center[0], maxy-center[1], maxz-center[2]), 1e-3);
  return { center, radius };
}

// 保持相机朝向(position→target 方向),把 target 移到 center,
// 并沿该方向退开 radius*DIST_FACTOR。position==target 时落一个稳定默认方向。
export function focusPlacement(view, center, radius) {
  let dx = view.target[0]-view.position[0];
  let dy = view.target[1]-view.position[1];
  let dz = view.target[2]-view.position[2];
  let L = Math.hypot(dx, dy, dz);
  if (L < 1e-9) { dx = 0; dy = 0; dz = -1; L = 1; } // 退化:默认看向 -Z
  const ux = dx/L, uy = dy/L, uz = dz/L;            // 视线单位向量(由相机指向目标)
  const dist = Math.max(radius, 1e-3) * DIST_FACTOR;
  return {
    target: center.slice(),
    position: [center[0]-ux*dist, center[1]-uy*dist, center[2]-uz*dist],
  };
}

// 相机相对人体中心的「方位」:单位方向(target→cam)+ 距离。供「锁定为重置视角」记忆。
export function relativeBearing(camPos, target) {
  let dx = camPos[0]-target[0], dy = camPos[1]-target[1], dz = camPos[2]-target[2];
  let L = Math.hypot(dx, dy, dz);
  if (L < 1e-9) { dx = 0; dy = 0; dz = 1; L = 1; } // 退化:默认 +Z,距离 1
  return { dir: [dx/L, dy/L, dz/L], dist: L };
}

// 由方位 + 人体中心还原相机位置(target 即 center)。
export function placeFromBearing(bearing, center) {
  const { dir, dist } = bearing;
  return {
    position: [center[0]+dir[0]*dist, center[1]+dir[1]*dist, center[2]+dir[2]*dist],
    target: center.slice(),
  };
}

// 刚性跟随位移:从 prev 中心到 cur 中心的平移量。prev 为 null(无基准)返回零位移
// (无→有人首帧只立基准、不跳)。供「视野锁定人物」逐帧叠加到相机+target。
export function centerDelta(prev, cur) {
  if (!prev || !cur) return [0, 0, 0];
  return [cur[0]-prev[0], cur[1]-prev[1], cur[2]-prev[2]];
}


// F 键的聚焦目标(三页统一,见 docs/CONTRACTS.md):选中了关节 → 聚焦该关节(半径按关节尺寸,手指更近);
// 没选关节 → 聚焦整个人体。joint = 骨架关节索引或 null;scale = 该关节显示尺寸系数(BodyModel.jointScale)。
export const JOINT_FOCUS_RADIUS = 0.25;   // 米:关节周围约一个肢段的范围
export function focusTarget(joints, joint = null, scale = 1) {
  if (joint != null && joints && joint * 3 + 2 < joints.length) {
    return { center: [joints[joint * 3], joints[joint * 3 + 1], joints[joint * 3 + 2]], radius: JOINT_FOCUS_RADIUS * scale, kind: 'joint' };
  }
  const b = bodyBounds(joints);
  return b ? { ...b, kind: 'body' } : null;
}
