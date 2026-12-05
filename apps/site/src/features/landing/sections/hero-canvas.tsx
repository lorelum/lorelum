import { useMemo } from "react";

export interface AnchorPoint {
  readonly x: number;
  readonly y: number;
}

export interface ChipAnchor extends AnchorPoint {
  readonly id: string;
}

export interface HeroCanvasPoints {
  readonly width: number;
  readonly height: number;
  readonly isDesktop: boolean;
  readonly chips: readonly ChipAnchor[];
  readonly prismLeft: AnchorPoint;
  readonly prismRight: AnchorPoint;
  readonly practiceLeft: AnchorPoint;
}

interface HeroCanvasProps {
  readonly points: HeroCanvasPoints | null;
  readonly activeChipIds: readonly string[];
  readonly scenarioKey: string;
  readonly inView: boolean;
}

function buildCubicPath(start: AnchorPoint, end: AnchorPoint): string {
  const span = Math.max(28, end.x - start.x);
  const c1x = (start.x + span * 0.48).toFixed(1);
  const c1y = start.y.toFixed(1);
  const c2x = (end.x - span * 0.44).toFixed(1);
  const c2y = end.y.toFixed(1);
  return `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
}

/**
 * Lush 120fps Zero-RAF, Zero-WebGL optical studio backdrop & glowing SVG fiber overlay:
 *   - Layer 1: Living, slow-drifting 2-layer GPU-composited velvety diagonal emerald/mint
 *              atmospheric glow wash (paused automatically when scrolled offscreen).
 *   - Layer 2: Multi-layer glowing cubic Bézier optical fibers with bright radial-gradient
 *              photon orbs gliding smoothly along active paths via native SVG `<animateMotion>`
 *              (zero JS rAF loop, zero expensive `feGaussianBlur` filters).
 */
export function HeroCanvas({ points, activeChipIds, scenarioKey, inView }: HeroCanvasProps) {
  const activeSet = useMemo(() => new Set(activeChipIds), [activeChipIds]);

  const leftPaths = useMemo(() => {
    if (!points || !points.isDesktop) return [];

    const activeOrdered = points.chips
      .filter((c) => activeSet.has(c.id))
      .slice()
      .sort((a, b) => a.y - b.y);
    const slotMap = new Map<string, number>();
    activeOrdered.forEach((chip, idx) => slotMap.set(chip.id, idx));
    const activeCount = Math.max(1, activeOrdered.length);

    return points.chips.map((chip, idx) => {
      const isActive = activeSet.has(chip.id);
      const slotIdx = slotMap.get(chip.id) ?? 1;
      const spread = isActive && activeCount > 1 ? (slotIdx / (activeCount - 1) - 0.5) * 24 : 0;
      const end: AnchorPoint = {
        x: points.prismLeft.x + 1,
        y: points.prismLeft.y + spread,
      };
      return {
        id: chip.id,
        d: buildCubicPath(chip, end),
        isActive,
        begin: `${((idx % 3) * 0.65).toFixed(2)}s`,
      };
    });
  }, [points, activeSet]);

  const rightClarityPath = useMemo(() => {
    if (!points || !points.isDesktop) return null;
    return buildCubicPath(
      { x: points.prismRight.x - 1, y: points.prismRight.y },
      { x: points.practiceLeft.x + 1, y: points.practiceLeft.y },
    );
  }, [points]);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]"
    >
      {/* Layer 1: Living 2-layer slow-drifting velvety diagonal emerald-mint wash */}
      <div className="lh-wash-primary" />
      <div className="lh-wash-secondary" />

      {/* Layer 2: Layered glowing SVG optical fibers + native <animateMotion> photon orbs */}
      {points && points.isDesktop && points.width > 0 && points.height > 0 ? (
        <svg
          viewBox={`0 0 ${points.width} ${points.height}`}
          preserveAspectRatio="none"
          className="absolute inset-0 h-full w-full"
        >
          <defs>
            <linearGradient id="lh-left-fiber-grad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#1E9B76" stopOpacity="0.62" />
              <stop offset="55%" stopColor="#34BA90" stopOpacity="0.94" />
              <stop offset="100%" stopColor="#7AE9C0" stopOpacity="0.98" />
            </linearGradient>
            <linearGradient id="lh-clarity-beam-grad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#7AE9C0" stopOpacity="0.98" />
              <stop offset="50%" stopColor="#34BA90" stopOpacity="0.95" />
              <stop offset="100%" stopColor="#1E9B76" stopOpacity="0.92" />
            </linearGradient>
            <radialGradient id="lh-orb-glow" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#FFFFFF" stopOpacity="1" />
              <stop offset="30%" stopColor="#B8FBE0" stopOpacity="0.94" />
              <stop offset="64%" stopColor="#34BA90" stopOpacity="0.44" />
              <stop offset="100%" stopColor="#34BA90" stopOpacity="0" />
            </radialGradient>
          </defs>

          {/* Left Active Source Chips -> Center Smoked Query Capsule */}
          {leftPaths.map((fiber) => (
            <g
              key={fiber.id}
              className="transition-opacity duration-300"
              style={{ opacity: fiber.isActive ? 1 : 0 }}
            >
              {/* Wide luminous emerald glow stroke */}
              <path
                d={fiber.d}
                fill="none"
                stroke="#34BA90"
                strokeOpacity="0.22"
                strokeWidth="4.5"
                strokeLinecap="round"
              />
              {/* Razor-crisp emerald optical core */}
              <path
                d={fiber.d}
                fill="none"
                stroke="url(#lh-left-fiber-grad)"
                strokeWidth="1.45"
                strokeLinecap="round"
              />
              {/* Tapered luminous light streak flowing along active fiber */}
              {inView && fiber.isActive ? (
                <path
                  d={fiber.d}
                  pathLength={100}
                  fill="none"
                  stroke="#B8FBE0"
                  strokeWidth="2.1"
                  strokeLinecap="round"
                  strokeDasharray="18 110"
                  strokeDashoffset="18"
                  strokeOpacity="0.88"
                >
                  <animate
                    attributeName="stroke-dashoffset"
                    values="18;-100"
                    dur="2.15s"
                    begin={fiber.begin}
                    repeatCount="indefinite"
                  />
                </path>
              ) : null}
              {/* Gliding luminous photon orb (viewport-gated, zero RAF) */}
              {inView && fiber.isActive ? (
                <circle r="5.8" fill="url(#lh-orb-glow)">
                  <animateMotion
                    dur="2.15s"
                    repeatCount="indefinite"
                    path={fiber.d}
                    begin={fiber.begin}
                  />
                </circle>
              ) : null}
            </g>
          ))}

          {/* Center Smoked Query Capsule -> Upright Distilled Practice Card */}
          {rightClarityPath ? (
            <g>
              <path
                d={rightClarityPath}
                fill="none"
                stroke="#34BA90"
                strokeOpacity="0.24"
                strokeWidth="6.5"
                strokeLinecap="round"
              />
              <path
                d={rightClarityPath}
                fill="none"
                stroke="url(#lh-clarity-beam-grad)"
                strokeWidth="1.7"
                strokeLinecap="round"
              />
              {inView ? (
                <>
                  <path
                    d={rightClarityPath}
                    pathLength={100}
                    fill="none"
                    stroke="#D1FAE5"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeDasharray="24 100"
                    strokeDashoffset="24"
                    strokeOpacity="0.92"
                  >
                    <animate
                      attributeName="stroke-dashoffset"
                      values="24;-100"
                      dur="1.55s"
                      repeatCount="indefinite"
                    />
                  </path>
                  <circle r="6.8" fill="url(#lh-orb-glow)">
                    <animateMotion
                      dur="1.55s"
                      repeatCount="indefinite"
                      path={rightClarityPath}
                      begin="0s"
                    />
                  </circle>
                  <circle r="4.8" fill="url(#lh-orb-glow)">
                    <animateMotion
                      dur="1.55s"
                      repeatCount="indefinite"
                      path={rightClarityPath}
                      begin="0.78s"
                    />
                  </circle>
                </>
              ) : null}
              <path
                key={`arrival-${scenarioKey}`}
                d={rightClarityPath}
                fill="none"
                stroke="#A7F3D0"
                strokeWidth="4.5"
                strokeLinecap="round"
                className="lh-clarity-arrival"
              />
            </g>
          ) : null}
        </svg>
      ) : null}
    </div>
  );
}
