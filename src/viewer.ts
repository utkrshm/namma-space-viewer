// three.js + Spark renderer that shows one splat scene at a time.
//
// The splat renderer is Spark by default. `?renderer=aholo` draws the splat with Aholo instead
// (src/aholo/splat-layer.ts): Aholo's canvas sits under a transparent three.js canvas that draws
// the overlays (labels, outlines, route, mesh), with the same camera. The rest of the page is the
// same with either renderer.

import * as THREE from "three";
import { SparkRenderer, SplatMesh } from "@sparkjsdev/spark";
import type { AholoSplatLayer } from "./aholo/splat-layer";

export interface LoadProgress {
  phase: "download" | "decode";
  loaded: number;
  total: number;
}

export type SplatRendererKind = "spark" | "aholo";

/** The splat renderer named in the page URL (`?renderer=aholo`), Spark otherwise. */
export function rendererFromUrl(search = location.search): SplatRendererKind {
  return new URLSearchParams(search).get("renderer") === "aholo" ? "aholo" : "spark";
}

const BACKGROUND = 0x07080a;

export class Viewer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(70, 1, 0.02, 400);
  private readonly spark: SparkRenderer | null = null;
  /** The Aholo splat layer when `kind` is "aholo" (null until its module has loaded). */
  aholo: AholoSplatLayer | null = null;
  private readonly aholoReady: Promise<AholoSplatLayer> | null = null;
  private mesh: SplatMesh | null = null;
  /** Triangles (viewer space) that `pick` uses when the splat cannot be ray-cast (Aholo). */
  private pickMesh: THREE.Mesh | null = null;
  private loadToken = 0;
  private frameListeners: ((deltaTime: number) => void)[] = [];
  private lastTime = performance.now();
  private fpsFrames = 0;
  private fpsStart = performance.now();
  fps = 0;

  constructor(
    private readonly container: HTMLElement,
    readonly kind: SplatRendererKind = "spark",
  ) {
    const overlayOnly = kind === "aholo";
    this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: "high-performance", alpha: overlayOnly });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.renderer.setClearColor(BACKGROUND, overlayOnly ? 0 : 1);
    container.prepend(this.renderer.domElement);

    if (overlayOnly) {
      // The Aholo layer is prepended after the three.js canvas, so it lies under it.
      this.aholoReady = import("./aholo/splat-layer").then(({ AholoSplatLayer, aholoOptionsFromUrl }) => {
        this.aholo = new AholoSplatLayer(container, aholoOptionsFromUrl(location.search, BACKGROUND));
        this.resize();
        return this.aholo;
      });
    } else {
      this.spark = new SparkRenderer({ renderer: this.renderer });
      this.scene.add(this.spark);
    }
    this.scene.add(this.camera);

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    this.renderer.setAnimationLoop(() => this.frame());
  }

  /** The loaded Spark splat, or null while loading (always null with Aholo). */
  get splat(): SplatMesh | null {
    return this.mesh;
  }

  get canvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  onFrame(listener: (deltaTime: number) => void): void {
    this.frameListeners.push(listener);
  }

  /**
   * Load a splat and place it with `viewerFromWorld` (row-major 4×4). The previous scene is
   * removed and its GPU memory freed first, so only one large splat is resident at a time.
   * A newer call cancels an older one that is still loading.
   */
  async load(url: string, viewerFromWorld: number[], onProgress: (p: LoadProgress) => void): Promise<void> {
    const token = ++this.loadToken;
    this.unload();
    if (this.aholoReady) {
      const aholo = await this.aholoReady;
      if (token !== this.loadToken) return;
      await aholo.load(url, viewerFromWorld, (progress) => token === this.loadToken && onProgress(progress));
      return;
    }

    const mesh = new SplatMesh({
      url,
      onProgress: (event: ProgressEvent) => {
        if (token !== this.loadToken) return;
        const done = event.lengthComputable && event.loaded >= event.total;
        onProgress({ phase: done ? "decode" : "download", loaded: event.loaded, total: event.total });
      },
    });
    mesh.matrixAutoUpdate = false;
    mesh.matrix.set(...(viewerFromWorld as Parameters<THREE.Matrix4["set"]>));
    mesh.matrixWorldNeedsUpdate = true;

    await mesh.initialized;
    if (token !== this.loadToken) {
      mesh.dispose();
      return;
    }

    this.mesh = mesh;
    this.scene.add(mesh);
  }

  /**
   * The point of the splat under a screen position (viewer space), or null. With Spark it uses
   * Spark's own raycast against the splats' ellipsoids, so it hits what is drawn, not a depth
   * buffer. With Aholo (no public splat ray cast) it hits the scene's mesh (`setPickTriangles`).
   */
  pick(clientX: number, clientY: number): THREE.Vector3 | null {
    const target = this.mesh ?? this.pickMesh;
    if (target === null) return null;
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -(((clientY - rect.top) / rect.height) * 2 - 1));
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(ndc, this.camera);
    const hit = raycaster.intersectObject(target, false)[0];
    return hit ? hit.point.clone() : null;
  }

  /** The scene's mesh triangles (viewer space, x, y, z per vertex) for `pick` with Aholo. */
  setPickTriangles(triangles: Float32Array | null): void {
    this.pickMesh?.geometry.dispose();
    this.pickMesh = null;
    if (!triangles || this.kind !== "aholo") return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(triangles, 3));
    geometry.computeBoundingSphere();
    this.pickMesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  }

  /**
   * A square JPEG (data URL) of the current view around a screen point, `size` CSS pixels wide,
   * scaled to at most 256 px. The scene is rendered once more first, so the drawing buffer holds
   * this frame (the canvas is not created with preserveDrawingBuffer).
   */
  snapshot(clientX: number, clientY: number, size: number): string {
    this.aholo?.render(this.camera);
    this.renderer.render(this.scene, this.camera);
    const canvas = this.canvas;
    const rect = canvas.getBoundingClientRect();
    const scale = canvas.width / rect.width;
    const side = Math.min(size * scale, canvas.width, canvas.height);
    const x = THREE.MathUtils.clamp((clientX - rect.left) * scale - side / 2, 0, canvas.width - side);
    const y = THREE.MathUtils.clamp((clientY - rect.top) * scale - side / 2, 0, canvas.height - side);

    const out = document.createElement("canvas");
    out.width = out.height = Math.min(256, Math.round(side));
    const context = out.getContext("2d")!;
    // With Aholo the splat is in its own canvas under the overlay: draw it first.
    const under = this.aholo?.currentCanvas();
    if (under) {
      const k = under.width / canvas.width;
      context.drawImage(under, x * k, y * k, side * k, side * k, 0, 0, out.width, out.height);
    }
    context.drawImage(canvas, x, y, side, side, 0, 0, out.width, out.height);
    return out.toDataURL("image/jpeg", 0.85);
  }

  private unload(): void {
    // The Aholo layer frees its previous splat itself when it loads the next one.
    if (this.mesh === null) return;
    this.scene.remove(this.mesh);
    this.mesh.dispose();
    this.mesh = null;
  }

  private resize(): void {
    const { clientWidth: width, clientHeight: height } = this.container;
    if (width === 0 || height === 0) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.aholo?.resize();
  }

  private frame(): void {
    const now = performance.now();
    const deltaTime = Math.min((now - this.lastTime) / 1000, 0.1);
    this.lastTime = now;

    this.fpsFrames += 1;
    if (now - this.fpsStart > 500) {
      this.fps = (this.fpsFrames * 1000) / (now - this.fpsStart);
      this.fpsFrames = 0;
      this.fpsStart = now;
    }

    for (const listener of this.frameListeners) listener(deltaTime);
    this.aholo?.render(this.camera);
    this.renderer.render(this.scene, this.camera);
  }
}
