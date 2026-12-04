// pcd_label/src/scene/point_cloud.js
import * as THREE from 'three';
import { turbo, normalizeRange } from './colormap.js';

// 配色模式：'height' | 'range' | 'axis'(XYZ->RGB) | 'solid'
// 点云存的是【原始数据系】坐标，不施加任何旋转——坐标轴(上/前)只改相机，几何不动。
export class PointCloud {
  // size/opacity 可注入:背景 loop 用更小的点、更低的不透明度,压在前景之下。
  constructor({ size = 3, opacity = 1 } = {}) {
    this._geom = new THREE.BufferGeometry();
    // sizeAttenuation:false → 屏幕像素恒定大小,不随 scissor 子视口高度错算(三视口一致)。
    this._mat = new THREE.PointsMaterial({
      size, vertexColors: true, sizeAttenuation: false,
      transparent: opacity < 1, opacity,
    });
    this.object = new THREE.Points(this._geom, this._mat);
    this.object.frustumCulled = false;
    this._raw = null;
    this._mode = 'height';
    this._stride = 1;
    this._solid = [0.8, 0.85, 0.9];
    this._heightAxis = 2; // 高度配色取哪一轴分量(默认 Z = LiDAR 上轴)
    this._cap = 0;        // 已分配的点数容量:逐帧复用同一组 GPU buffer,只在点数超过容量时扩容
  }

  // 直接存原始数据系坐标，不做基变换。data = null → 清空(不显示任何点)。
  setData(data) {
    this._raw = data ? { positions: data.positions, count: data.count } : null;
    this._rebuild();
  }

  // 当前点云质心(原始系)，用于把人/相机对到点云上。无数据返回 null。
  centroid() {
    const b = this.bounds();
    return b ? b.center : null;
  }

  // 质心 + 包围半径,用于相机自动取景。无数据返回 null。
  bounds() {
    if (!this._raw || this._raw.count === 0) return null;
    const { positions, count } = this._raw;
    let sx = 0, sy = 0, sz = 0;
    for (let i = 0; i < count; i++) { sx += positions[i * 3]; sy += positions[i * 3 + 1]; sz += positions[i * 3 + 2]; }
    const cx = sx / count, cy = sy / count, cz = sz / count;
    let r2 = 0;
    for (let i = 0; i < count; i++) {
      const dx = positions[i * 3] - cx, dy = positions[i * 3 + 1] - cy, dz = positions[i * 3 + 2] - cz;
      const d = dx * dx + dy * dy + dz * dz; if (d > r2) r2 = d;
    }
    return { center: [cx, cy, cz], radius: Math.sqrt(r2) };
  }

  setColorMode(mode) { this._mode = mode; this._rebuild(); }
  setDecimation(ratio) { this._stride = Math.max(1, Math.round(1 / Math.min(1, Math.max(0.01, ratio)))); this._rebuild(); }
  setPointSize(s) { this._mat.size = s; }
  setOpacity(v) { this._mat.opacity = v; this._mat.transparent = v < 1; this._mat.needsUpdate = true; }
  setHeightAxis(idx) { this._heightAxis = idx; if (this._mode === 'height') this._rebuild(); }

  _ensureCapacity(n) {
    if (n <= this._cap) return;
    this._cap = Math.ceil(n * 1.25);
    this._geom.dispose();   // 释放旧 GL buffer;下次渲染按新属性重建
    this._geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(this._cap * 3), 3));
    this._geom.setAttribute('color', new THREE.BufferAttribute(new Float32Array(this._cap * 3), 3));
  }

  _rebuild() {
    if (!this._raw) { this._geom.setDrawRange(0, 0); return; }
    const { positions, count } = this._raw;
    const stride = this._stride;
    const ha = this._heightAxis;
    this._ensureCapacity(Math.ceil(count / stride));
    const posAttr = this._geom.attributes.position, colAttr = this._geom.attributes.color;
    const pos = posAttr.array, col = colAttr.array;
    // 只为当前配色模式扫描需要的范围(range 模式才算距离)。
    let hmin = Infinity, hmax = -Infinity, rmax = 0;
    if (this._mode === 'height' || this._mode === 'range') {
      for (let i = 0; i < count; i += stride) {
        if (this._mode === 'height') {
          const h = positions[i * 3 + ha];
          if (h < hmin) hmin = h; if (h > hmax) hmax = h;
        } else {
          const r = Math.hypot(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
          if (r > rmax) rmax = r;
        }
      }
    }
    let k = 0;
    for (let i = 0; i < count; i += stride) {
      const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
      pos[k * 3] = x; pos[k * 3 + 1] = y; pos[k * 3 + 2] = z;
      let c;
      if (this._mode === 'height') c = turbo(normalizeRange(positions[i * 3 + ha], hmin, hmax));
      else if (this._mode === 'range') c = turbo(normalizeRange(Math.hypot(x, y, z), 0, rmax || 1));
      else if (this._mode === 'axis') c = [normalizeRange(x, -10, 10), normalizeRange(y, -10, 10), normalizeRange(z, -10, 10)];
      else c = this._solid;
      col[k * 3] = c[0]; col[k * 3 + 1] = c[1]; col[k * 3 + 2] = c[2];
      k++;
    }
    this._geom.setDrawRange(0, k);
    for (const attr of [posAttr, colAttr]) {
      attr.clearUpdateRanges();
      attr.addUpdateRange(0, k * 3);   // 只上传本帧用到的前 k 个点
      attr.needsUpdate = true;
    }
  }

  setVisible(v) { this.object.visible = v; }
}
