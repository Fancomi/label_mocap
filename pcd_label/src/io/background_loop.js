// pcd_label/src/io/background_loop.js
// 背景点云 loop：一个 png-sequence 目录（通常是 lidar_projects 的 lidar_extract_background
// 产出的 kind="background" 目录；现在任意 png-sequence 目录——包括前景序列——均可载入作
// 为背景叠加）。它与前景序列共用同一套 manifest/解码路径,所以直接
// 复用 PcdDirSource / FileListSource —— 只多两件事:有上限的解码缓存,以及按前景帧号取模跟随。
//
// 坐标系:两者都存【原始传感器坐标】,不施加任何旋转,因此直接叠加即对齐。这也是
// pcd_label 「几何不动、只改相机」这条约定的直接好处。
import { decodePngFile } from './png_pixels.js';
import { decodeXYZ } from '../scene/point_cloud_decode.js';

export class BackgroundLoop {
  // source: 具备 readManifest()/frameFile(i) 的目录源(PcdDirSource 或 FileListSource)。
  // maxFrames:缓存帧数上限(LRU)。真背景 loop 通常 ≤10 帧,全部常驻;把长序列当背景载入时
  // 每帧数 MB,不设上限会占满内存。
  constructor(source, { maxFrames = 32 } = {}) {
    this._source = source; this._cache = new Map(); this._max = maxFrames; this.manifest = null;
  }

  async open() {
    this.manifest = await this._source.readManifest();
    return this.manifest;
  }

  get frameCount() { return this.manifest?.frameCount ?? 0; }

  // 按前景帧号取模跟随(背景通常只有 10 帧)。解一次缓存住,播放时不再解码。
  async frameFor(foregroundIndex) {
    const n = this.frameCount;
    if (!n) return null;
    const key = ((foregroundIndex % n) + n) % n;
    let hit = this._cache.get(key);
    if (hit) { this._cache.delete(key); this._cache.set(key, hit); return hit; }   // LRU:刷新为最近使用
    // 缓存的是 Promise:播放时同一帧的并发请求只解一次。失败不缓存,下次重试。
    hit = this._decode(key);
    this._cache.set(key, hit);
    hit.catch(() => this._cache.delete(key));
    while (this._cache.size > this._max) this._cache.delete(this._cache.keys().next().value);
    return hit;
  }

  async _decode(key) {
    const { pixels, channels } = await decodePngFile(await this._source.frameFile(key));
    const { positions, count } = decodeXYZ(pixels, {
      pointWidth: this.manifest.pointWidth, pointHeight: this.manifest.pointHeight,
      scale: this.manifest.scale, center: this.manifest.center, channels,
    });
    // decodeXYZ 返回整幅缓冲的 subarray:拷出有效部分,缓存只占实际点数。
    return { positions: positions.slice(), count };
  }
}
