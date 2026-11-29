// Aholo (@manycore/aholo-viewer) as the splat renderer, under the three.js overlay canvas.
//
// Gausswalk keeps its three.js scene, camera and controls. With `?renderer=aholo` the splat is
// drawn by Aholo into its own canvas, which sits under the three.js canvas; the three.js canvas
// is transparent and draws only the overlays (POI labels, room outlines, the route, the mesh).
// Every frame the three.js camera is copied into Aholo's camera, so both canvases use the same
// pose and projection. Only public exports of the package are used.
//
// Frames: the splat file is in SfM world; it is placed in viewer space (three.js, y up, floor
// y = 0, camera heights) with `viewer_from_world` (row-major 4x4, a similarity), as in Spark.
//
// Depth: the overlays are drawn on top of the splat. In the Spark path every overlay except the
// mesh is drawn without a depth test too, so labels, outlines and the route look the same. The
// mesh view hides the splat inside its wave (see `setFade`), so it is not occluded either way.

import * as THREE from "three";
import {
  BackgroundMode,
  Color,
  PerspectiveCamera,
  SplatLoader,
  SplatModifier,
  SplatUtils,
  Vector3,
  createViewer,
  setViewerConfig,
  type Splat,
  type Viewer as AholoViewer,
} from "@manycore/aholo-viewer";
import type { LoadProgress } from "../viewer";

export interface AholoOptions {
  /** Aholo's static TAA (accumulates while the camera is still). Off by default, as in Aholo's examples. */
  taa: boolean;
  /** Runtime layout: "compressed" (f32 centres, SH 3; Aholo's Quality First) or "sog". */
  pack: "compressed" | "sog";
  /** Clear colour (same as the Spark path). */
  background: number;
}

/** Options from the page URL: `?renderer=aholo&taa=1&pack=sog`. */
export function aholoOptionsFromUrl(search: string, background: number): AholoOptions {
  const params = new URLSearchParams(search);
  return {
    taa: params.get("taa") === "1",
    pack: params.get("pack") === "sog" ? "sog" : "compressed",
    background,
  };
}

/** The splat's own uniform scale and the inverse of its placement, for the fade rule. */
interface Placement {
  worldFromViewer: THREE.Matrix4;
  unitsPerViewerUnit: number;
}

export class AholoSplatLayer {
  readonly container: HTMLDivElement;
  private readonly viewer: AholoViewer;
  private readonly camera = new PerspectiveCamera(70, 1, 0.02, 400);
  private splat: Splat | null = null;
  private placement: Placement | null = null;
  private loadToken = 0;
  private readonly fade = new SplatModifier(
    "GausswalkReveal",
    { centre: new Vector3(0, 0, 0), radius: 0, edge: 0.3 },
    (input, uniform, language) => ({
      // Splat opacity x smoothstep(r - w, r + w, d), d = distance of the splat centre from the
      // wave centre, both in the splat file's own frame (the rule runs before placement).
      content:
        language === "glsl"
          ? `{ float revealD = distance(${input.splat}.center, ${uniform.centre});
               ${input.splat}.color.a *= smoothstep(${uniform.radius} - ${uniform.edge}, ${uniform.radius} + ${uniform.edge}, revealD); }`
          : `{ let revealD = distance(${input.splat}.center, ${uniform.centre});
               ${input.splat}.color.a *= smoothstep(${uniform.radius} - ${uniform.edge}, ${uniform.radius} + ${uniform.edge}, revealD); }`,
    }),
  );
  private fadeOn = false;

  constructor(
    host: HTMLElement,
    private readonly options: AholoOptions,
  ) {
    // Aholo owns this element's canvas; Gausswalk listens on its own (three.js) canvas on top.
    this.container = document.createElement("div");
    this.container.className = "aholo-layer";
    Object.assign(this.container.style, { position: "absolute", inset: "0", pointerEvents: "none" });
    host.prepend(this.container);

    this.viewer = createViewer("gausswalk-aholo", this.container, { antialiasing: false });
    this.viewer.setCamera(this.camera);
    const bg = new THREE.Color(options.background);
    setViewerConfig(this.viewer, {
      pixelRatio: Math.min(window.devicePixelRatio, 1.5) / window.devicePixelRatio,
      pipeline: {
        Background: {
          background: { active: BackgroundMode.BasicBackground, basic: { color: new Color(bg.r, bg.g, bg.b) } },
          ground: { enabled: false },
        },
        Splatting: {
          enabled: true,
          // Aholo's "Quality First" preset (docs: 3dgs-preset-config), with repacking as in its Viewer.
          pack: { highPrecisionEnabled: true, precalculateEnabled: true, cameraRelativeEnabled: false, repackEnabled: true },
          raster: { detailCullingThreshold: 1, detailCullingAlphaEnabled: false, maxStdDev: Math.sqrt(8) },
          sort: { minIntervalMs: 0 },
          composite: { enabled: false, highPrecisionEnabled: false },
        },
        TAA: { enabled: options.taa },
      },
    });
  }

  /** Name of the graphics backend Aholo chose (WEBGL2_JS, WEBGPU_WASM, ...). */
  get backend(): string {
    return String(this.viewer.rendererBackend);
  }

  get loaded(): boolean {
    return this.splat !== null;
  }

  /**
   * Download and show a splat file (SOG), placed with `viewerFromWorld` (row-major 4x4). A newer
   * call cancels an older one. Progress reports the bytes read from the network.
   */
  async load(url: string, viewerFromWorld: number[], onProgress: (p: LoadProgress) => void): Promise<void> {
    const token = ++this.loadToken;
    this.unload();

    const response = await fetch(url);
    if (!response.ok || !response.body) throw new Error(`splat download failed: ${response.status} ${url}`);
    const total = Number(response.headers.get("Content-Length") ?? 0);
    let loaded = 0;
    const counted = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          loaded += chunk.byteLength;
          if (token === this.loadToken) onProgress({ phase: loaded >= total && total > 0 ? "decode" : "download", loaded, total });
          controller.enqueue(chunk);
        },
      }),
    );

    const { SplatFileType, SplatPackType } = SplatLoader;
    const pack = this.options.pack === "sog" ? SplatPackType.Sog : SplatPackType.Compressed;
    const data = await SplatLoader.parseSplatData(SplatFileType.SOG, { stream: counted, contentLength: total }, pack, { maxShDegree: 3 });
    if (token !== this.loadToken) return;
    const splat = await SplatUtils.createSplat(data);
    if (token !== this.loadToken) {
      splat.destroy();
      return;
    }

    // Place it: viewer_from_world is rotation x uniform scale + translation.
    const matrix = new THREE.Matrix4().fromArray(viewerFromWorld).transpose();
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    matrix.decompose(position, quaternion, scale);
    splat.position.set(position.x, position.y, position.z);
    splat.quaternion.set(quaternion.x, quaternion.y, quaternion.z, quaternion.w);
    splat.scale.set(scale.x, scale.y, scale.z);
    splat.updateMatrixWorld(true);
    // Keep the source textures: the mesh view's fade rule repacks the splat when it changes.
    splat.autoFreeResourceOnGpuPacked = false;

    this.placement = { worldFromViewer: matrix.clone().invert(), unitsPerViewerUnit: 1 / Math.abs(scale.x) };
    this.splat = splat;
    this.viewer.getScene().add(splat);
  }

  /** Show or hide the whole splat. */
  setVisible(visible: boolean): void {
    if (this.splat) this.splat.visible = visible;
  }

  /**
   * Fade the splat around a point (viewer space): opacity x smoothstep(r - w, r + w, d). Pass null
   * to remove the rule. Each change repacks the splat on the GPU.
   */
  setFade(fade: { centre: THREE.Vector3; radius: number; edge: number } | null): void {
    const splat = this.splat;
    if (!splat || !this.placement) return;
    if (!fade) {
      if (this.fadeOn) splat.setModifiers([]);
      this.fadeOn = false;
      return;
    }
    const centre = fade.centre.clone().applyMatrix4(this.placement.worldFromViewer);
    const k = this.placement.unitsPerViewerUnit;
    this.fade.update({ centre: new Vector3(centre.x, centre.y, centre.z), radius: fade.radius * k, edge: fade.edge * k });
    if (!this.fadeOn) splat.setModifiers([this.fade]);
    this.fadeOn = true;
    splat.updateVersion();
  }

  /** Size of the drawing area, CSS pixels. */
  resize(): void {
    this.viewer.resize();
  }

  /** Draw one frame from the three.js camera's pose and projection. */
  render(camera: THREE.PerspectiveCamera): void {
    const c = this.camera;
    c.position.set(camera.position.x, camera.position.y, camera.position.z);
    c.quaternion.set(camera.quaternion.x, camera.quaternion.y, camera.quaternion.z, camera.quaternion.w);
    if (c.fov !== camera.fov || c.aspect !== camera.aspect || c.near !== camera.near || c.far !== camera.far) {
      c.fov = camera.fov;
      c.aspect = camera.aspect;
      c.near = camera.near;
      c.far = camera.far;
      c.updateProjectionMatrix();
    }
    c.updateMatrixWorld(true);
    this.viewer.render();
  }

  /** The current Aholo canvas, read just in time (Aholo may replace it). */
  currentCanvas(): HTMLCanvasElement | null {
    return this.container.querySelector("canvas");
  }

  private unload(): void {
    const splat = this.splat;
    if (!splat) return;
    this.viewer.getScene().remove(splat);
    splat.destroy();
    this.splat = null;
    this.placement = null;
    this.fadeOn = false;
  }
}
