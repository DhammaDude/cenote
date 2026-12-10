import { useEffect, useRef } from "react";

// Background water effect: the pointer leaves a soft wake, like something
// gliding through the still surface of a cenote's pool: a faint swell with
// thin edges that curve outward, wobble and fade behind it. Drawn on one
// fixed canvas behind the page; it never takes clicks, sleeps when nothing is
// moving or the tab is hidden, and is off on touch and for reduced motion.
// The light rays and shimmer are CSS (.waterlight in styles.css).

type Point = { x: number; y: number; born: number };

const LIFE_MS = 1600; // how long a stretch of wake lasts
const STEP_PX = 5; // pointer travel between trail points
const MAX_POINTS = 240;

export function Ripples() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const trail: Point[] = [];
    let frame = 0;
    let dpr = 1;

    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(window.innerWidth * dpr);
      canvas.height = Math.round(window.innerHeight * dpr);
    };

    const draw = (now: number) => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      while (trail.length > 0 && now - trail[0]!.born > LIFE_MS) trail.shift();

      ctx.globalCompositeOperation = "lighter";
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      if (trail.length > 2) {
        // Each point's offset to the sides of the path: the wake widens as it
        // ages, with a slow wobble so the edges read as moving water.
        const sides = trail.map((p, i) => {
          const a = trail[Math.max(0, i - 1)]!;
          const b = trail[Math.min(trail.length - 1, i + 1)]!;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const len = Math.hypot(dx, dy) || 1;
          const age = Math.min(1, (now - p.born) / LIFE_MS);
          const spread = 3 + (1 - (1 - age) ** 2.2) * 34 + Math.sin(p.born / 90 + age * 6) * 2.5 * age;
          return { nx: -dy / len, ny: dx / len, spread, fade: 1 - age };
        });
        // Smooth curve through the points (midpoint quadratic), one stroke per
        // short run so the alpha can fade along the wake.
        const curve = (offset: (i: number) => [number, number], alpha: (f: number) => number, width: number) => {
          for (let i = 1; i < trail.length - 1; i++) {
            const [x0, y0] = offset(i - 1);
            const [x1, y1] = offset(i);
            const [x2, y2] = offset(i + 1);
            ctx.beginPath();
            ctx.moveTo((x0 + x1) / 2, (y0 + y1) / 2);
            ctx.quadraticCurveTo(x1, y1, (x1 + x2) / 2, (y1 + y2) / 2);
            ctx.strokeStyle = `rgba(110, 205, 245, ${alpha(sides[i]!.fade)})`;
            ctx.lineWidth = width;
            ctx.stroke();
          }
        };
        const at = (side: number) => (i: number): [number, number] => {
          const p = trail[i]!;
          const o = sides[i]!;
          return [p.x + o.nx * o.spread * side, p.y + o.ny * o.spread * side];
        };
        // A broad, faint swell where the water was pushed aside.
        curve(at(0), (f) => f ** 2 * 0.035, 26);
        // The two edges of the wake: thin, soft, fading as they spread.
        curve(at(1), (f) => f ** 1.8 * 0.13, 1.2);
        curve(at(-1), (f) => f ** 1.8 * 0.13, 1.2);
        // A second, wider pair trailing the first, as real wakes do.
        const outer = (side: number) => (i: number): [number, number] => {
          const p = trail[i]!;
          const o = sides[i]!;
          const k = o.spread * 1.7 * side;
          return [p.x + o.nx * k, p.y + o.ny * k];
        };
        curve(outer(1), (f) => f ** 2.4 * 0.07, 1);
        curve(outer(-1), (f) => f ** 2.4 * 0.07, 1);
      }
      ctx.globalCompositeOperation = "source-over";
      frame = trail.length > 0 ? requestAnimationFrame(draw) : 0;
    };

    const wake = () => {
      if (!frame && !document.hidden) frame = requestAnimationFrame(draw);
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return; // scrolling on phones should stay calm
      const now = performance.now();
      const last = trail[trail.length - 1];
      if (last && now - last.born < LIFE_MS) {
        const dist = Math.hypot(e.clientX - last.x, e.clientY - last.y);
        if (dist < STEP_PX) return;
        // Fill fast jumps so the wake stays a smooth line.
        const steps = Math.min(12, Math.floor(dist / (STEP_PX * 2)));
        for (let s = 1; s < steps; s++) {
          const f = s / steps;
          trail.push({ x: last.x + (e.clientX - last.x) * f, y: last.y + (e.clientY - last.y) * f, born: now });
        }
      } else {
        trail.length = 0; // a new stroke, not joined to a faded one
      }
      trail.push({ x: e.clientX, y: e.clientY, born: now });
      if (trail.length > MAX_POINTS) trail.splice(0, trail.length - MAX_POINTS);
      wake();
    };

    const onVisibility = () => {
      if (document.hidden && frame) {
        cancelAnimationFrame(frame);
        frame = 0;
        trail.length = 0;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    };

    resize();
    window.addEventListener("resize", resize);
    window.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return <canvas ref={canvasRef} className="ripples" aria-hidden="true" />;
}
