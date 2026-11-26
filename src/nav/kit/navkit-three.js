// navkit-three.js: optional three.js helpers for navkit.js. They take the viewer's `THREE`
// namespace as an argument (this file imports nothing), so they use the same three.js copy as
// the viewer. Every factory returns `{object, update(...), dispose()}`: add `object` to the
// scene, call `update` where the doc says (usually once per frame), call `dispose()` when the
// scene changes. All positions are viewer space (y up, floor at y = 0, camera-height units); the
// kit converts from the floor frame. Drawing is on top of the splat (no depth test) so that
// the route and markers stay visible; `renderOrder` is 900 and above.
//
//   createRouteLine(THREE, kit, route, options)   ribbon on the floor along a route
//   createPoiMarkers(THREE, kit, options)         sprites with labels, hover and click
//   createRoomOutlines(THREE, kit, options)       room outlines and tints on the floor
//   createBeacon(THREE, options)                  pulsing ring and light column at a goal

const RENDER_ORDER = 900;

function basicMaterial(THREE, color, opacity, extra = {}) {
  return new THREE.MeshBasicMaterial({color, transparent: true, opacity, depthTest: false, depthWrite: false, side: THREE.DoubleSide, ...extra});
}

/**
 * A flat ribbon along a route (`kit.route(...)` result), at floor level.
 * Options: `widthM` (0.3), `color` (0xff7a45), `walkedColor` (0x6b5a52), `lift` (0.01 viewer
 * units above the floor), `opacity` (0.9).
 * `update(routeResult)` replaces the route (null hides it); `setProgress(distanceM)` greys the
 * part already walked (distance along the route as `walk.at(t).s_m`).
 */
export function createRouteLine(THREE, kit, routeResult, options = {}) {
  const group = new THREE.Group();
  group.name = "navkit-route";
  const widthM = options.widthM ?? 0.3, lift = options.lift ?? 0.01;
  const colour = new THREE.Color(options.color ?? 0xff7a45), walked = new THREE.Color(options.walkedColor ?? 0x6b5a52);
  const material = basicMaterial(THREE, 0xffffff, options.opacity ?? 0.9, {vertexColors: true});
  let mesh = null, cumulative = [], vertexDistance = [];

  function build(r) {
    clear();
    if (!r || !r.found || r.polyline.length < 2) return;
    const half = widthM / 2, pts = r.polyline;
    const positions = [], colors = [], indices = [];
    cumulative = [0];
    for (let i = 1; i < pts.length; i++) cumulative.push(cumulative[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    vertexDistance = [];
    for (let i = 0; i < pts.length; i++) {
      // Left and right edge on the floor (floor frame), bent at corners by the mean direction.
      const a = pts[Math.max(i - 1, 0)], b = pts[Math.min(i + 1, pts.length - 1)];
      let dx = b[0] - a[0], dy = b[1] - a[1];
      const n = Math.hypot(dx, dy) || 1;
      dx /= n; dy /= n;
      for (const side of [1, -1]) {
        const p = kit.floorToViewer([pts[i][0] - dy * half * side, pts[i][1] + dx * half * side, 0]);
        positions.push(p[0], p[1] + lift, p[2]);
        colors.push(colour.r, colour.g, colour.b);
        vertexDistance.push(cumulative[i]);
      }
      if (i > 0) { const k = 2 * i; indices.push(k - 2, k - 1, k, k - 1, k + 1, k); }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    geometry.setIndex(indices);
    mesh = new THREE.Mesh(geometry, material);
    mesh.renderOrder = RENDER_ORDER;
    mesh.frustumCulled = false;
    group.add(mesh);
  }
  function clear() {
    if (!mesh) return;
    group.remove(mesh);
    mesh.geometry.dispose();
    mesh = null;
  }
  build(routeResult);

  return {
    object: group,
    update(r) { build(r); },
    setProgress(distanceM) {
      if (!mesh) return;
      const attr = mesh.geometry.getAttribute("color");
      for (let i = 0; i < vertexDistance.length; i++) {
        const c = vertexDistance[i] <= distanceM ? walked : colour;
        attr.setXYZ(i, c.r, c.g, c.b);
      }
      attr.needsUpdate = true;
    },
    dispose() { clear(); material.dispose(); },
  };
}

function defaultLabelTexture(THREE, text, color, selected) {
  const dpr = 2, font = 13 * dpr, pad = 6 * dpr;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  context.font = `600 ${font}px system-ui, sans-serif`;
  const width = Math.ceil(context.measureText(text).width) + 2 * pad + 16 * dpr, height = font + 2 * pad;
  canvas.width = width;
  canvas.height = height;
  context.font = `600 ${font}px system-ui, sans-serif`;
  context.fillStyle = selected ? "rgba(255,122,69,0.95)" : "rgba(14,18,22,0.78)";
  context.beginPath();
  context.roundRect(0, 0, width, height, height / 2);
  context.fill();
  context.fillStyle = color;
  context.beginPath();
  context.arc(pad + 5 * dpr, height / 2, 5 * dpr, 0, 2 * Math.PI);
  context.fill();
  context.fillStyle = "#ffffff";
  context.textBaseline = "middle";
  context.fillText(text, pad + 16 * dpr, height / 2 + dpr);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return {texture, aspect: width / height};
}

/**
 * Label sprites at the POIs, with hover and click.
 *
 * Options: `anchor` ("top": above the object's top, the default; "centre": at the object's box centre), `pois` (default: all of `kit.pois` that have a standing point), `height` (viewer
 * units above the floor, 0.55), `size` (sprite height as a fraction of the screen, 0.035),
 * `maxDistance` (hide labels further away than this many viewer units, 14), `camera` (the
 * THREE.PerspectiveCamera), `domElement` (the canvas: pointer events are listened to here),
 * `onHover(poi | null)`, `onClick(poi)`, `makeLabelTexture(text, selected, poi)` -> `{texture,
 * aspect}` to replace the default canvas label (needed where there is no `document`).
 *
 * While the mouse is captured (`document.pointerLockElement`), hover and click use the screen
 * centre, since the viewer's `FlyControls` locks the pointer on click. A click that moved more
 * than 5 px between press and release is not a click. `update()` once per frame keeps the
 * centre hover and the distance fade up to date. `setSelected(id | null)` highlights one marker.
 */
export function createPoiMarkers(THREE, kit, options = {}) {
  const group = new THREE.Group();
  group.name = "navkit-poi-markers";
  const pois = options.pois ?? kit.pois.filter((p) => p.standing_point);
  const anchor = options.anchor ?? "top";
  const height = options.height ?? 0.55, size = options.size ?? 0.035, maxDistance = options.maxDistance ?? 14;
  const make = options.makeLabelTexture ?? ((text, selected, poi) => defaultLabelTexture(THREE, text, poi.kind === "manual" ? "#b388ff" : "#4cc3e6", selected));
  const entries = [];
  let selectedId = null, hoverId = null;

  function texturesFor(entry, selected) {
    const key = selected ? "on" : "off";
    if (!entry.textures[key]) entry.textures[key] = make(entry.poi.label, selected, entry.poi);
    return entry.textures[key];
  }
  for (const poi of pois) {
    const base = kit.floorToViewer([poi.centre_m[0], poi.centre_m[1], 0]);
    const material = new THREE.SpriteMaterial({transparent: true, depthTest: false, depthWrite: false, sizeAttenuation: false});
    const sprite = new THREE.Sprite(material);
    // Sit at the object's top (box centre z plus half its height), not on the floor.
    const z = poi.box?.centre_m ? poi.box.centre_m[2] + (poi.box.size_m?.[2] ?? 0) / 2 : poi.centre_m[2] ?? 0;
    const top = kit.floorToViewer([poi.centre_m[0], poi.centre_m[1], z]);
    if (anchor === "centre") {
      // On the object itself: the box centre (or the POI centre when it has no box).
      const zc = poi.box?.centre_m?.[2] ?? poi.centre_m[2] ?? 0;
      const mid = kit.floorToViewer([poi.centre_m[0], poi.centre_m[1], zc]);
      sprite.position.set(mid[0], mid[1], mid[2]);
    } else sprite.position.set(base[0], Math.max(top[1], 0) + height * 0.3, base[2]);
    sprite.renderOrder = RENDER_ORDER + 10;
    sprite.userData.poiId = poi.id;
    const entry = {poi, sprite, material, textures: {}};
    const t = texturesFor(entry, false);
    material.map = t.texture;
    sprite.scale.set(size * t.aspect, size, 1);
    group.add(sprite);
    entries.push(entry);
  }
  const byId = new Map(entries.map((e) => [e.poi.id, e]));

  function restyle(entry) {
    const t = texturesFor(entry, entry.poi.id === selectedId || entry.poi.id === hoverId);
    entry.material.map = t.texture;
    entry.material.needsUpdate = true;
    entry.sprite.scale.set(size * t.aspect, size, 1);
  }

  const ndc = new THREE.Vector2();
  const projected = new THREE.Vector3();
  // The marker under a screen point: sprites without size attenuation have a fixed on-screen
  // size, so the test is made in normalised device coordinates (-1..1) with a small margin.
  function hit(clientX, clientY, locked) {
    const camera = options.camera, el = options.domElement;
    if (!camera || !el) return null;
    if (locked) ndc.set(0, 0);
    else { const r = el.getBoundingClientRect(); ndc.set(((clientX - r.left) / r.width) * 2 - 1, -(((clientY - r.top) / r.height) * 2 - 1)); }
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2), aspect = camera.aspect || 1;
    let best = null;
    for (const e of entries) {
      if (!e.sprite.visible) continue;
      projected.copy(e.sprite.position).project(camera);
      if (projected.z > 1 || projected.z < -1) continue;
      const halfW = e.sprite.scale.x / (2 * tanHalf * aspect) + 0.01, halfH = e.sprite.scale.y / (2 * tanHalf) + 0.01;
      const dx = Math.abs(projected.x - ndc.x), dy = Math.abs(projected.y - ndc.y);
      if (dx <= halfW && dy <= halfH) {
        const d = dx * dx + dy * dy;
        if (!best || d < best.d) best = {d, e};
      }
    }
    return best ? best.e : null;
  }
  const locked = () => typeof document !== "undefined" && document.pointerLockElement === options.domElement;
  function setHover(entry) {
    const id = entry ? entry.poi.id : null;
    if (id === hoverId) return;
    const previous = hoverId ? byId.get(hoverId) : null;
    hoverId = id;
    if (previous) restyle(previous);
    if (entry) restyle(entry);
    if (options.onHover) options.onHover(entry ? entry.poi : null);
  }

  let down = null;
  const onMove = (event) => { if (!locked()) setHover(hit(event.clientX, event.clientY, false)); };
  const onDown = (event) => { down = [event.clientX, event.clientY]; };
  const onUp = (event) => {
    if (!down) return;
    const moved = Math.hypot(event.clientX - down[0], event.clientY - down[1]);
    down = null;
    if (moved > 5) return;
    const entry = hit(event.clientX, event.clientY, locked());
    if (entry && options.onClick) options.onClick(entry.poi);
  };
  const el = options.domElement;
  if (el) { el.addEventListener("pointermove", onMove); el.addEventListener("pointerdown", onDown); el.addEventListener("pointerup", onUp); }

  return {
    object: group,
    /** Call once per frame: fades far labels and tracks the centre hover while the mouse is captured. */
    update(camera = options.camera) {
      if (!camera) return;
      for (const e of entries) {
        const d = e.sprite.position.distanceTo(camera.position);
        e.sprite.visible = d <= maxDistance && !e.sprite.userData.hidden;
        e.material.opacity = Math.min(1, Math.max(0.25, (maxDistance - d) / (maxDistance * 0.5)));
      }
      if (locked()) setHover(hit(0, 0, true));
    },
    setSelected(id) {
      const previous = selectedId ? byId.get(selectedId) : null;
      selectedId = id;
      if (previous) restyle(previous);
      if (id && byId.get(id)) restyle(byId.get(id));
    },
    /** Show only these POI ids (null shows all), e.g. the hits of a search. */
    setVisibleIds(ids) { for (const e of entries) e.sprite.userData.hidden = ids ? !ids.includes(e.poi.id) : false; },
    sprites: entries.map((e) => e.sprite),
    dispose() {
      if (el) { el.removeEventListener("pointermove", onMove); el.removeEventListener("pointerdown", onDown); el.removeEventListener("pointerup", onUp); }
      for (const e of entries) { e.material.dispose(); for (const t of Object.values(e.textures)) t.texture.dispose(); }
    },
  };
}

/**
 * Outlines (and optional tints) of the rooms on the floor.
 * Options: `lift` (0.015), `color` (0x4cc3e6), `tintOpacity` (0.12; 0 for outlines only).
 * `setActive(roomId | null)` brightens one room; `setVisible(false)` hides all.
 */
export function createRoomOutlines(THREE, kit, options = {}) {
  const group = new THREE.Group();
  group.name = "navkit-rooms";
  const lift = options.lift ?? 0.015, tintOpacity = options.tintOpacity ?? 0.12, base = new THREE.Color(options.color ?? 0x4cc3e6);
  const parts = new Map(), disposables = [];
  for (const room of kit.rooms) {
    const points = room.polygon_m.map(([x, y]) => kit.floorToViewer([x, y, 0]));
    const line = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(points.map((p) => new THREE.Vector3(p[0], p[1] + lift, p[2]))), new THREE.LineBasicMaterial({color: base, transparent: true, opacity: 0.5, depthTest: false, depthWrite: false}));
    line.renderOrder = RENDER_ORDER - 5;
    group.add(line);
    let fill = null;
    if (tintOpacity > 0) {
      const contour = room.polygon_m.map(([x, y]) => new THREE.Vector2(x, y));
      const triangles = THREE.ShapeUtils.triangulateShape(contour, []);
      const positions = [];
      for (const p of room.polygon_m) { const v = kit.floorToViewer([p[0], p[1], 0]); positions.push(v[0], v[1] + lift * 0.5, v[2]); }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geometry.setIndex(triangles.flat());
      fill = new THREE.Mesh(geometry, basicMaterial(THREE, base, tintOpacity));
      fill.renderOrder = RENDER_ORDER - 6;
      group.add(fill);
    }
    parts.set(room.id, {line, fill});
    disposables.push(line.geometry, line.material, ...(fill ? [fill.geometry, fill.material] : []));
  }
  return {
    object: group,
    update() {},
    setActive(id) {
      for (const [rid, {line, fill}] of parts) {
        const on = rid === id;
        line.material.opacity = on ? 1 : 0.5;
        if (fill) fill.material.opacity = on ? tintOpacity * 2.5 : tintOpacity;
      }
    },
    setVisible(visible) { group.visible = visible; },
    dispose() { for (const d of disposables) d.dispose(); },
  };
}

/**
 * A destination beacon: a ring on the floor and a translucent light column, both pulsing.
 * Options: `color` (0xffc857), `radius` (0.35 viewer units), `height` (1.6).
 * `setPosition(viewerPoint | null)` moves it (null hides it); `update(timeS)` animates.
 */
export function createBeacon(THREE, options = {}) {
  const group = new THREE.Group();
  group.name = "navkit-beacon";
  group.visible = false;
  const radius = options.radius ?? 0.35, height = options.height ?? 1.6, color = options.color ?? 0xffc857;
  const ringMaterial = basicMaterial(THREE, color, 0.9), columnMaterial = basicMaterial(THREE, color, 0.25);
  const ring = new THREE.Mesh(new THREE.RingGeometry(radius * 0.8, radius, 48), ringMaterial);
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.02;
  const column = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.5, radius * 0.5, height, 24, 1, true), columnMaterial);
  column.position.y = height / 2;
  for (const m of [ring, column]) { m.renderOrder = RENDER_ORDER + 5; m.frustumCulled = false; group.add(m); }
  return {
    object: group,
    setPosition(p) {
      group.visible = !!p;
      if (p) group.position.set(p[0], p[1], p[2]);
    },
    update(timeS = 0) {
      const pulse = 0.5 + 0.5 * Math.sin(timeS * 3);
      ring.scale.setScalar(1 + 0.25 * pulse);
      ringMaterial.opacity = 0.9 - 0.4 * pulse;
      columnMaterial.opacity = 0.15 + 0.15 * pulse;
    },
    dispose() { ring.geometry.dispose(); column.geometry.dispose(); ringMaterial.dispose(); columnMaterial.dispose(); },
  };
}
