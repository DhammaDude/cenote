import { useEffect, useRef } from "react";

// Background water effect: as the pointer moves, soft rings spread from it like
// a hand skimming the surface of a cenote's pool. Drawn on one fixed canvas
// behind the page; it never takes clicks, sleeps when nothing is moving or the
// tab is hidden, and is off when the system asks for reduced motion.

type Ring = { x: number; y: number; born: number; strength: number };

const LIFE_MS = 1600; // how long a ring lasts
const SPACING_PX = 26; // pointer travel between new rings
const MAX_RINGS = 60;

export function Ripples() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const rings: Ring[] = [];
    let frame = 0;
    let last: { x: number; y: number } | null = null;
    let dpr = 1;

    const resize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(window.innerWidth * dpr);
      canvas.height = Math.round(window.innerHeight * dpr);
    };

    const draw = (now: number) => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      for (let i = rings.length - 1; i >= 0; i--) {
        const ring = rings[i]!;
        const t = (now - ring.born) / LIFE_MS;
        if (t >= 1) {
          rings.splice(i, 1);
          continue;
        }
        const ease = 1 - (1 - t) ** 3; // fast out, slow settle
        const radius = 8 + ease * 90 * ring.strength;
        const alpha = (1 - t) ** 2 * 0.42 * ring.strength;
        // A flattened ellipse reads as a water surface seen at an angle.
        ctx.beginPath();
        ctx.ellipse(ring.x, ring.y, radius, radius * 0.42, 0, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(46, 196, 255, ${alpha})`;
        ctx.lineWidth = 1.4;
        ctx.stroke();
        // A fainter inner ring trails the first, as real ripples do.
        if (radius > 22) {
          ctx.beginPath();
          ctx.ellipse(ring.x, ring.y, radius * 0.62, radius * 0.62 * 0.42, 0, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(123, 200, 255, ${alpha * 0.55})`;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
      frame = rings.length > 0 ? requestAnimationFrame(draw) : 0;
    };

    const wake = () => {
      if (!frame && !document.hidden) frame = requestAnimationFrame(draw);
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return; // scrolling on phones should stay calm
      const point = { x: e.clientX, y: e.clientY };
      const moved = last ? Math.hypot(point.x - last.x, point.y - last.y) : SPACING_PX;
      if (moved < SPACING_PX) return;
      last = point;
      const strength = Math.min(1, 0.45 + moved / 120);
      rings.push({ ...point, born: performance.now(), strength });
      if (rings.length > MAX_RINGS) rings.shift();
      wake();
    };

    const onVisibility = () => {
      if (document.hidden && frame) {
        cancelAnimationFrame(frame);
        frame = 0;
        rings.length = 0;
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
