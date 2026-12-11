// The viewer: one splat scene at a time. Aholo draws the splat (src/aholo/splat-layer.ts) into
// its own canvas, which sits under a transparent three.js canvas that draws the overlays
// (labels, outlines, route, mesh) with the same camera.

import * as THREE from "three";
import { AholoSplatLayer, aholoOptionsFromUrl, type LodOptions } from "./aholo/splat-layer";

export interface LoadProgress {
  phase: "download" | "decode";
  loaded: number;
  total: number;
}

const BACKGROUND = 0x07080a;

export class Viewer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(70, 1, 0.02, 400);
  /** The splat renderer, under the three.js canvas. */
  readonly aholo: AholoSplatLayer;
  /** Triangles (viewer space) that `pick` uses: Aholo has no public splat ray cast. */
  private pickMesh: THREE.Mesh | null = null;
  private loadToken = 0;
  private frameListeners: ((deltaTime: number) => void)[] = [];
  private lastTime = performance.now();
  private fpsFrames = 0;
  private fpsStart = performance.now();
  fps = 0;

  constructor(private readonly container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: "high-performance", alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.renderer.setClearColor(BACKGROUND, 0);
    container.prepend(this.renderer.domElement);
    // The Aholo layer is prepended after the three.js canvas, so it lies under it.
    this.aholo = new AholoSplatLayer(container, aholoOptionsFromUrl(location.search, BACKGROUND));
    this.scene.add(this.camera);

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    this.renderer.setAnimationLoop(() => this.frame());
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
    // The Aholo layer frees the previous splat itself when it loads the next one.
    const token = ++this.loadToken;
    await this.aholo.load(url, viewerFromWorld, (progress) => token === this.loadToken && onProgress(progress));
  }

  /** Stream a chunk LOD bundle instead of one file (the app; see AholoSplatLayer.loadLod). */
  async loadLod(metaUrl: string, viewerFromWorld: number[], options: LodOptions, onProgress: (p: LoadProgress) => void): Promise<void> {
    const token = ++this.loadToken;
    await this.aholo.loadLod(metaUrl, viewerFromWorld, options, (progress) => token === this.loadToken && onProgress(progress));
  }

  /**
   * The point of the scene under a screen position (viewer space), or null. Aholo has no public
   * splat ray cast, so it hits the scene's mesh (`setPickTriangles`).
   */
  pick(clientX: number, clientY: number): THREE.Vector3 | null {
    const target = this.pickMesh;
    if (target === null) return null;
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -(((clientY - rect.top) / rect.height) * 2 - 1));
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(ndc, this.camera);
    const hit = raycaster.intersectObject(target, false)[0];
    return hit ? hit.point.clone() : null;
  }

  /** The scene's mesh triangles (viewer space, x, y, z per vertex) for `pick`. */
  setPickTriangles(triangles: Float32Array | null): void {
    this.pickMesh?.geometry.dispose();
    this.pickMesh = null;
    if (!triangles) return;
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
    this.aholo.render(this.camera);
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
    // The splat is in Aholo's canvas under the overlay: draw it first.
    const under = this.aholo.currentCanvas();
    if (under) {
      const k = under.width / canvas.width;
      context.drawImage(under, x * k, y * k, side * k, side * k, 0, 0, out.width, out.height);
    }
    context.drawImage(canvas, x, y, side, side, 0, 0, out.width, out.height);
    return out.toDataURL("image/jpeg", 0.85);
  }

  private resize(): void {
    const { clientWidth: width, clientHeight: height } = this.container;
    if (width === 0 || height === 0) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.aholo.resize();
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
    this.aholo.render(this.camera);
    this.renderer.render(this.scene, this.camera);
  }
}
