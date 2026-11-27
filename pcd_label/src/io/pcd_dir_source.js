// pcd_label/src/io/pcd_dir_source.js
// 单序列目录：含 manifest.json + frame_%06d.png（+ 可选 player_N.json 标注,每人一个文件）。
import { parseManifest, frameFileName } from './manifest.js';
import { writeFileResilient } from '../../../label/src/io/dir_source.js';

// 主标注(0 号人物)文件名;其余人物同目录 player_N.json(见 smpl_edit/person_files.js)。
export const PRIMARY_ANNO = 'player_0.json';

export class PcdDirSource {
  constructor(dirHandle) { this._dir = dirHandle; this._manifest = null; }

  async readManifest() {
    let fh;
    try { fh = await this._dir.getFileHandle('manifest.json'); }
    catch { throw new Error('该目录不是点云序列:缺少 manifest.json(点云序列请用导出工具生成,图像标注请用 label)'); }
    const raw = JSON.parse(await (await fh.getFile()).text());
    this._manifest = parseManifest(raw);
    return this._manifest;
  }

  async frameFile(i) {
    const name = frameFileName(this._manifest.framePattern, i);
    const fh = await this._dir.getFileHandle(name);
    return fh.getFile();
  }

  // ── 多人物:按文件名读写/删除任意 json ──
  get canWrite() { return true; }
  async listNames() {
    const out = [];
    for await (const [name, h] of this._dir.entries()) if (h.kind === 'file') out.push(name);
    return out;
  }
  async readJsonNamed(name) {
    try { return JSON.parse(await (await (await this._dir.getFileHandle(name)).getFile()).text()); }
    catch { return null; }
  }
  async writeJsonNamed(name, obj) {
    await writeFileResilient(this._dir, name, JSON.stringify(obj, null, 2));
    return name;
  }
  async removeNamed(name) {
    try { await this._dir.removeEntry(name); } catch (e) { if (e?.name !== 'NotFoundError') throw e; }
  }
}

// 不支持 File System Access 的浏览器(如 Firefox/Safari)的退化路径:用
// <input webkitdirectory> 一次拿到整个目录的 FileList,全部 File 持有在内存里。
// 接口与 PcdDirSource 对齐;保存无法原地写,退化为下载 player_N.json。
// 只收所选目录的顶层文件(webkitRelativePath = "<dir>/<name>"),与 PcdDirSource 一致:
// 子目录(如 bg/manifest.json、old/player_0.json)不探测,否则会按文件名覆盖顶层同名文件。
export class FileListSource {
  constructor(fileList) {
    this._byName = new Map();
    for (const f of Array.from(fileList ?? [])) {
      const parts = String(f.webkitRelativePath || f.name).split('/');
      if (parts.length > 2) continue;
      this._byName.set(parts[parts.length - 1], f);
    }
    this._manifest = null;
  }

  async readManifest() {
    const f = this._byName.get('manifest.json');
    if (!f) throw new Error('所选文件夹缺少 manifest.json');
    this._manifest = parseManifest(JSON.parse(await f.text()));
    return this._manifest;
  }

  async frameFile(i) {
    const name = frameFileName(this._manifest.framePattern, i);
    const f = this._byName.get(name);
    if (!f) throw new Error(`缺少帧文件 ${name}`);
    return f;
  }

  // ── 多人物(只读源):读内存 FileList;写 = 下载;删 = 无法删盘,提示用户手动删 ──
  get canWrite() { return false; }
  async listNames() { return [...this._byName.keys()]; }
  async readJsonNamed(name) {
    const f = this._byName.get(name);
    if (!f) return null;
    try { return JSON.parse(await f.text()); } catch { return null; }
  }
  async writeJsonNamed(name, obj) {
    downloadJson(name, obj);
    return `${name}(已下载,请手动覆盖回数据目录)`;
  }
  async removeNamed() { /* 无法删盘;由调用方提示 */ }
}

export function downloadJson(name, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}

