// Splat / mesh toggle with a radial wave (see docs in docs/ or outputs/.../site_ui/REPORT.md).
//
// Space: everything here is in viewer space (three.js, y up, floor y = 0, lengths in camera
// heights). The mesh GLB is in the floor frame (metres, z up) and is placed with the bundle's
// `viewer_from_floor` (row-major 4x4), the same transform the mesh collision uses.
//
// The wave starts at the camera position when the toggle is switched. With d the distance from
// that point, r the wave radius and w the edge half-width:
//   mesh share m = 1 - smoothstep(r - w, r + w, d);  splat opacity x (1 - m);  mesh alpha = m
//   glow E = exp(-(d - r)^2 / (2 sigma^2)), added to the mesh colour as a thin bright edge.
// The splat part is a per-splat opacity rule (Spark world modifier, by the splat centre).

import * as THREE from "three";
import { dyno, type SplatMesh } from "@sparkjsdev/spark";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { Viewer } from "../viewer";
import { coveringRadius, EDGE_WIDTH_M, GLOW_SIGMA_M, Wave } from "./wave.ts";

const GLOW_COLOUR = new THREE.Color("#6ee7d8");

export interface RevealScene {
  /** URL of the GLB, or null when the scene has no mesh. */
  meshUrl: string | null;
  /** Row-major 4x4, floor frame (metres, z up) to viewer space. */
  viewerFromFloor: number[];
  /** Viewer-space bounds of the scene, used to size the wave. */
  bounds: { min: number[]; max: number[] };
}

export class MeshReveal {
  readonly object = new THREE.Group();
  private scene: RevealScene | null = null;
  private meshGroup: THREE.Group | null = null;
  private material: THREE.MeshLambertMaterial | null = null;
  /** The wave (public for the browser checks). */
  wave: Wave | null = null;
  private loading: Promise<void> | null = null;
  private token = 0;
  private wanted = false;
  private splat: SplatMesh | null = null;
  /** The fade rule is on the Aholo splat (?renderer=aholo) instead of a Spark splat. */
  private aholoAttached = false;
  private unitsPerMetre = 1;
  readonly centre = new THREE.Vector3();
  private readonly uniforms = {
    centre: { value: this.centre },
    radius: { value: 0 },
    edge: { value: 0.3 },
    sigma: { value: 0.15 },
  };
  private readonly splatCentre = dyno.dynoVec3(this.centre);
  private readonly splatRadius = dyno.dynoFloat(0);
  private readonly splatEdge = dyno.dynoFloat(0.3);

  constructor(private readonly viewer: Viewer) {
    this.object.name = "mesh-reveal";
    this.object.visible = false;
    viewer.scene.add(this.object);
  }

  get available(): boolean {
    return !!this.scene?.meshUrl;
  }

  /** Current wave radius (viewer units), for the browser checks. */
  get radius(): number {
    return this.wave?.radius ?? 0;
  }

  get isOn(): boolean {
    return this.wanted;
  }

  /** Force the wave to a given progress (0..1) and stop it; used by the browser check only. */
  hold(progress: number): void {
    if (!this.wave) return;
    this.wave.setProgress(progress);
    this.apply();
  }

  setScene(scene: RevealScene | null): void {
    this.clear();
    this.scene = scene;
  }

  clear(): void {
    this.token++;
    this.loading = null;
    this.wanted = false;
    this.wave = null;
    this.restoreSplat();
    if (this.meshGroup) {
      this.object.remove(this.meshGroup);
      this.meshGroup.traverse((node) => {
        const mesh = node as THREE.Mesh;
        if (mesh.isMesh) mesh.geometry.dispose();
      });
      this.meshGroup = null;
    }
    this.material?.dispose();
    this.material = null;
    this.object.clear();
    this.object.visible = false;
    this.scene = null;
  }

  /** Switch on (wave expands from the camera) or off (wave contracts to where it started). */
  async setOn(on: boolean): Promise<void> {
    if (!this.scene?.meshUrl) return;
    this.wanted = on;
    if (on && !this.meshGroup) {
      this.loading ??= this.load();
      await this.loading;
    }
    if (!this.wave || on !== this.wanted) return;
    // A new wave starts at the camera; a wave already running keeps its own centre.
    if (this.wave.empty) this.centre.copy(this.viewer.camera.position);
    this.wave.setOn(on);
    this.attachSplat();
    this.apply();
  }

  /** Once per frame. */
  update(deltaTime: number): void {
    if (!this.wave?.active) return;
    this.wave.step(deltaTime);
    this.apply();
  }

  // ── Internals ───────────────────────────────────────────────────────

  private async load(): Promise<void> {
    const scene = this.scene!;
    const token = this.token;
    const gltf = await new GLTFLoader().loadAsync(scene.meshUrl!);
    if (token !== this.token) return;

    const group = new THREE.Group();
    group.matrixAutoUpdate = false;
    group.matrix.fromArray(scene.viewerFromFloor).transpose();
    group.matrixWorldNeedsUpdate = true;
    group.add(gltf.scene);

    this.material = this.makeMaterial();
    gltf.scene.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      // Vertex colours when the GLB has them, else the neutral grey of the material.
      this.material!.vertexColors ||= !!mesh.geometry.getAttribute("color");
      mesh.material = this.material!;
      mesh.frustumCulled = false;
    });
    this.material.needsUpdate = true;

    const [m0, , , , m4, , , , m8] = scene.viewerFromFloor;
    this.unitsPerMetre = Math.hypot(m0, m4, m8);
    this.uniforms.edge.value = EDGE_WIDTH_M * this.unitsPerMetre;
    this.uniforms.sigma.value = GLOW_SIGMA_M * this.unitsPerMetre;
    this.splatEdge.value = this.uniforms.edge.value;

    // Size the wave from the camera position at the time of the switch, with the mesh and scene bounds.
    group.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(group);
    const min = scene.bounds.min.map((v, i) => Math.min(v, box.min.getComponent(i)));
    const max = scene.bounds.max.map((v, i) => Math.max(v, box.max.getComponent(i)));
    const cam = this.viewer.camera.position;
    // The camera may move before the toggle is used again, so use the farthest corner of the box
    // from any point of the box: its diagonal.
    const diagonal = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
    const reach = Math.max(diagonal, coveringRadius([cam.x, cam.y, cam.z], min, max, 0));
    this.wave = new Wave(reach + this.uniforms.edge.value + 3 * this.uniforms.sigma.value);

    const sun = new THREE.DirectionalLight(0xffffff, 1.4);
    sun.position.set(0.4, 1, 0.3);
    this.object.add(new THREE.HemisphereLight(0xffffff, 0x555560, 1.1), sun, group);
    this.meshGroup = group;
  }

  private makeMaterial(): THREE.MeshLambertMaterial {
    const material = new THREE.MeshLambertMaterial({ color: 0xc8ccd2, side: THREE.DoubleSide, transparent: true });
    const u = this.uniforms;
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uCentre = u.centre;
      shader.uniforms.uRadius = u.radius;
      shader.uniforms.uEdge = u.edge;
      shader.uniforms.uSigma = u.sigma;
      shader.uniforms.uGlow = { value: GLOW_COLOUR };
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vRevealPos;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvRevealPos = (modelMatrix * vec4(transformed, 1.0)).xyz;");
      shader.fragmentShader = shader.fragmentShader
        .replace(
          "#include <common>",
          `#include <common>
varying vec3 vRevealPos;
uniform vec3 uCentre; uniform float uRadius; uniform float uEdge; uniform float uSigma; uniform vec3 uGlow;`,
        )
        .replace(
          "#include <clipping_planes_fragment>",
          `#include <clipping_planes_fragment>
float revealD = distance(vRevealPos, uCentre);
float revealM = 1.0 - smoothstep(uRadius - uEdge, uRadius + uEdge, revealD);
float revealG = exp(-((revealD - uRadius) * (revealD - uRadius)) / (2.0 * uSigma * uSigma));
if (revealM < 0.01 && revealG < 0.02) discard;`,
        )
        .replace(
          "#include <dithering_fragment>",
          `gl_FragColor.rgb += uGlow * revealG * 1.5;
gl_FragColor.a = max(revealM, clamp(revealG * 2.0, 0.0, 1.0));
#include <dithering_fragment>`,
        );
    };
    return material;
  }

  /** Put the current radius into the mesh material and the splat rule. */
  private apply(): void {
    const wave = this.wave;
    if (!wave) return;
    const radius = wave.radius;
    this.uniforms.radius.value = radius;
    this.splatRadius.value = radius;
    this.object.visible = !wave.empty;

    // Aholo path (?renderer=aholo): the same rule as a SplatModifier (src/aholo/splat-layer.ts).
    const aholo = this.viewer.aholo;
    if (aholo && this.aholoAttached) {
      aholo.setVisible(!wave.covered);
      // A covered splat is not drawn, so the rule (which repacks the splat) need not change.
      if (!wave.covered) aholo.setFade({ centre: this.centre, radius, edge: this.splatEdge.value });
      if (wave.empty && !this.wanted) this.restoreSplat();
      return;
    }

    const splat = this.splat;
    if (!splat) return;
    // Fully covered: nothing of the splat shows, so it is not drawn at all. Fully off: no rule needed.
    splat.visible = !wave.covered;
    splat.updateVersion();
    if (wave.empty && !this.wanted) this.restoreSplat();
  }

  private attachSplat(): void {
    if (this.viewer.aholo?.loaded) {
      this.aholoAttached = true;
      return;
    }
    const splat = this.viewer.splat;
    if (!splat || this.splat === splat) return;
    this.restoreSplat();
    this.splat = splat;
    const { Gsplat, dynoBlock, splitGsplat, combineGsplat, smoothstep, sub, mul, add, distance } = dyno;
    const centre = this.splatCentre;
    const radius = this.splatRadius;
    const edge = this.splatEdge;
    splat.worldModifier = dynoBlock({ gsplat: Gsplat }, { gsplat: Gsplat }, ({ gsplat }) => {
      if (!gsplat) throw new Error("No gsplat input");
      const parts = splitGsplat(gsplat).outputs;
      const d = distance(parts.center, centre);
      // splat opacity x (1 - m) = x smoothstep(r - w, r + w, d)
      const keep = smoothstep(sub(radius, edge), add(radius, edge), d);
      return { gsplat: combineGsplat({ gsplat, opacity: mul(parts.opacity, keep) }) };
    });
    splat.updateGenerator();
  }

  private restoreSplat(): void {
    if (this.aholoAttached) {
      this.aholoAttached = false;
      this.viewer.aholo?.setFade(null);
      this.viewer.aholo?.setVisible(true);
    }
    if (!this.splat) return;
    this.splat.visible = true;
    this.splat.worldModifier = undefined;
    this.splat.updateGenerator();
    this.splat = null;
  }
}
