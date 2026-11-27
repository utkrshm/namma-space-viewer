// three.js + Spark renderer that shows one splat scene at a time.

import * as THREE from "three";
import { SparkRenderer, SplatMesh } from "@sparkjsdev/spark";

export interface LoadProgress {
  phase: "download" | "decode";
  loaded: number;
  total: number;
}

export class Viewer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(70, 1, 0.02, 400);
  private readonly spark: SparkRenderer;
  private mesh: SplatMesh | null = null;
  private loadToken = 0;
  private frameListeners: ((deltaTime: number) => void)[] = [];
  private lastTime = performance.now();
  private fpsFrames = 0;
  private fpsStart = performance.now();
  fps = 0;

  constructor(private readonly container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.renderer.setClearColor(0x07080a, 1);
    container.prepend(this.renderer.domElement);

    this.spark = new SparkRenderer({ renderer: this.renderer });
    this.scene.add(this.spark);
    this.scene.add(this.camera);

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    this.renderer.setAnimationLoop(() => this.frame());
  }

  /** The loaded splat, or null while loading. */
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
   * The point of the splat under a screen position (viewer space), or null. It uses Spark's
   * own raycast against the splats' ellipsoids, so it hits what is drawn, not a depth buffer.
   */
  pick(clientX: number, clientY: number): THREE.Vector3 | null {
    if (this.mesh === null) return null;
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -(((clientY - rect.top) / rect.height) * 2 - 1));
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(ndc, this.camera);
    const hit = raycaster.intersectObject(this.mesh, false)[0];
    return hit ? hit.point.clone() : null;
  }

  /**
   * A square JPEG (data URL) of the current view around a screen point, `size` CSS pixels wide,
   * scaled to at most 256 px. The scene is rendered once more first, so the drawing buffer holds
   * this frame (the canvas is not created with preserveDrawingBuffer).
   */
  snapshot(clientX: number, clientY: number, size: number): string {
    this.renderer.render(this.scene, this.camera);
    const canvas = this.canvas;
    const rect = canvas.getBoundingClientRect();
    const scale = canvas.width / rect.width;
    const side = Math.min(size * scale, canvas.width, canvas.height);
    const x = THREE.MathUtils.clamp((clientX - rect.left) * scale - side / 2, 0, canvas.width - side);
    const y = THREE.MathUtils.clamp((clientY - rect.top) * scale - side / 2, 0, canvas.height - side);

    const out = document.createElement("canvas");
    out.width = out.height = Math.min(256, Math.round(side));
    out.getContext("2d")!.drawImage(canvas, x, y, side, side, 0, 0, out.width, out.height);
    return out.toDataURL("image/jpeg", 0.85);
  }

  private unload(): void {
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
    this.renderer.render(this.scene, this.camera);
  }
}
