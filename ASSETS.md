# Asset Boundaries

This repo contains runtime assets, offline conversion inputs,
and small fixtures. Keep these categories separate so GitHub Pages and local
tests remain predictable.

| Path | Category | Required at runtime | Notes |
| --- | --- | --- | --- |
| `assets/models/smpl_neutral.meta.json` | Web runtime model | Yes | Loaded by every app. |
| `assets/models/smpl_neutral.f32.bin` | Web runtime model | Yes | Must be a real file for GitHub Pages. |
| `assets/models/smpl_neutral.i32.bin` | Web runtime model | Yes | Must be a real file for GitHub Pages. |
| `assets/models/mhr_lod1.meta.json` | Web runtime model | Yes (MHR data) | MHR v1.0.1 LOD1, no pose correctives / expressions. Exported by `tools/mhr/export_mhr_web_model.py`. |
| `assets/models/mhr_lod1.f32.bin` / `.i32.bin` | Web runtime model | Yes (MHR data) | ~11MB total. Must be a real file for GitHub Pages. |
| `assets/models/mhr_lod1.LICENSE.txt` | License | — | Apache-2.0 from the MHR release; ship alongside the model. |
| `assets/smpl_source/*.pkl` | Offline SMPL source | No | Input of `tools/smpl/export_smpl_model.py` only; Git LFS. The browser never loads it. |
| `tools/smpl/` | Offline tooling | No | Converts the SMPL `.pkl` into the web runtime model under `assets/models/`. |
| `tools/mhr/` | Offline tooling | No | MHR export, numpy reference forward, sam-3d-body bundle converter, offline batch derivation (`derive_dataset.mjs`, node). Needs torch + the MHR release `assets/` (kept outside the repo). |
| `smpl_core/tests/fixtures/mhr_forward_cases.json` | Test fixture | No | Synthetic params + official MHR outputs; no capture data. |
| `assets/vendor/` | Web runtime vendor JS | Yes | The one vendored Three.js (r160 + OrbitControls/TransformControls), shared by every app's importmap. |
| `kps3d/kps3d.json` | Legacy/sample keypoint data | No | Used by the older keypoint viewer. |

GitHub Pages cannot serve unresolved Git LFS pointer files as usable binary
assets. Any asset loaded by default from a Pages route must be committed as a
normal file.
