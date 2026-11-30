// Reduced motion for the motion drawn in JavaScript (CSS transitions follow the global rule in
// style.css). Read on every use, so a change of the system setting applies at once.
//
// With it on: the opening wave is skipped (the splat simply appears), a fly-to jumps, and leaving
// the map puts the camera back in the middle without the fall. The guided walk and the capture
// path still move the camera: that movement is what the visitor asked for.

const query = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;

export function reducedMotion(): boolean {
  return query?.matches ?? false;
}
