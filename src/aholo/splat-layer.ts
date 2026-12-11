// Aholo (@manycore/aholo-viewer), the splat renderer, under the three.js overlay canvas.
//
// Gausswalk keeps its three.js scene, camera and controls. The splat is drawn by Aholo into its
// own canvas, which sits under the three.js canvas; the three.js canvas is transparent and draws
// only the overlays (POI labels, room outlines, the route, the mesh).
// Every frame the three.js camera is copied into Aholo's camera, so both canvases use the same
// pose and projection. Only public exports of the package are used.
//
// Frames: the splat file is in SfM world; it is placed in viewer space (three.js, y up, floor
// y = 0, camera heights) with `viewer_from_world` (row-major 4x4, a similarity).
//
// Depth: the overlays are drawn on top of the splat, without a depth test against it. The
// mesh view hides the splat inside its wave (see `setFade`), so it is not occluded either way.
// When a scene opens, `setIntro` does the opposite: the splat shows only inside a growing sphere
// around the camera, with a glowing edge (src/meshview/intro.ts).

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
  createViewerContext,
  setViewerConfig,
  type Splat,
  type Viewer as AholoViewer,
} from "@manycore/aholo-viewer";
import type { LoadProgress } from "../viewer";

export interface AholoOptions {
  /** Aholo's static TAA (accumulates while the camera is still). Off by default, as in Aholo's examples. */
  taa: boolean;
  /** Runtime layout: "compressed" (f32 centres; Aholo's Quality First), "super" (SuperCompressed) or "sog". */
  pack: "compressed" | "super" | "sog";
  /** Highest SH degree kept (0-3). */
  shDegree: number;
  /** Pack with high precision (f32 covariance; Quality First) instead of the compact layout. */
  highPrecision: boolean;
  /** Repack the rendering textures in sorted order (Aholo's Viewer default). */
  repack: boolean;
  /** Free the GPU source textures after packing (a CPU copy re-uploads them for a repack). */
  autoFree: boolean;
  /** Clear colour (the page background). */
  background: number;
}

/**
 * Options from the page URL, for measurements: `taa=1`, `pack=super|sog`, `sh=0..3`, `hp=0|1`,
 * `repack=0|1`, `autofree=0|1`. Missing ones take the defaults below.
 */
export function aholoOptionsFromUrl(search: string, background: number): AholoOptions {
  const params = new URLSearchParams(search);
  const flag = (name: string, fallback: boolean) => (params.has(name) ? params.get(name) === "1" : fallback);
  const pack = params.get("pack");
  const sh = Number(params.get("sh") ?? DEFAULTS.shDegree);
  return {
    taa: flag("taa", DEFAULTS.taa),
    pack: pack === "sog" || pack === "super" || pack === "compressed" ? pack : DEFAULTS.pack,
    shDegree: Number.isInteger(sh) && sh >= 0 && sh <= 3 ? sh : DEFAULTS.shDegree,
    highPrecision: flag("hp", DEFAULTS.highPrecision),
    repack: flag("repack", DEFAULTS.repack),
    autoFree: flag("autofree", DEFAULTS.autoFree),
    background,
  };
}

/**
 * The settings the page uses, chosen by measurement on New Home (outputs/spacegen/r2/site_aholo/
 * REPORT.md, 30 Nov): freeing the source textures after packing and not repacking in sorted order
 * draw exactly the same pixels and frame rate with 30 % less GPU memory (742 -> 522 MiB). Lower
 * packing precision, SuperCompressed or SOG layouts and fewer SH bands save more but lose 0.8 to
 * 4.3 dB against the held-out photos, so they stay off.
 */
const DEFAULTS: Omit<AholoOptions, "background"> = {
  taa: false,
  pack: "compressed",
  shDegree: 3,
  highPrecision: true,
  repack: false,
  autoFree: true,
};

/**
 * Chunk LOD (`loadLod`): the scene split into blocks, each at several levels, written by
 * `splat-transform lod:auto-chunk` (tools/build_lod.sh). Aholo keeps the coarse levels loaded
 * and streams finer blocks by their size on screen, within `maxBudget` splats; blocks outside
 * the view are culled and idle ones freed.
 */
export interface LodOptions {
  /** Most splats drawn at once (the phone's budget). */
  maxBudget: number;
  /** Finest level used while the camera moves (0 = finest); finer blocks load when it stops. */
  movingMinLevel: number;
  /** Unload blocks outside the view (saves memory; turning around reloads them). */
  frustumCulling: boolean;
}

/** One streamed block file, for the page's log and tests (`gausswalk.viewer.aholo.lodLog`). */
export interface LodLoad {
  url: string;
  bytes: number;
  ms: number;
}

type LodSplat = InstanceType<typeof SplatUtils.LodSplat>;
type LodMeta = ConstructorParameters<typeof SplatUtils.LodSplat>[0];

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
  private lod: LodSplat | null = null;
  /** Block files streamed so far (chunk LOD only). */
  readonly lodLog: LodLoad[] = [];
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
  // The opening wave, with the mesh view's glow (src/meshview/reveal.ts): inside, opacity x
  // (1 - smoothstep(r - w, r + w, d)); at the edge g = exp(-(d - r)^2 / (2 sigma^2)) adds
  // glow x g x 1.5 to the colour and keeps splats just outside the edge at opacity x 2g.
  private readonly intro = new SplatModifier(
    "GausswalkIntro",
    { centre: new Vector3(0, 0, 0), radius: 0, edge: 0.3, sigma: 0.15, glow: new Vector3(0.43, 0.91, 0.85) },
    (input, uniform, language) => ({
      content:
        language === "glsl"
          ? `{ float introD = distance(${input.splat}.center, ${uniform.centre});
               float introK = 1.0 - smoothstep(${uniform.radius} - ${uniform.edge}, ${uniform.radius} + ${uniform.edge}, introD);
               float introG = exp(-pow(introD - ${uniform.radius}, 2.0) / (2.0 * ${uniform.sigma} * ${uniform.sigma}));
               ${input.splat}.color = vec4(${input.splat}.color.rgb + ${uniform.glow} * introG * 1.5, ${input.splat}.color.a * max(introK, clamp(introG * 2.0, 0.0, 1.0))); }`
          : `{ let introD = distance(${input.splat}.center, ${uniform.centre});
               let introK = 1.0 - smoothstep(${uniform.radius} - ${uniform.edge}, ${uniform.radius} + ${uniform.edge}, introD);
               let introG = exp(-pow(introD - ${uniform.radius}, 2.0) / (2.0 * ${uniform.sigma} * ${uniform.sigma}));
               ${input.splat}.color = vec4<f32>(${input.splat}.color.rgb + ${uniform.glow} * introG * 1.5, ${input.splat}.color.a * max(introK, clamp(introG * 2.0, 0.0, 1.0))); }`,
    }),
  );
  private introOn = false;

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
          // Aholo's "Quality First" preset (docs: 3dgs-preset-config) unless the options say otherwise.
          pack: { highPrecisionEnabled: options.highPrecision, precalculateEnabled: options.shDegree > 0, cameraRelativeEnabled: false, repackEnabled: options.repack },
          raster: { detailCullingThreshold: 1, detailCullingAlphaEnabled: false, maxStdDev: Math.sqrt(8) },
          sort: { minIntervalMs: 0 },
          composite: { enabled: false, highPrecisionEnabled: false },
        },
        TAA: { enabled: options.taa },
      },
    });
  }

  /** Aholo's own memory accounting and the options in use (for the browser measurements). */
  memoryInfo(): { memory: object; options: AholoOptions } {
    return { memory: { ...this.viewer.getMemoryInfo() }, options: this.options };
  }

  /** Name of the graphics backend Aholo chose (WEBGL2_JS, WEBGPU_WASM, ...). */
  get backend(): string {
    return String(this.viewer.rendererBackend);
  }

  get loaded(): boolean {
    return this.splat !== null || this.lod !== null;
  }

  /**
   * Stream a chunk LOD bundle (`lod-meta.json` and its block files), placed with
   * `viewerFromWorld` (row-major 4x4). Resolves when the first always-loaded coarse file is in,
   * so the whole scene shows at once; finer blocks keep streaming as the camera moves.
   */
  async loadLod(metaUrl: string, viewerFromWorld: number[], options: LodOptions, onProgress: (p: LoadProgress) => void): Promise<void> {
    const token = ++this.loadToken;
    this.unload();

    const response = await fetch(metaUrl);
    if (!response.ok) throw new Error(`LOD metadata download failed: ${response.status} ${metaUrl}`);
    const meta = (await response.json()) as LodMeta;
    if (token !== this.loadToken) return;
    const base = new URL(metaUrl, location.href);
    meta.files = meta.files.map((file) => new URL(file, base).href);

    // Each block file is fetched and parsed here, so the page can count and log what streams.
    const permanent = new Set(meta.permanentFiles.map((index) => meta.files[index]));
    let firstBlocks!: () => void;
    const coarseReady = new Promise<void>((resolve) => (firstBlocks = resolve));
    const { SplatFileType, SplatPackType } = SplatLoader;
    const loadResource = async (url: string, signal?: AbortSignal) => {
      const started = performance.now();
      const file = await fetch(url, { signal });
      if (!file.ok || !file.body) throw new Error(`block download failed: ${file.status} ${url}`);
      const bytes = Number(file.headers.get("Content-Length") ?? 0);
      const data = await SplatLoader.parseSplatData(SplatFileType.ESZ, { stream: file.body, contentLength: bytes }, SplatPackType.Compressed, {
        maxShDegree: this.options.shDegree,
        stream: false,
      });
      this.lodLog.push({ url, bytes, ms: Math.round(performance.now() - started) });
      // The coarsest level covers the whole scene in one file: the scene can show once one of
      // the always-loaded files is in (Aholo asks for the next one when it needs it).
      if (permanent.has(url)) {
        onProgress({ phase: "download", loaded: 1, total: 1 });
        firstBlocks();
      }
      return data;
    };

    const lod = new SplatUtils.LodSplat(
      meta,
      { maxBudget: options.maxBudget, movingMinLevel: options.movingMinLevel, frustumCullingEnabled: options.frustumCulling },
      createViewerContext(this.viewer),
      loadResource,
    );
    const matrix = new THREE.Matrix4().fromArray(viewerFromWorld).transpose();
    const position = new THREE.Vector3();
    const quaternion = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    matrix.decompose(position, quaternion, scale);
    lod.container.position.set(position.x, position.y, position.z);
    lod.container.quaternion.set(quaternion.x, quaternion.y, quaternion.z, quaternion.w);
    lod.container.scale.set(scale.x, scale.y, scale.z);
    lod.container.updateMatrixWorld(true);

    this.placement = { worldFromViewer: matrix.clone().invert(), unitsPerViewerUnit: 1 / Math.abs(scale.x) };
    this.lod = lod;
    this.viewer.getScene().add(lod.container);
    lod.start();
    await coarseReady;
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
    const pack = { sog: SplatPackType.Sog, super: SplatPackType.SuperCompressed, compressed: SplatPackType.Compressed }[this.options.pack];
    const data = await SplatLoader.parseSplatData(SplatFileType.SOG, { stream: counted, contentLength: total }, pack, { maxShDegree: this.options.shDegree });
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
    // Free the GPU source textures after packing, or keep them for the mesh view's fade rule,
    // which repacks the splat (with them freed, the CPU copy kept by createSplat is uploaded again).
    splat.autoFreeResourceOnGpuPacked = this.options.autoFree;

    this.placement = { worldFromViewer: matrix.clone().invert(), unitsPerViewerUnit: 1 / Math.abs(scale.x) };
    this.splat = splat;
    this.viewer.getScene().add(splat);
  }

  /** False while the whole splat is hidden (the mesh view covers the scene). */
  get visible(): boolean {
    return this.lod ? this.lod.container.visible : (this.splat?.visible ?? false);
  }

  /** Show or hide the whole splat. */
  setVisible(visible: boolean): void {
    if (this.lod) this.lod.container.visible = visible;
    if (this.splat) this.splat.visible = visible;
  }

  /**
   * Fade the splat around a point (viewer space): opacity x smoothstep(r - w, r + w, d). Pass null
   * to remove the rule. Each change repacks the splat on the GPU.
   */
  setFade(fade: { centre: THREE.Vector3; radius: number; edge: number } | null): void {
    // Single-file splats only (the mesh view, a site check); see setIntro for chunk LOD.
    const splat = this.splat;
    if (!splat || !this.placement) return;
    if (!fade) {
      const was = this.fadeOn;
      this.fadeOn = false;
      if (was) this.applyModifiers();
      return;
    }
    const centre = fade.centre.clone().applyMatrix4(this.placement.worldFromViewer);
    const k = this.placement.unitsPerViewerUnit;
    this.fade.update({ centre: new Vector3(centre.x, centre.y, centre.z), radius: fade.radius * k, edge: fade.edge * k });
    if (!this.fadeOn) {
      this.fadeOn = true;
      this.applyModifiers();
    }
    this.splat?.updateVersion();
  }

  /**
   * The opening wave (viewer space): show the splat only within `radius` of `centre`, with a
   * glowing edge of width `sigma`. Pass null to remove the rule once the wave covers the scene.
   */
  setIntro(intro: { centre: THREE.Vector3; radius: number; edge: number; sigma: number; glow: THREE.Color } | null): void {
    // Not with chunk LOD: blocks that stream in later keep the wave's radius from when they were
    // made, so far blocks stayed hidden behind it. The coarse scene simply appears instead.
    const splat = this.splat;
    if (!splat || !this.placement) return;
    if (!intro) {
      const was = this.introOn;
      this.introOn = false;
      if (was) this.applyModifiers();
      return;
    }
    const centre = intro.centre.clone().applyMatrix4(this.placement.worldFromViewer);
    const k = this.placement.unitsPerViewerUnit;
    const { r, g, b } = intro.glow;
    this.intro.update({
      centre: new Vector3(centre.x, centre.y, centre.z),
      radius: intro.radius * k,
      edge: intro.edge * k,
      sigma: intro.sigma * k,
      glow: new Vector3(r, g, b),
    });
    if (!this.introOn) {
      this.introOn = true;
      this.applyModifiers();
    }
    this.splat?.updateVersion();
  }

  private applyModifiers(): void {
    const modifiers = [...(this.introOn ? [this.intro] : []), ...(this.fadeOn ? [this.fade] : [])];
    this.splat?.setModifiers(modifiers);
    this.lod?.setModifiers(modifiers);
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
    // Chunk LOD: publish the view, so the blocks it needs are chosen and streamed.
    this.lod?.tick(c);
    this.viewer.render();
  }

  /** The current Aholo canvas, read just in time (Aholo may replace it). */
  currentCanvas(): HTMLCanvasElement | null {
    return this.container.querySelector("canvas");
  }

  private unload(): void {
    const lod = this.lod;
    if (lod) {
      this.viewer.getScene().remove(lod.container);
      lod.destroy();
      this.lod = null;
      this.lodLog.length = 0;
      this.placement = null;
      this.fadeOn = false;
      this.introOn = false;
    }
    const splat = this.splat;
    if (!splat) return;
    this.viewer.getScene().remove(splat);
    splat.destroy();
    this.splat = null;
    this.placement = null;
    this.fadeOn = false;
    this.introOn = false;
  }
}
