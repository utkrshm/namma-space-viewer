// Top-down plan of the scene with the viewer's own position and heading (the "self pointer")
// and a planned route (drawn by src/nav/minimap-layer.ts); no capture path, capture camera or
// room outlines. Click or drag on it to move there (Shift-click picks a "Walk to" destination).

import * as THREE from "three";
import type { SceneMeta } from "./assets";

const YOU_COLOR = "#6ee7d8";
const FOV_FILL = "rgba(110, 231, 216, 0.16)";
const PADDING = 10;

interface Plan {
  meta: SceneMeta["minimap"];
  image: HTMLImageElement;
}

/** Maps a viewer-space plan point (x, z) to canvas pixels (CSS px). */
export type PlanProjection = (x: number, z: number) => [number, number];

export class Minimap {
  onTeleport: (x: number, z: number) => void = () => {};
  /** Receives clicks in place of `onTeleport` while `picking` is true or Shift is held. */
  onPick: (x: number, z: number) => void = () => {};
  picking = false;
  /** Drawn over the plan image, under the self pointer (the route: src/nav/minimap-layer.ts). */
  overlays: ((ctx: CanvasRenderingContext2D, project: PlanProjection) => void)[] = [];

  private plan: Plan | null = null;
  private base: HTMLCanvasElement | null = null;
  private readonly context: CanvasRenderingContext2D;
  private scale = 1;
  private offsetX = 0;
  private offsetY = 0;
  private pressed = false;
  private sceneToken = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.context = canvas.getContext("2d")!;
    new ResizeObserver(() => this.layout()).observe(canvas);
    canvas.addEventListener("pointerdown", (event) => {
      this.pressed = true;
      canvas.setPointerCapture(event.pointerId);
      this.teleportTo(event);
    });
    canvas.addEventListener("pointermove", (event) => this.pressed && !this.picking && !event.shiftKey && this.teleportTo(event));
    canvas.addEventListener("pointerup", () => (this.pressed = false));
    canvas.addEventListener("pointercancel", () => (this.pressed = false));
  }

  /** The plan's canvas element. */
  get element(): HTMLCanvasElement {
    return this.canvas;
  }

  async setScene(meta: SceneMeta["minimap"], imageUrl: string): Promise<void> {
    const token = ++this.sceneToken;
    const image = new Image();
    image.src = imageUrl;
    await image.decode();
    if (token !== this.sceneToken) return;
    this.plan = { meta, image };
    this.canvas.style.aspectRatio = `${meta.width} / ${meta.height}`;
    this.layout();
  }

  clear(): void {
    this.sceneToken += 1;
    this.plan = null;
    this.base = null;
    this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  /** Redraw the self pointer for the viewer camera. */
  draw(camera: THREE.PerspectiveCamera): void {
    if (!this.plan || !this.base) return;
    const ctx = this.context;
    const dpr = this.canvas.width / Math.max(this.canvas.clientWidth, 1);

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(this.base, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (const overlay of this.overlays) overlay(ctx, (px, pz) => this.toCanvas(px, pz));

    const [x, y] = this.toCanvas(camera.position.x, camera.position.z);
    const angle = headingAngle(camera.quaternion);
    const halfFov = Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) * camera.aspect);
    const reach = 46;

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    const wedge = ctx.createRadialGradient(0, 0, 0, 0, 0, reach);
    wedge.addColorStop(0, FOV_FILL);
    wedge.addColorStop(1, "rgba(110, 231, 216, 0)");
    ctx.fillStyle = wedge;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, reach, -Math.PI / 2 - Math.min(halfFov, 1.3), -Math.PI / 2 + Math.min(halfFov, 1.3));
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = YOU_COLOR;
    ctx.strokeStyle = "#07080a";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, -9);
    ctx.lineTo(6, 6);
    ctx.lineTo(0, 3);
    ctx.lineTo(-6, 6);
    ctx.closePath();
    ctx.stroke();
    ctx.fill();
    ctx.restore();
  }

  private layout(): void {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (!this.plan || width === 0 || height === 0) return;

    const dpr = Math.min(window.devicePixelRatio, 2);
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);

    const { meta } = this.plan;
    const spanX = meta.x[1] - meta.x[0];
    const spanZ = meta.z[1] - meta.z[0];
    this.scale = Math.min((width - 2 * PADDING) / spanX, (height - 2 * PADDING) / spanZ);
    this.offsetX = (width - spanX * this.scale) / 2;
    this.offsetY = (height - spanZ * this.scale) / 2;
    this.base = this.renderBase(dpr);
  }

  /** The static layer: the plan image. */
  private renderBase(dpr: number): HTMLCanvasElement {
    const { meta, image } = this.plan!;
    const base = document.createElement("canvas");
    base.width = this.canvas.width;
    base.height = this.canvas.height;
    const ctx = base.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const [left, top] = this.toCanvas(meta.x[0], meta.z[0]);
    const [right, bottom] = this.toCanvas(meta.x[1], meta.z[1]);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, left, top, right - left, bottom - top);

    return base;
  }

  private toCanvas(x: number, z: number): [number, number] {
    const { meta } = this.plan!;
    return [this.offsetX + (x - meta.x[0]) * this.scale, this.offsetY + (z - meta.z[0]) * this.scale];
  }

  private teleportTo(event: PointerEvent): void {
    if (!this.plan) return;
    const rect = this.canvas.getBoundingClientRect();
    const { meta } = this.plan;
    const x = meta.x[0] + (event.clientX - rect.left - this.offsetX) / this.scale;
    const z = meta.z[0] + (event.clientY - rect.top - this.offsetY) / this.scale;
    if (this.picking || event.shiftKey) this.onPick(x, z);
    else this.onTeleport(x, z);
  }
}

/** Canvas rotation (clockwise from image-up) of a camera's horizontal view direction. */
function headingAngle(quaternion: THREE.Quaternion): number {
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(quaternion);
  return Math.atan2(forward.x, -forward.z);
}
