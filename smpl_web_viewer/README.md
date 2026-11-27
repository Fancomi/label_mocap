# SMPL Web Viewer

Pure Web runtime for SMPL playback. Runtime loads local static assets only:
SMPL model constants, sequence JSON, and vendored JS.

## Run

```bash
npm run serve:web   # from the repository root
```

Open http://127.0.0.1:5174/smpl_web_viewer/. The server root must be the
repository root because `src/app.js` imports `../../smpl_core/`.

The viewer expects local sample assets under `public/`. Generated model
constants live in `public/models/` and are loaded as static JSON/bin assets.

## Test

From the repository root:

```bash
npm run test:web
npm run test:tools
```

## Debug Reference Mesh

`public/debug/**` is a Python reference mesh used only for alignment debugging.
The app does not load it by default. Open with `?debugRef=1` to enable the red
reference overlay:

```txt
http://127.0.0.1:5174/smpl_web_viewer/?debugRef=1
```
