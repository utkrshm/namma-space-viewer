// Reduced motion for the motion drawn in JavaScript (CSS transitions follow the global rule in
// style.css). Read on every use, so a change of the system setting applies at once.
//
// With it on: the opening wave is skipped (the splat simply appears) and a fly-to jumps.
// The guided walk and the capture
// path still move the camera: that movement is what the visitor asked for.

const query = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;

export function reducedMotion(): boolean {
  return query?.matches ?? false;
}
