# Namma Space · digital twin viewer

A web viewer for the Gaussian-splat digital twins built by the
[namma-space-iitb](../namma-space-iitb) pipeline (IIT Bombay Techfest '26). Each splat is
shown next to the phone video it was reconstructed from, so you can judge how faithful the
reconstruction is.

- **Follow capture:** the splat camera follows the solved pose of the frame the video is
  showing, with the capture's field of view and a portrait frame guide. Play, scrub or step
  pose by pose (`,` / `.`). **Compare** wipes the real video frame over the render.
- **Free fly:** `W A S D` to move, `Q` / `E` for down / up, drag to look, `Shift` for
  faster, mouse wheel to step forward or back. Any of these leaves Follow mode. `F`
  switches back.
- **Plan:** a top-down map of the splat with the capture path (dashed), the capture camera
  (amber) and you (teal, with your view cone). Click or drag on it to move there.
- **Scene picker:** loads one of the four scenes. The URL hash (`#vyas-room`) links
  straight to a scene.

| Scene | Splats | Splat download (SOG) | Source PLY | Video |
|---|---|---|---|---|
| Vyas Room | 1.50M | 20.9 MB | 372 MB | 2:24 |
| M-Block Room | 1.50M | 21 MB | 372 MB | 0:42 |
| New Home | 2.50M | 30 MB | 620 MB | 7:41 |
| Coorg BnB | 0.49M | 9.3 MB | 122 MB | 3:35 |

## Stack

- [Spark](https://sparkjs.dev) 2.3 (World Labs) on three.js. It uses WebGL2, which works
  in every current browser. WebGPU is not required.
- Splats are stored as PlayCanvas **SOG**, which keeps every spherical-harmonic band
  (view-dependent colour) at about 1/18 of the PLY size.
- Vite + TypeScript, with no UI framework.
- Hosting: **Cloudflare Pages** serves the site, **R2** stores the assets, and a Pages
  Function (`functions/assets/[[path]].ts`) serves R2 at `/assets/*` with Range support.
  No custom domain is needed.

```
tools/            offline asset builder (Python, uv); reads ../namma-space-iitb, never writes it
  scenes.toml     which run/PLY/cameras/video makes each scene
  build_scene.py  PLY → SOG, poses → viewer space, minimap, web video, meta.json
  check_video_sync.py  contact sheet: source frame vs web video at each pose time
  upload_r2.sh    build/assets → R2
functions/        Cloudflare Pages Function serving R2 at /assets/*
src/
  main.ts         page wiring: picker, loading, modes, video, HUD
  viewer.ts       three.js + Spark, one splat loaded at a time
  controls.ts     WASDQE + drag fly controls
  capture-track.ts  video time → interpolated capture camera
  minimap.ts      plan view, markers, click to move
  assets.ts       asset types and loaders (contract: docs/ASSETS.md)
```

## Build the scene assets

Needs `uv`, `node`, `ffmpeg`, and the `namma-space-iitb` checkout next to this repo.

```sh
npm install
uv sync
uv run python -m tools.build_scene                 # all scenes → build/assets/
uv run python -m tools.build_scene vyas-room       # one scene
uv run python -m tools.check_video_sync vyas-room  # → build/checks/vyas-room_video_sync.jpg
```

The PLY → SOG step takes about 4 minutes per scene on CPU and is skipped when
`scene.sog` already exists. Delete it to rebuild.

## Run locally

```sh
npm run dev          # http://localhost:5173, assets served from build/assets/
```

## Deploy (Cloudflare Pages + R2)

One-time setup:

```sh
npx wrangler login
npx wrangler r2 bucket create namma-space-scenes
npx wrangler pages project create namma-space-viewer --production-branch main
```

Then, and again whenever the assets change:

```sh
npm run assets:upload                # or: npm run assets:upload -- vyas-room
npm run build && npx wrangler pages deploy dist
```

In the Cloudflare dashboard, open **Pages → namma-space-viewer → Settings → Bindings**
and add an **R2 bucket** binding named `SCENES` pointing at `namma-space-scenes`. Local
`wrangler pages dev` reads it from `wrangler.toml`. To make the site private, add a
Cloudflare Access application on the `*.pages.dev` hostname with an email one-time-PIN
policy.

The site is then at `https://namma-space-viewer.pages.dev`. Connecting the GitHub repo
in Pages instead of `wrangler pages deploy` also works: use build command
`npm run build` and output directory `dist`.

## Notes

- Scenes have no metric scale. Lengths are in camera heights (about 1.5 m), so speeds
  feel the same in every scene and no distances are shown in metres.
- The capture video is the raw phone frame and the render uses the undistorted camera,
  so edges can differ by a few pixels in Compare mode.
- Measured on an Intel Iris Xe (integrated) laptop GPU: 50–100 fps at 1600×900 with
  1.5M splats.
