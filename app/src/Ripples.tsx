import { useEffect, useRef } from "react";

// Background water effect: clicking the empty background drops a water
// droplet there. A small splash, then a few soft rings spread out and fade,
// as on the still surface of a cenote's pool. Clicks on cards, buttons, links
// and form fields are left alone. Drawn on one fixed canvas behind the page;
// it never takes clicks, sleeps when idle, and is off for reduced motion.
// The light rays and shimmer are CSS (.waterlight in styles.css).

type Drop = { x: number; y: number; born: number };

const LIFE_MS = 2200; // how long one droplet's rings last
const RINGS = 3; // rings per droplet, each starting a little later
const RING_DELAY_MS = 180;
const MAX_RADIUS = 150;
const MAX_DROPS = 12;
// Clicks on these are the page's own; no droplet.
const INTERACTIVE = "a, button, input, select, textarea, label, summary, details, .card, .toast, nav, header";

export function Ripples() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    const drops: Drop[] = [];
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
      for (let d = drops.length - 1; d >= 0; d--) {
        const drop = drops[d]!;
        const age = now - drop.born;
        if (age > LIFE_MS + RING_DELAY_MS * RINGS) {
          drops.splice(d, 1);
          continue;
        }
        // The splash: a brief bright point where the drop landed.
        if (age < 260) {
          const s = age / 260;
          const glow = ctx.createRadialGradient(drop.x, drop.y, 0, drop.x, drop.y, 18);
          glow.addColorStop(0, `rgba(200, 240, 255, ${0.55 * (1 - s)})`);
          glow.addColorStop(1, "rgba(46, 196, 255, 0)");
          ctx.fillStyle = glow;
          ctx.beginPath();
          ctx.arc(drop.x, drop.y, 18, 0, Math.PI * 2);
          ctx.fill();
        }
        // The rings: each one a single smooth ellipse (a surface seen at a
        // slight angle), easing out and thinning as it fades.
        for (let r = 0; r < RINGS; r++) {
          const t = (age - r * RING_DELAY_MS) / LIFE_MS;
          if (t <= 0 || t >= 1) continue;
          const ease = 1 - (1 - t) ** 3;
          const radius = 4 + ease * MAX_RADIUS * (1 - r * 0.18);
          const alpha = (1 - t) ** 2 * (0.34 - r * 0.08);
          ctx.beginPath();
          ctx.ellipse(drop.x, drop.y, radius, radius * 0.5, 0, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(130, 215, 250, ${alpha})`;
          ctx.lineWidth = 1.6 * (1 - t) + 0.4;
          ctx.stroke();
        }
      }
      frame = drops.length > 0 ? requestAnimationFrame(draw) : 0;
    };

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const target = e.target as Element | null;
      if (target?.closest(INTERACTIVE)) return;
      drops.push({ x: e.clientX, y: e.clientY, born: performance.now() });
      if (drops.length > MAX_DROPS) drops.shift();
      if (!frame && !document.hidden) frame = requestAnimationFrame(draw);
    };

    resize();
    window.addEventListener("resize", resize);
    window.addEventListener("pointerdown", onDown, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointerdown", onDown);
    };
  }, []);

  return <canvas ref={canvasRef} className="ripples" aria-hidden="true" />;
}
