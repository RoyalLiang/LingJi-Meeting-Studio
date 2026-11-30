/* Minimal WWDC Fluid Interfaces primitives: windowed velocity, exponential rubber-band, damped harmonic spring. */

export interface VelocityTracker {
  reset(): void;
  push(value: number, now?: number): void;
  /** Units per millisecond over the trailing sliding window. */
  get(): number;
}

export function createVelocityTracker(windowMs = 100): VelocityTracker {
  const samples: Array<[number, number]> = [];
  return {
    reset() {
      samples.length = 0;
    },
    push(value, now = typeof performance === 'object' ? performance.now() : Date.now()) {
      samples.push([now, value]);
      if (samples.length > 10) samples.shift();
    },
    get() {
      if (samples.length < 2) return 0;
      const last = samples[samples.length - 1];
      let index = samples.length - 2;
      while (index > 0 && last[0] - samples[index][0] < windowMs) index -= 1;
      const dt = last[0] - samples[index][0];
      return dt > 0 ? (last[1] - samples[index][1]) / dt : 0;
    },
  };
}

/** Exponential rubber-band damping beyond [min, max]. */
export function rubberBand(value: number, min: number, max: number, range: number): number {
  if (range <= 0) return Math.max(min, Math.min(max, value));
  if (value < min) return min - range * (1 - Math.exp((value - min) / range));
  if (value > max) return max + range * (1 - Math.exp(-(value - max) / range));
  return value;
}

export interface SpringState {
  value: number;
  velocity: number;
}

export function stepSpring(
  state: SpringState,
  target: number,
  stiffness: number,
  damping: number,
  dtSeconds: number,
): SpringState {
  const dt = Math.min(0.032, Math.max(0.001, dtSeconds));
  const force = -stiffness * (state.value - target) - damping * state.velocity;
  const velocity = state.velocity + force * dt;
  const value = state.value + velocity * dt;
  if (Math.abs(target - value) < 0.0008 && Math.abs(velocity) < 0.002) {
    return { value: target, velocity: 0 };
  }
  return { value, velocity };
}

export interface SpringDriver {
  jump(value: number): void;
  to(target: number, initialVelocity?: number): void;
  value(): number;
  cancel(): void;
}

export function createSpringDriver({
  initial = 0,
  stiffness = 360,
  damping = 28,
  onUpdate,
  onRest,
}: {
  initial?: number;
  stiffness?: number;
  damping?: number;
  onUpdate: (value: number, velocity: number) => void;
  onRest?: (value: number) => void;
}): SpringDriver {
  let state: SpringState = { value: initial, velocity: 0 };
  let target = initial;
  let frame: number | null = null;
  let lastTime = 0;

  const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

  const stop = () => {
    if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    frame = null;
  };

  const tick = (now: number) => {
    const dt = lastTime ? (now - lastTime) / 1000 : 0.016;
    lastTime = now;
    state = stepSpring(state, target, stiffness, damping, dt);
    if (state.value === target && state.velocity === 0) {
      frame = null;
      onUpdate(state.value, 0);
      onRest?.(state.value);
      return;
    }
    onUpdate(state.value, state.velocity);
    frame = requestAnimationFrame(tick);
  };

  return {
    jump(value) {
      stop();
      target = value;
      state = { value, velocity: 0 };
      onUpdate(value, 0);
    },
    to(nextTarget, initialVelocity) {
      target = nextTarget;
      if (typeof initialVelocity === 'number' && Number.isFinite(initialVelocity)) {
        state = { value: state.value, velocity: initialVelocity };
      }
      if (reduced() || typeof requestAnimationFrame !== 'function') {
        this.jump(nextTarget);
        onRest?.(nextTarget);
        return;
      }
      if (frame === null) {
        lastTime = typeof performance === 'object' ? performance.now() : Date.now();
        frame = requestAnimationFrame(tick);
      }
    },
    value: () => state.value,
    cancel: stop,
  };
}
