// smpl_render/video_texture.js — 给 smpl_io/VideoSource 注入的贴图工厂(sRGB VideoTexture)。
import * as THREE from 'three';

export function videoTexture(videoEl) {
  const t = new THREE.VideoTexture(videoEl);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
