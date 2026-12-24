/**
 * Animated gradient window, rendered by Metalscript.
 *
 * This is the runtime's own window path: `Surface` comes from the owned SVG
 * rasterizer, `Window` from `lib/surface/window.js`, and the pixels go straight
 * into the Wayland shm buffer compiled into `bin/msr`. No toolkit, helper
 * process, native demo or external display library is involved.
 *
 * Controls:
 *   pointer        bend the gradient towards the cursor
 *   space          pause/resume
 *   left / right   slower / faster
 *   r              reset time and speed
 *   escape / close close the window
 *
 * The palette is an OKLCH hue wheel generated once. A frame only walks the
 * pixel words with two integer adds, so the animation cost is the memory
 * bandwidth of one 32-bit store per pixel.
 */

const PALETTE_SIZE = 1024;

/** @param {number} count */
function buildPalette(count) {
  const color = globalThis.stdlib.gfx.color;
  const palette = new Uint32Array(count * 2);
  for (let i = 0; i < count; i++) {
    const hue = (i * 360) / count;
    const lch = {
      L: 0.64 + 0.10 * Math.sin((i / count) * Math.PI * 6),
      C: 0.15,
      h: hue,
    };
    const rgb = color.oklabToRgb(color.oklchToOklab(lch));
    const r = Math.max(0, Math.min(255, Math.round(rgb.r * 255)));
    const g = Math.max(0, Math.min(255, Math.round(rgb.g * 255)));
    const b = Math.max(0, Math.min(255, Math.round(rgb.b * 255)));
    const word = (255 << 24) | (b << 16) | (g << 8) | r;
    palette[i] = word;
    palette[i + count] = word;
  }
  return palette;
}

/**
 * @param {{width?:number, height?:number, title?:string, display?:string|null,
 *          frames?:number, vsync?:boolean, onFrame?:Function}} [options]
 */
export function gradientDemo(options = {}) {
  const Window = options.Window || globalThis.Window;
  const memory = (globalThis.capabilities && globalThis.capabilities.mem) ||
    globalThis.stdlib.memory;
  const width = Math.round(options.width ?? 960);
  const height = Math.round(options.height ?? 640);
  const win = new Window({
    title: options.title ?? 'msr - animated OKLCH gradient',
    width,
    height,
    display: options.display ?? null,
  });

  const palette = buildPalette(PALETTE_SIZE);
  const stride = win.width;
  const rows = win.height;
  const pixels = win.pixels;
  const maxFrames = Math.max(0, Math.round(options.frames ?? 0));
  const vsync = options.vsync !== false;

  let time = 0;
  let last = memory.monotonic();
  let speed = 1;
  let paused = false;
  let pointerX = stride * 0.5;
  let pointerY = rows * 0.5;
  const intervals = [];
  let started = last;

  try {
    while (!win.closed) {
      const now = memory.monotonic();
      const delta = Math.min(0.1, (now - last) / 1000);
      last = now;
      if (!paused) time += delta * speed;

      const phase = (time * 150 + time * 9) | 0;
      const slope = 1.35 + (pointerX / stride - 0.5) * 2.4;
      const sway = (pointerY / rows - 0.5) * 220;

      for (let y = 0; y < rows; y++) {
        const wave = Math.sin(y * 0.017 + time * 2.1) * 70 + sway;
        let index = (y * slope + phase + wave) | 0;
        index &= PALETTE_SIZE - 1;
        pixels.set(palette.subarray(index, index + stride), y * stride);
      }

      if (options.onFrame) options.onFrame(win, time);

      if (!win.present()) break;
      if (vsync && !win.waitFrame()) break;

      let event;
      while ((event = win.poll())) {
        if (event.type === 1) {
          win.closed = true;
        } else if (event.type === 4) {
          pointerX = event.x;
          pointerY = event.y;
        } else if (event.type === 3) {
          if (event.key === 57) paused = !paused;
          else if (event.key === 106) speed = Math.min(4, speed + 0.25);
          else if (event.key === 105) speed = Math.max(0.1, speed - 0.25);
          else if (event.key === 19) {
            time = 0;
            speed = 1;
            paused = false;
          }
        }
      }

      if (win.frame > 1) intervals.push(memory.monotonic() - now);
      if (maxFrames && win.frame >= maxFrames) break;
    }
  } finally {
    win.close();
  }

  const elapsed = (memory.monotonic() - started) / 1000;
  intervals.sort((a, b) => a - b);
  const median = intervals.length ? intervals[intervals.length >> 1] : 0;
  const result = {
    frames: win.frame,
    seconds: elapsed,
    fps: elapsed > 0 ? win.frame / elapsed : 0,
    medianMs: median,
  };
  console.log(
    `rendered ${result.frames} frames in ${result.seconds.toFixed(2)}s ` +
    `(${result.fps.toFixed(1)} fps, median ${median.toFixed(2)} ms)`,
  );
  return result;
}
