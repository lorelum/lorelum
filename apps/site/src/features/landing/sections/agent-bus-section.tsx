import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight, Terminal } from "lucide-react";
import { AgentIcon, LorelumMark } from "../components/agent-icons";
import { useLandingI18n } from "../i18n/landing-i18n";
import type { AgentCapabilityCard } from "../model/landing-content";
import "../styles/agent-bus.css";

interface OrbitSlot {
  /** Icon center horizontal anchor (%) matching the 1200×420 SVG viewBox. */
  readonly xPct: number;
  /** Icon center vertical anchor (%) matching the 1200×420 SVG viewBox. */
  readonly yPct: number;
  /** Exact cubic Bézier path from the icon medallion center cleanly into Lorelum Core (600, 202). */
  readonly conduitPath: string;
  /** Smooth pearl glide duration along the optical fiber. */
  readonly dur: string;
  /** Staggered negative begin offset so energy pearls are evenly alive at every moment. */
  readonly begin: string;
  /** Secondary trailing pearl offset for Tier-1 full-lifecycle hosts. */
  readonly secondBegin?: string;
}

/**
 * Symmetrical orbital geometry for all 7 official hosts in exact priority order:
 * - Upper Arc (4 Priority Tier-1 Full-Lifecycle Agents): Codex, Oh-My-Pi, Antigravity, Claude Code
 * - Lower Arc (3 Standard Agents): Cursor, WorkBuddy, ZCode
 *
 * Every path exits sideways/upward away from the floating label beneath each medallion,
 * ensuring ZERO text ever overlaps an optical fiber conduit.
 */
const ORBIT_SLOTS: readonly OrbitSlot[] = [
  // 0: Codex — (14%, 25%) -> SVG (168, 105)
  {
    xPct: 14,
    yPct: 25,
    conduitPath: "M 168 105 C 324 105, 420 198, 600 202",
    dur: "3.1s",
    begin: "-0.3s",
    secondBegin: "-1.85s",
  },
  // 1: Oh-My-Pi — (35%, 20%) -> SVG (420, 84)
  {
    xPct: 35,
    yPct: 20,
    conduitPath: "M 420 84 C 492 84, 526 176, 600 202",
    dur: "2.8s",
    begin: "-1.1s",
    secondBegin: "-2.5s",
  },
  // 2: Antigravity — (65%, 20%) -> SVG (780, 84)
  {
    xPct: 65,
    yPct: 20,
    conduitPath: "M 780 84 C 708 84, 674 176, 600 202",
    dur: "2.8s",
    begin: "-0.6s",
    secondBegin: "-2.0s",
  },
  // 3: Claude Code — (86%, 25%) -> SVG (1032, 105)
  {
    xPct: 86,
    yPct: 25,
    conduitPath: "M 1032 105 C 876 105, 780 198, 600 202",
    dur: "3.1s",
    begin: "-1.4s",
    secondBegin: "-2.95s",
  },
  // 4: Cursor — (22%, 76%) -> SVG (264, 319)
  {
    xPct: 22,
    yPct: 76,
    conduitPath: "M 264 319 C 396 319, 468 214, 600 202",
    dur: "3.5s",
    begin: "-0.9s",
  },
  // 5: WorkBuddy — (50%, 79%) -> SVG (600, 332)
  {
    xPct: 50,
    yPct: 79,
    conduitPath: "M 600 332 L 600 202",
    dur: "3.2s",
    begin: "-2.1s",
  },
  // 6: ZCode — (78%, 76%) -> SVG (936, 319)
  {
    xPct: 78,
    yPct: 76,
    conduitPath: "M 936 319 C 804 319, 732 214, 600 202",
    dur: "3.5s",
    begin: "-1.7s",
  },
];

function CapabilityGlyph({ id }: { readonly id: AgentCapabilityCard["id"] }) {
  switch (id) {
    case "discovery":
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className="size-4.5">
          <rect
            x="3.5"
            y="4.5"
            width="17"
            height="5.5"
            rx="2"
            stroke="currentColor"
            strokeWidth="1.65"
          />
          <circle cx="7" cy="7.25" r="1" fill="currentColor" />
          <path d="M10.2 7.25H17" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <path
            d="M5.5 14H18.5M5.5 18.2H14"
            stroke="currentColor"
            strokeOpacity="0.48"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      );
    case "continuity":
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className="size-4.5">
          <circle cx="5.5" cy="12" r="2.5" stroke="currentColor" strokeWidth="1.65" />
          <circle cx="18.5" cy="6" r="2" stroke="currentColor" strokeWidth="1.65" />
          <circle cx="18.5" cy="12" r="2" stroke="currentColor" strokeWidth="1.65" />
          <circle cx="18.5" cy="18" r="2" stroke="currentColor" strokeWidth="1.65" />
          <path
            d="M8 12H16.5M8 11.2C11.5 11.2 12.2 6 16.5 6M8 12.8C11.5 12.8 12.2 18 16.5 18"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );
    case "recovery":
      return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className="size-4.5">
          <path
            d="M12 4.5V19.5"
            stroke="currentColor"
            strokeOpacity="0.35"
            strokeWidth="1.4"
            strokeDasharray="2 2.5"
            strokeLinecap="round"
          />
          <path
            d="M4.5 14.5C6.8 8.5 17.2 8.5 19.5 14.5"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
          <circle cx="12" cy="10" r="2" fill="currentColor" />
          <path
            d="M16.5 14.5L19.5 14.5L19.5 11.5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}

export function AgentBusSection() {
  const { content, locale } = useLandingI18n();
  const { agentSection } = content;
  const hosts = agentSection.hosts;

  const stageRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [isVisible, setIsVisible] = useState(true);

  // Cleanly pause SVG SMIL `<animateMotion>` and CSS orbital animations when scrolled offscreen
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries[0]?.isIntersecting ?? true;
        setIsVisible(visible);
        const svg = svgRef.current;
        if (
          svg &&
          typeof svg.pauseAnimations === "function" &&
          typeof svg.unpauseAnimations === "function"
        ) {
          if (visible) {
            svg.unpauseAnimations();
          } else {
            svg.pauseAnimations();
          }
        }
      },
      { rootMargin: "140px 0px" },
    );

    observer.observe(stageEl);
    return () => observer.disconnect();
  }, []);

  const handleStagePointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    el.style.setProperty("--bx", `${(event.clientX - rect.left).toFixed(1)}px`);
    el.style.setProperty("--by", `${(event.clientY - rect.top).toFixed(1)}px`);
    el.style.setProperty("--bg", "1");
  }, []);

  const handleStagePointerLeave = useCallback(() => {
    stageRef.current?.style.setProperty("--bg", "0");
  }, []);

  return (
    <section
      id="agent-hosts"
      className="landing-bus relative flex min-h-[100svh] w-full flex-col justify-center overflow-x-clip border-t border-slate-900/[0.06] py-16 lg:py-20 dark:border-white/[0.07]"
    >
      <div className="mx-auto w-full max-w-[1280px] px-4 sm:px-6">
        {/* 1. Commanding Editorial Split Header */}
        <div className="flex flex-col gap-3.5 lg:flex-row lg:items-end lg:justify-between lg:gap-10">
          <h2 className="font-[family-name:var(--font-display)] text-balance text-3xl font-semibold tracking-[-0.032em] text-[#11181e] sm:text-4xl lg:max-w-[56%] lg:text-[2.6rem] lg:leading-[1.12] dark:text-[#F2F7F4]">
            {agentSection.title}
          </h2>
          <p className="text-sm leading-relaxed text-[#54606b] sm:text-[15.5px] lg:max-w-[40%] lg:pb-1 dark:text-[#96A8A0]">
            {agentSection.subtitle}
          </p>
        </div>

        {/* 2. HERO CENTERPIECE: Symmetrical Optical Agent Constellation Around Lorelum */}

        {/* Desktop & Tablet Orbital Constellation Stage */}
        <div
          ref={stageRef}
          onPointerMove={handleStagePointerMove}
          onPointerLeave={handleStagePointerLeave}
          className={`landing-bus-stage relative mt-8 hidden h-[410px] w-full md:block lg:mt-9 lg:h-[430px] ${
            isVisible ? "" : "landing-bus-paused"
          }`}
        >
          <div
            aria-hidden="true"
            className="landing-bus-stage-cursor pointer-events-none absolute inset-0 z-[1]"
          />
          {/* Top-Center Status Pill (Completely Clear of All Conduits & Medallions) */}
          <div className="pointer-events-none absolute left-1/2 top-4 z-20 -translate-x-1/2">
            <span className="landing-bus-hub-pill inline-flex items-center gap-2 whitespace-nowrap px-3.5 py-1 font-mono text-[11px] font-medium tracking-[-0.01em] text-[#116b51] dark:border-[#35B88F]/30 dark:bg-[#121D19]/90 dark:text-[#6EE7B7]">
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-[#24a880] shadow-[0_0_8px_rgba(53,184,143,0.9)] dark:bg-[#4CE0B3]"
              />
              <span>Lorelum · Native Plugin &amp; Hooks</span>
            </span>
          </div>

          {/* Multi-Layer Glowing Fiber-Optic Energy Streams + Orbital Compass Rings */}
          <svg
            ref={svgRef}
            viewBox="0 0 1200 420"
            preserveAspectRatio="none"
            fill="none"
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 h-full w-full"
          >
            <defs>
              <radialGradient
                id="lb-fiber-primary"
                cx="600"
                cy="202"
                r="460"
                gradientUnits="userSpaceOnUse"
              >
                <stop offset="0%" stopColor="#35b88f" stopOpacity="0.96" />
                <stop offset="48%" stopColor="#22a57d" stopOpacity="0.82" />
                <stop offset="100%" stopColor="#168263" stopOpacity="0.38" />
              </radialGradient>
              <radialGradient
                id="lb-fiber-secondary"
                cx="600"
                cy="202"
                r="400"
                gradientUnits="userSpaceOnUse"
              >
                <stop offset="0%" stopColor="#35b88f" stopOpacity="0.84" />
                <stop offset="52%" stopColor="#2b9b78" stopOpacity="0.54" />
                <stop offset="100%" stopColor="#64748b" stopOpacity="0.26" />
              </radialGradient>
              <radialGradient id="lb-pearl-halo" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#d8fff0" stopOpacity="0.95" />
                <stop offset="30%" stopColor="#35b88f" stopOpacity="0.62" />
                <stop offset="68%" stopColor="#168263" stopOpacity="0.16" />
                <stop offset="100%" stopColor="#168263" stopOpacity="0" />
              </radialGradient>
              <radialGradient id="lb-pearl-core" cx="40%" cy="35%" r="60%">
                <stop offset="0%" stopColor="#ffffff" stopOpacity="1" />
                <stop offset="55%" stopColor="#9af4cf" stopOpacity="0.98" />
                <stop offset="100%" stopColor="#1da47c" stopOpacity="0.95" />
              </radialGradient>
            </defs>

            {/* Concentric Architectural Hairline Orbits centered on (600, 202) */}
            <ellipse
              cx="600"
              cy="202"
              rx="132"
              ry="96"
              strokeWidth="1"
              strokeDasharray="3 5"
              vectorEffect="non-scaling-stroke"
              className="landing-bus-orbit-inner"
            />
            <ellipse
              cx="600"
              cy="202"
              rx="300"
              ry="152"
              strokeWidth="1"
              vectorEffect="non-scaling-stroke"
              className="landing-bus-orbit-mid"
            />
            <ellipse
              cx="600"
              cy="202"
              rx="486"
              ry="184"
              strokeWidth="1"
              vectorEffect="non-scaling-stroke"
              className="landing-bus-orbit-outer"
            />

            {/* Precision Cardinal Ticks on Mid Orbital Ring */}
            <line
              x1="300"
              y1="196"
              x2="300"
              y2="208"
              strokeWidth="1"
              vectorEffect="non-scaling-stroke"
              className="landing-bus-orbit-tick"
            />
            <line
              x1="900"
              y1="196"
              x2="900"
              y2="208"
              strokeWidth="1"
              vectorEffect="non-scaling-stroke"
              className="landing-bus-orbit-tick"
            />

            {/* All 7 Multi-Layer Glowing Optical Fibers + Smooth `<animateMotion>` Energy Pearls */}
            {hosts.map((host, idx) => {
              const slot = ORBIT_SLOTS[idx];
              if (!slot) return null;
              const isPrimary = host.tier === "primary";
              const pathId = `lb-orbit-path-${host.id}`;

              return (
                <g key={host.id}>
                  {/* Layer A: Ambient Soft Translucent Emerald Halo */}
                  <path
                    d={slot.conduitPath}
                    strokeWidth={isPrimary ? 5.2 : 3.5}
                    strokeLinecap="round"
                    vectorEffect="non-scaling-stroke"
                    className={
                      isPrimary
                        ? "landing-bus-fiber-halo-primary"
                        : "landing-bus-fiber-halo-secondary"
                    }
                  />

                  {/* Layer B: Crisp Gradient Optical Filament */}
                  <path
                    id={pathId}
                    d={slot.conduitPath}
                    stroke={isPrimary ? "url(#lb-fiber-primary)" : "url(#lb-fiber-secondary)"}
                    strokeWidth={isPrimary ? 1.5 : 1.25}
                    strokeLinecap="round"
                    vectorEffect="non-scaling-stroke"
                  />

                  {/* Layer B2: Tapered Luminous Light Streak Gliding Along Primary Streams */}
                  {isPrimary ? (
                    <path
                      d={slot.conduitPath}
                      pathLength={100}
                      fill="none"
                      stroke="#A7F3D0"
                      strokeWidth="2.1"
                      strokeLinecap="round"
                      strokeDasharray="16 112"
                      strokeDashoffset="16"
                      strokeOpacity="0.82"
                      vectorEffect="non-scaling-stroke"
                    >
                      <animate
                        attributeName="stroke-dashoffset"
                        values="16;-100"
                        dur={slot.dur}
                        begin={slot.begin}
                        repeatCount="indefinite"
                      />
                    </path>
                  ) : null}

                  {/* Layer C: Primary Luminous Energy Pearl Gliding Into Lorelum Core */}
                  <g>
                    <circle r={isPrimary ? 11.5 : 9.5} fill="url(#lb-pearl-halo)" />
                    <circle r={isPrimary ? 3.5 : 2.9} fill="url(#lb-pearl-core)" />
                    <animateMotion
                      dur={slot.dur}
                      begin={slot.begin}
                      repeatCount="indefinite"
                      calcMode="spline"
                      keyTimes="0;1"
                      keySplines="0.32 0 0.22 1"
                    >
                      <mpath href={`#${pathId}`} />
                    </animateMotion>
                  </g>

                  {/* Companion Staggered Pearl on Tier-1 Full-Lifecycle Streams */}
                  {slot.secondBegin ? (
                    <g opacity="0.78">
                      <circle r="8.5" fill="url(#lb-pearl-halo)" />
                      <circle r="2.5" fill="url(#lb-pearl-core)" />
                      <animateMotion
                        dur={slot.dur}
                        begin={slot.secondBegin}
                        repeatCount="indefinite"
                        calcMode="spline"
                        keyTimes="0;1"
                        keySplines="0.32 0 0.22 1"
                      >
                        <mpath href={`#${pathId}`} />
                      </animateMotion>
                    </g>
                  ) : null}
                </g>
              );
            })}
          </svg>

          {/* Exact Center Multi-Ring Lorelum Orbital Core at (50%, 48%) */}
          <div className="pointer-events-none absolute left-1/2 top-[48%] z-20 -translate-x-1/2 -translate-y-1/2">
            {/* Soft Breathing Radial Emerald Aura */}
            <div
              aria-hidden="true"
              className="landing-bus-core-aura absolute -inset-12 rounded-full"
            />

            {/* Precision Rotating Outer Compass Ring */}
            <svg
              viewBox="0 0 144 144"
              fill="none"
              aria-hidden="true"
              className="landing-bus-core-compass absolute left-1/2 top-1/2 size-[138px] -translate-x-1/2 -translate-y-1/2"
            >
              <circle
                cx="72"
                cy="72"
                r="66"
                strokeWidth="1"
                strokeDasharray="18 10 4 10"
                className="landing-bus-compass-ring"
              />
              <circle cx="72" cy="6" r="2" fill="#35b88f" />
              <circle cx="72" cy="138" r="2" fill="#35b88f" />
              <circle cx="6" cy="72" r="1.75" fill="#168263" fillOpacity="0.65" />
              <circle cx="138" cy="72" r="1.75" fill="#168263" fillOpacity="0.65" />
            </svg>

            {/* Official Deep-Forest Solid-Fill Lorelum Core Emblem (Zero White Box Wrapper) */}
            <div className="relative flex items-center justify-center">
              <LorelumMark
                variant="icon-dark"
                className="size-[82px] rounded-[22px] shadow-[0_22px_48px_-12px_rgba(14,96,72,0.5),0_0_0_5px_rgba(53,184,143,0.12)] lg:size-[86px] dark:shadow-[0_22px_54px_-12px_rgba(53,184,143,0.45),0_0_0_5px_rgba(53,184,143,0.18)]"
              />
            </div>
          </div>

          {/* All 7 Sculptural Floating macOS App-Icon Medallions in Official Priority Order */}
          {hosts.map((host, idx) => {
            const slot = ORBIT_SLOTS[idx];
            if (!slot) return null;

            return (
              <div
                key={host.id}
                style={{ left: `${slot.xPct}%`, top: `${slot.yPct}%` }}
                className="absolute z-10 -translate-x-1/2 -translate-y-1/2"
              >
                <Link
                  to="/$lang/docs/$"
                  params={{ lang: locale, _splat: host.docSlug }}
                  className="group relative flex flex-col items-center focus-visible:outline-none"
                >
                  {/* Pure Solid-Fill 60px macOS App-Icon Squircle (Zero White Box or Extra Padding) */}
                  <span className="landing-bus-medallion inline-flex items-center justify-center rounded-[15px] group-hover:-translate-y-1 group-focus-visible:ring-2 group-focus-visible:ring-[#168263] group-focus-visible:ring-offset-2 dark:group-focus-visible:ring-[#4CE0B3] dark:group-focus-visible:ring-offset-[#0C1310]">
                    <AgentIcon hostId={host.id} className="size-[58px] lg:size-[60px]" />
                  </span>

                  {/* Crisp Product Name Floating Cleanly Underneath (Never Shifts Icon Center) */}
                  <span className="pointer-events-none absolute left-1/2 top-full mt-2.5 -translate-x-1/2 whitespace-nowrap text-[13px] font-semibold tracking-[-0.015em] text-[#11181e] transition-colors duration-150 group-hover:text-[#116b51] dark:text-[#E8F2EE] dark:group-hover:text-[#6EE7B7]">
                    {host.name}
                  </span>
                </Link>
              </div>
            );
          })}
        </div>

        {/* Mobile Responsive Constellation (Clean Vertical Core -> 7 Uniform Floating Medallions) */}
        <div className="landing-bus-stage mt-7 px-4 py-6 md:hidden">
          <div className="flex flex-col items-center">
            <span className="landing-bus-hub-pill inline-flex items-center gap-1.5 px-3 py-1 font-mono text-[10.5px] font-medium text-[#116b51] dark:border-[#35B88F]/30 dark:bg-[#121D19]/90 dark:text-[#6EE7B7]">
              <span
                aria-hidden="true"
                className="size-1.5 rounded-full bg-[#24a880] dark:bg-[#4CE0B3]"
              />
              <span>Lorelum · Native Plugin &amp; Hooks</span>
            </span>

            <div className="mt-4 flex items-center justify-center">
              <LorelumMark
                variant="icon-dark"
                className="size-[72px] rounded-[20px] shadow-[0_16px_36px_-12px_rgba(14,96,72,0.48),0_0_0_4px_rgba(53,184,143,0.12)] dark:shadow-[0_18px_42px_-12px_rgba(53,184,143,0.45),0_0_0_4px_rgba(53,184,143,0.18)]"
              />
            </div>

            <span
              aria-hidden="true"
              className="my-3 h-5 w-px bg-gradient-to-b from-[#168263]/50 to-slate-900/10 dark:from-[#35B88F]/60 dark:to-white/10"
            />
          </div>

          <div className="grid grid-cols-3 gap-x-3 gap-y-5 min-[460px]:grid-cols-4">
            {hosts.map((host) => (
              <Link
                key={host.id}
                to="/$lang/docs/$"
                params={{ lang: locale, _splat: host.docSlug }}
                className="group flex flex-col items-center text-center focus-visible:outline-none"
              >
                <span className="landing-bus-medallion inline-flex items-center justify-center rounded-[14px] group-hover:-translate-y-0.5 group-focus-visible:ring-2 group-focus-visible:ring-[#168263] dark:group-focus-visible:ring-[#4CE0B3]">
                  <AgentIcon hostId={host.id} className="size-13" />
                </span>
                <span className="mt-2 whitespace-nowrap text-[12.5px] font-semibold tracking-[-0.015em] text-[#11181e] dark:text-[#E8F2EE] dark:group-hover:text-[#6EE7B7]">
                  {host.name}
                </span>
              </Link>
            ))}
          </div>
        </div>

        {/* 3. Lower 3-Column Native Capabilities Strip (Crisp Spacious Flat Studio Cards) */}
        <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-3">
          {agentSection.capabilities.map((capability) => (
            <article
              key={capability.id}
              className="landing-bus-cap-card flex flex-col justify-between p-5 sm:p-6"
            >
              <div>
                <div className="flex items-center justify-between gap-3">
                  <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-[11px] border border-[#168263]/16 bg-[#edf8f3] text-[#137c65] dark:border-emerald-400/20 dark:bg-emerald-500/[0.12] dark:text-[#4CE0B3]">
                    <CapabilityGlyph id={capability.id} />
                  </span>

                  <span className="inline-flex items-center rounded-full border border-slate-900/[0.07] bg-[#f5f8f7] px-2.5 py-1 font-mono text-[11px] font-medium text-[#137c65] dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-[#9EB3AA]">
                    {capability.badge}
                  </span>
                </div>

                <h3 className="mt-4 font-[family-name:var(--font-display)] text-[17px] font-semibold leading-snug tracking-[-0.02em] text-[#11181e] dark:text-[#F0F6F3]">
                  {capability.title}
                </h3>
                <p className="mt-1.5 text-[13.5px] leading-relaxed text-[#54606b] dark:text-[#92A59D]">
                  {capability.caption}
                </p>
              </div>
            </article>
          ))}
        </div>

        {/* 4. Compact Footnote Bar */}
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 pt-0.5">
          <p className="flex items-center gap-2 text-[13px] text-[#64707c] dark:text-[#869991]">
            <Terminal
              aria-hidden="true"
              className="size-3.5 shrink-0 text-[#168263] dark:text-[#4CE0B3]"
            />
            <span>{agentSection.genericNote}</span>
          </p>

          <Link
            to="/$lang/docs/$"
            params={{ lang: locale, _splat: "agent-setup" }}
            className="group inline-flex items-center gap-1.5 text-[13.5px] font-medium text-[#168263] transition-colors duration-150 hover:text-[#105e48] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#168263] dark:text-[#4CE0B3] dark:hover:text-[#7AF0C7] dark:focus-visible:outline-[#4CE0B3]"
          >
            <span>{agentSection.docsLinkLabel}</span>
            <ArrowRight className="size-3.5 transition-transform duration-200 group-hover:translate-x-0.5" />
          </Link>
        </div>
      </div>
    </section>
  );
}
