"use client";
import { useEffect, useRef } from "react";

type V = [number, number, number];
/** Signed distances to four solids, each about one unit across. */
const len = (x: number, y: number, z = 0) => Math.sqrt(x * x + y * y + z * z);
const box = (x: number, y: number, z: number, a: number, b: number, c: number) => {
  const qx = Math.abs(x) - a, qy = Math.abs(y) - b, qz = Math.abs(z) - c;
  return len(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0);
};
const solids = {
  /** A coin with a raised rim. */
  coin: (x: number, y: number, z: number) => {
    const r = len(x, y);
    const disc = Math.max(r - 0.95, Math.abs(z) - (r > 0.72 ? 0.2 : 0.1));
    return Math.min(disc, box(x, y, z, 0.16, 0.36, 0.2));
  },
  /** A chip: a die on a plate, with contacts on all four sides. */
  chip: (x: number, y: number, z: number) => {
    const plate = box(x, y, z, 0.68, 0.68, 0.09);
    const die = box(x, y, z - 0.18, 0.34, 0.34, 0.12);
    const [a, b] = Math.abs(x) > Math.abs(y) ? [x, y] : [y, x];
    const near = Math.max(-0.5, Math.min(0.5, Math.round(b / 0.25) * 0.25));
    return Math.min(plate, die, box(Math.abs(a) - 0.82, b - near, z, 0.16, 0.055, 0.05));
  },
  /** Two rings through each other: the miner's signature and the buyer's. */
  links: (x: number, y: number, z: number) => {
    const ring = (px: number, py: number, pz: number) => len(len(px, py) - 0.52, pz) - 0.16;
    return Math.min(ring(x + 0.34, y, z), ring(x - 0.34, z, y));
  },
  /** A stack of plates of falling size: stake under work. */
  tiers: (x: number, y: number, z: number) =>
    Math.min(box(x, y, z + 0.62, 0.82, 0.82, 0.13), box(x, y, z + 0.18, 0.6, 0.6, 0.13), box(x, y, z - 0.26, 0.38, 0.38, 0.13), box(x, y, z - 0.68, 0.18, 0.18, 0.13)),
};
export type Solid = keyof typeof solids;

const N = 34; // dots across
const R = 1.25; // half of the view, in units
const tilt: Record<Solid, number> = { coin: 0.25, chip: 0.8, links: 0.55, tiers: 0.95 };
const light: V = [0.8, 0.15, 0.58];

function draw(ctx: CanvasRenderingContext2D, size: number, kind: Solid, time: number, colours: string[]) {
  const sdf = solids[kind];
  const spin = kind === "coin" ? Math.sin(time * 0.5) * 0.9 : time * 0.35 + 0.6;
  const cs = Math.cos(spin), sn = Math.sin(spin), ct = Math.cos(tilt[kind]), st = Math.sin(tilt[kind]);
  // View to model: undo the tilt about x, then the spin about the model's upright axis.
  const at = (x: number, y: number, z: number) => {
    const y1 = ct * y - st * z, z1 = st * y + ct * z;
    return kind === "coin" ? sdf(cs * x + sn * z1, y1, -sn * x + cs * z1) : sdf(cs * x + sn * y1, -sn * x + cs * y1, z1);
  };
  ctx.clearRect(0, 0, size, size);
  const step = size / N;
  const rowStep = step * 0.866;
  const rows = Math.floor(size / rowStep);
  const paths = colours.map(() => new Path2D());
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < N; i++) {
      const px = (i + (j % 2 ? 1 : 0.5)) * step, py = (j + 0.5) * rowStep;
      const x = (px / size) * 2 * R - R, y = R - (py / size) * 2 * R;
      let z = R + 0.3, d = 1;
      for (let k = 0; k < 28 && z > -R - 0.3; k++) { d = at(x, y, z); if (d < 0.015) break; z -= Math.max(d * 0.85, 0.012); }
      if (d >= 0.015) continue;
      const e = 0.02;
      const nx = at(x + e, y, z) - at(x - e, y, z), ny = at(x, y + e, z) - at(x, y - e, z), nz = at(x, y, z + e) - at(x, y, z - e);
      const l = len(nx, ny, nz) || 1;
      const lit = Math.max(0, (nx * light[0] + ny * light[1] + nz * light[2]) / l);
      const level = Math.min(colours.length - 1, Math.floor(lit * colours.length));
      const r = step * (0.24 + 0.17 * lit);
      const p = paths[level]!;
      p.moveTo(px + r, py);
      p.arc(px, py, r, 0, Math.PI * 2);
    }
  paths.forEach((p, i) => { ctx.fillStyle = colours[i]!; ctx.fill(p); });
}

/** A solid seen through a field of dots. Drawn only while on screen, and still when the reader asks for less motion. */
export function DotSolid({ kind, className }: { kind: Solid; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--brand-accent").trim();
    const colours = [22, 36, 54, 76, 100].map((p) => `color-mix(in srgb, ${accent} ${p}%, #04130a)`);
    const size = 440;
    canvas.width = canvas.height = size;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frame = 0, last = 0, seen = false;
    const loop = (ms: number) => {
      if (!seen) return;
      if (ms - last > 48) { last = ms; draw(ctx, size, kind, ms / 1000, colours); }
      frame = requestAnimationFrame(loop);
    };
    draw(ctx, size, kind, 1.2, colours);
    if (still) return;
    const io = new IntersectionObserver(([e]) => { seen = !!e?.isIntersecting; cancelAnimationFrame(frame); if (seen) frame = requestAnimationFrame(loop); });
    // The first seconds belong to loading the page.
    const start = setTimeout(() => io.observe(canvas), 1500);
    return () => { clearTimeout(start); io.disconnect(); cancelAnimationFrame(frame); seen = false; };
  }, [kind]);
  return <canvas ref={ref} aria-hidden width={440} height={440} className={className} />;
}
