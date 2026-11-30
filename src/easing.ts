// Easing shared by the camera controls.

/** Critically damped spring toward `target` (Unity's SmoothDamp, as used by camera-controls). */
export function smoothDamp(current: number, target: number, velocity: { v: number }, smoothTime: number, deltaTime: number): number {
  const omega = 2 / Math.max(smoothTime, 1e-4);
  const x = omega * deltaTime;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = current - target;
  const temp = (velocity.v + omega * change) * deltaTime;
  velocity.v = (velocity.v - omega * temp) * exp;
  let output = target + (change + temp) * exp;
  // Do not overshoot.
  if (target - current > 0 === output > target) {
    output = target;
    velocity.v = (output - target) / Math.max(deltaTime, 1e-6);
  }
  return output;
}
