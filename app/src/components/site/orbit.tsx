/**
 * The fixed glass object behind the top of the landing page: two iridescent
 * rings, the seller's and the buyer's, orbiting one point, the signed price.
 * Pure CSS: each ring is a conic gradient cut to a band, tilted in 3D and
 * turning slowly; the whole group turns further as the page scrolls (--scroll
 * on <html>, set by SiteMotion). Decorative only.
 */
const IRIDESCENT =
  "conic-gradient(from 0deg, rgb(255 255 255 / 0.95), rgb(186 214 255 / 0.85), rgb(230 205 255 / 0.85), rgb(196 255 232 / 0.8), rgb(255 240 205 / 0.85), rgb(255 255 255 / 0.95), rgb(140 150 160 / 0.55), rgb(255 255 255 / 0.95))";

function Ring({
  tilt,
  band,
  duration,
  reverse,
  size,
  blur = 0,
  opacity = 1,
}: {
  tilt: string;
  band: number;
  duration: number;
  reverse?: boolean;
  size: string;
  blur?: number;
  opacity?: number;
}) {
  const mask = `radial-gradient(farthest-side, transparent calc(100% - ${band}px), #000 calc(100% - ${band - 1}px))`;
  return (
    <div className="absolute inset-0 m-auto" style={{ width: size, height: size, transform: tilt, transformStyle: "preserve-3d" }}>
      <div
        className="size-full rounded-full"
        style={{
          background: IRIDESCENT,
          mask,
          WebkitMask: mask,
          filter: blur ? `blur(${blur}px)` : undefined,
          opacity,
          animation: `${reverse ? "spin-reverse" : "spin"} ${duration}s linear infinite`,
        }}
      />
    </div>
  );
}

export function Orbit() {
  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 z-0 overflow-hidden">
      <div
        className="absolute top-1/2 left-[62%] aspect-square w-[min(92vmin,880px)] -translate-x-1/2 -translate-y-1/2 max-lg:top-[78%] max-lg:left-[78%] max-lg:opacity-35"
        style={{ perspective: "1400px" }}
      >
        <div
          className="absolute inset-0"
          style={{
            transformStyle: "preserve-3d",
            transform: "rotateZ(calc(var(--scroll, 0) * 140deg)) scale(calc(1 + var(--scroll, 0) * 0.25))",
            transition: "transform 0.1s linear",
          }}
        >
          {/* Soft glow behind the bands. */}
          <Ring tilt="rotateX(72deg) rotateY(-14deg)" band={46} duration={38} size="86%" blur={26} opacity={0.7} />
          <Ring tilt="rotateY(68deg) rotateX(12deg)" band={46} duration={44} reverse size="74%" blur={26} opacity={0.6} />
          {/* The seller's and the buyer's orbits. */}
          <Ring tilt="rotateX(72deg) rotateY(-14deg)" band={22} duration={38} size="86%" />
          <Ring tilt="rotateY(68deg) rotateX(12deg)" band={18} duration={44} reverse size="74%" />
          <Ring tilt="rotateX(28deg) rotateY(40deg)" band={6} duration={60} size="58%" opacity={0.8} />
          {/* The midpoint. */}
          <div className="absolute inset-0 m-auto size-[18%] rounded-full bg-[radial-gradient(circle_at_35%_30%,#5a5f63,#0b0c07_62%)] shadow-[0_30px_80px_-20px_rgb(11_12_7/0.55)]" />
          <div className="absolute inset-0 m-auto size-[2.2%] rounded-full bg-surface shadow-[0_0_24px_6px_rgb(255_255_255/0.85)]" />
        </div>

        {/* Technical marks around the object, as in a drawing. */}
        <Mark className="top-[14%] left-[8%]" label="SELLER · ESCROW" />
        <Mark className="right-[4%] bottom-[22%]" label="BUYER · USDC" />
        <Mark className="top-[30%] right-[10%]" label="P · SIGNED 60 S" />
        <div className="absolute top-1/2 left-0 h-px w-full bg-ink/10 max-lg:hidden" />
        <div className="absolute top-0 left-1/2 h-full w-px bg-ink/10 max-lg:hidden" />
      </div>
    </div>
  );
}

function Mark({ className, label }: { className: string; label: string }) {
  return (
    <div className={`absolute flex items-center gap-2 font-mono max-lg:hidden text-[10px] tracking-[0.18em] text-ink/55 ${className}`}>
      <span className="size-2.5 border border-ink/45" />
      <span className="h-px w-8 bg-ink/30" />
      {label}
    </div>
  );
}
