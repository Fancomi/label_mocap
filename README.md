# label_mocap

Browser-only SMPL / MHR pose viewers and annotators. Every page is static ES
modules; data is chosen locally in the browser and never uploaded. Python and
`tools/` are offline tooling only.

## Main Entry

```bash
npm run serve
# or
make serve
```

Open <http://127.0.0.1:5180/>. The root `index.html` is the landing page linking
every app (it is also the GitHub Pages entry). The server sends `no-store`, so
edited ES modules are never served stale. Do not use `python3 -m http.server`
for development: it has no `no-store` and no `/label` -> `/label/` redirect.

| Page | What it is |
| --- | --- |
| `smpl_viewer/viewer.html` | Read-only SMPL sequence viewer. |
| `label/` | SMPL annotator on images / video (single view). |
| `mhr_label/` | MHR (sam-3d-body) annotator on calibrated multi-view video. |
| `pcd_label/` | SMPL annotator on LiDAR point clouds. |
| `kpt_label/` | 2D keypoint annotator. |

## Tests

The top-level test entry needs Node 18+ and a `python3` with `numpy`
(`pip install -r requirements.txt`):

```bash
npm test
# or
make test
```

Equivalent split commands:

```bash
npm run test:web     # JS unit tests (node --test)
npm run test:tools   # Python exporter / converter tests (unittest)
```

## Project Map

| Path | Role |
| --- | --- |
| `smpl_core/` | Pure math, no DOM: SMPL / MHR forward, `BodyModel`, camera rig, projection, framing, view frame. |
| `smpl_io/` | Browser data IO shared by the apps: directory / video sources, dataset paths, image order, annotation validation, view config. |
| `smpl_edit/` | Shared editing kernel: pose state, annotation store, handles, IK plugin, panels, derived labels, shortcuts. |
| `smpl_render/` | Shared rendering: renderer, scene, 2D/3D camera modes, zoom / view rotation / transition, video texture, view recorder. |
| `label/`, `mhr_label/`, `pcd_label/`, `kpt_label/` | Annotator apps (`index.html` + `src/app.js` assemble the kernels). |
| `assets/` | `vendor/` (the one vendored three.js), `models/` (web runtime SMPL / MHR models), `smpl_source/` (offline SMPL `.pkl`, LFS). |
| `tools/` | `static_server.mjs` (dev server), `smpl/` (SMPL model exporter), `mhr/` (MHR export, sam-3d-body bundle converter, camera estimate, batch derivation). |
| `smpl_viewer/` | Read-only local-data viewer. |
| `kps3d/` | Older 3D keypoint viewer/reference UI. |
| `docs/` | `CONTRACTS.md` (cross-annotator contract), `mhr-data-notes.md` (MHR model/data/calibration facts), GVHMR CORS requirement. |

## Ports And Scripts

| Command | Port | Purpose |
| --- | ---: | --- |
| `npm run serve` / `make serve` | 5180 | Repo root via `tools/static_server.mjs`; open `/` and pick an app, or go straight to `/label/`, `/mhr_label/`, `/pcd_label/`, `/kpt_label/`, `/smpl_viewer/viewer.html`. |

## Assets

See `ASSETS.md` for runtime and offline asset boundaries.

## Branch Policy

`main` is the deployable branch for the static viewer. Keep runtime assets
needed by GitHub Pages as normal files, not Git LFS pointers. Large source SMPL
assets and debug reference meshes may be LFS-backed only when they are not
required by the Pages runtime.
