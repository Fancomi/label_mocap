// smpl_io/video_source.js
// 本地视频文件 → 按帧号 seek 的帧源。零 three:要贴图的页面注入 makeTexture(见 smpl_render/video_texture.js)。
//
// 帧号 ↔ 时间按视频「原生帧率」换算,与播放速度无关(播放速度只决定多久前进一帧)。
// 原生帧率来源(按优先级):调用方给的 fps(数据里记录的,如 cameras[].fps)→ requestVideoFrameCallback
// 实测 → 30(兜底,fpsSource = 'default',页面应提示用户帧号可能对不齐)。
export class VideoSource {
  constructor(file, { fps = null, makeTexture = null } = {}) {
    this._url = URL.createObjectURL(file);
    this._fps = fps > 0 ? fps : null;
    this._fpsSource = this._fps ? 'data' : null;
    this._video = document.createElement('video');
    this._video.muted = true;
    this._video.playsInline = true;
    this._video.preload = 'auto';
    this._video.src = this._url;
    this._texture = makeTexture ? makeTexture(this._video) : null;
    this._ready = new Promise((resolve, reject) => {
      this._video.addEventListener('loadedmetadata', () => resolve(), { once: true });
      this._video.addEventListener('error', () => reject(new Error(`视频无法解码: ${file.name}`)), { once: true });
    }).then(async () => {
      if (this._fps) return;
      const probed = await probeFps(this._video);
      this._fps = probed ?? DEFAULT_FPS;
      this._fpsSource = probed ? 'probe' : 'default';
    });
  }

  async ready() { await this._ready; return this; }
  get fps() { return this._fps; }
  // 'data' | 'probe' | 'default'
  get fpsSource() { return this._fpsSource; }
  get width() { return this._video.videoWidth; }
  get height() { return this._video.videoHeight; }
  frameCount() { return Math.max(1, Math.floor((this._video.duration || 0) * this._fps)); }
  get texture() { return this._texture; }
  get videoEl() { return this._video; }

  // seek 到帧号 index;resolve 时该帧已可显示(有贴图则已标记上传)。
  seek(index) {
    const t = Math.min(this._video.duration || 0, (index + 0.001) / this._fps);
    return new Promise((resolve) => {
      const onSeeked = () => { if (this._texture) this._texture.needsUpdate = true; resolve(); };
      this._video.addEventListener('seeked', onSeeked, { once: true });
      this._video.currentTime = t;
    });
  }

  dispose() {
    this._texture?.dispose();
    URL.revokeObjectURL(this._url);
    this._video.removeAttribute('src');
    this._video.load();
  }
}

const DEFAULT_FPS = 30;

// 状态栏附注:帧率是兜底值时提醒用户帧号可能对不齐。
export function fpsNote(src) {
  if (!src) return '';
  return src.fpsSource === 'default' ? ` · ⚠ 未测出视频帧率,按 ${DEFAULT_FPS}fps 换算帧号` : ` · 视频 ${src.fps}fps`;
}

// 静音播放一小段,读相邻呈现帧的 mediaTime 差。浏览器不支持、无法自动播放或超时 → null。
async function probeFps(video, frames = 10, timeoutMs = 1500) {
  if (typeof video.requestVideoFrameCallback !== 'function') return null;
  const times = [];
  let timer;
  const collected = new Promise((resolve) => {
    const step = (_now, meta) => {
      times.push(meta.mediaTime);
      if (times.length >= frames) resolve(); else video.requestVideoFrameCallback(step);
    };
    video.requestVideoFrameCallback(step);
    timer = setTimeout(resolve, timeoutMs);
  });
  try { await video.play(); } catch { clearTimeout(timer); return null; }
  await collected;
  clearTimeout(timer);
  video.pause();
  await new Promise((resolve) => { video.addEventListener('seeked', resolve, { once: true }); video.currentTime = 0; });
  return estimateFps(times);
}

const COMMON_FPS = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 100, 119.88, 120];

// 由相邻呈现帧的媒体时间估原生帧率。掉帧只会让间隔变大,故取最小的一簇间隔;
// 最近的常见帧率在 ±1% 内时吸附到该值。样本不足返回 null。
export function estimateFps(mediaTimes) {
  const d = [];
  for (let i = 1; i < mediaTimes.length; i++) {
    const x = mediaTimes[i] - mediaTimes[i - 1];
    if (x > 1e-4) d.push(x);
  }
  if (d.length < 3) return null;
  const min = Math.min(...d);
  const cluster = d.filter((x) => x <= min * 1.5).sort((a, b) => a - b);
  const fps = 1 / cluster[cluster.length >> 1];
  const snap = COMMON_FPS.reduce((best, c) => (Math.abs(c - fps) < Math.abs(best - fps) ? c : best));
  return Math.abs(snap - fps) / snap < 0.01 ? snap : Math.round(fps * 1000) / 1000;
}
