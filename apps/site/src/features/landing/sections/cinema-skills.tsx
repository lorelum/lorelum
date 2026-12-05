import { useEffect, useState } from "react";
import { Check, HelpCircle } from "lucide-react";
import { LorelumMark } from "../components/agent-icons";
import { useLandingI18n } from "../i18n/landing-i18n";
import "../styles/cinema-recall-skills.css";

const SKILL_ROTATIONS = [-4.5, 2.8, -2.2, 3.6, -3.2] as const;
const SKILL_OFFSETS_Y = [2, -3, 3, -2, 2] as const;

// Discrete milestone steps triggered once when `active` flips true (0% CPU after 2.1s)
const STAGE_TOKEN_LABELS = ["0.0k", "~1.4k", "~3.0k", "~4.6k", "~5.8k", "~6.2k"] as const;
const STAGE_TOKEN_PCTS = [4, 24, 48, 72, 92, 100] as const;

// SVG path constants shared between stroke paths and `<animateMotion>` pearls
const FAN_PATH_LEFT = "M 150 2 C 232 36, 468 24, 480 54";
const FAN_PATH_RIGHT = "M 810 2 C 728 36, 492 24, 480 54";
const FAN_PATH_INNER_LEFT = "M 308 2 C 350 34, 470 26, 480 54";
const FAN_PATH_INNER_RIGHT = "M 652 2 C 610 34, 490 26, 480 54";
const FAN_PATH_CENTER = "M 480 2 L 480 54";
const LORELUM_BEAM_PATH = "M 6 14 L 412 14";

export function SkillBypassChapter({
  active = true,
  progress: _progress = 0.85,
}: {
  readonly active?: boolean;
  readonly progress?: number;
}) {
  const { content } = useLandingI18n();
  const { skills } = content.cinema;

  const [playId, setPlayId] = useState(0);
  const [stage, setStage] = useState(0);
  const [lorelumHit, setLorelumHit] = useState(false);

  // Lightweight one-shot milestone choreography via 6 setTimeouts (ZERO RAF!)
  useEffect(() => {
    if (!active) {
      setStage(0);
      setLorelumHit(false);
      return;
    }

    setPlayId((n) => n + 1);
    setStage(0);
    setLorelumHit(false);

    const timers = [
      window.setTimeout(() => setStage(1), 250),
      window.setTimeout(() => setLorelumHit(true), 450),
      window.setTimeout(() => setStage(2), 700),
      window.setTimeout(() => setStage(3), 1150),
      window.setTimeout(() => setStage(4), 1600),
      window.setTimeout(() => setStage(5), 2100),
    ];

    return () => {
      for (const id of timers) {
        window.clearTimeout(id);
      }
    };
  }, [active]);

  const legacyDone = stage >= 5;
  const isLegacyBusy = active && stage >= 1 && stage < 5;
  const legacyPct = STAGE_TOKEN_PCTS[stage] ?? 4;
  const legacyTokensLabel = STAGE_TOKEN_LABELS[stage] ?? "0.0k";

  return (
    <div
      data-active={active ? "true" : "false"}
      className="landing-c12 landing-c12-skills-stage relative flex h-full min-h-0 w-full flex-col justify-between overflow-hidden bg-transparent px-6 py-6 sm:px-10 sm:py-8"
    >
      {/* QUIET TOP HEADER */}
      <div className="relative z-20 flex flex-wrap items-center gap-2 text-[13px]">
        <span className="font-semibold text-[#2d3c46] dark:text-[#E8F1ED]">
          {skills.legacyLaneLabel}
        </span>
        <span className="hidden text-slate-300 sm:inline dark:text-white/20">·</span>
        <span className="text-[#6f7e8a] dark:text-[#8E9F97]">{skills.legacyWarning}</span>
      </div>

      {/* =================================================================== */}
      {/* UPPER OPEN ZONE: Floating Flat Skill Cards + Living Amber Detour    */}
      {/* =================================================================== */}
      <div className="relative z-10 flex flex-col items-center">
        {/* 5 Airy Flat Translucent Skill Cards from content.skills.legacySkills */}
        <div className="flex flex-wrap items-center justify-center gap-2.5 sm:gap-4">
          {skills.legacySkills.map((label, idx) => {
            const rotate = SKILL_ROTATIONS[idx % SKILL_ROTATIONS.length] ?? 0;
            const offsetY = SKILL_OFFSETS_Y[idx % SKILL_OFFSETS_Y.length] ?? 0;
            const shiftY = isLegacyBusy ? offsetY + (idx % 2 === 0 ? -2 : 2) : offsetY;
            return (
              <div
                key={label}
                style={{ transform: `translate3d(0, ${shiftY}px, 0) rotate(${rotate}deg)` }}
                className={`landing-c12-skill-float rounded-[16px] px-4 py-2.5 text-[13px] font-medium tracking-[-0.01em] text-[#2c3940] transition-[transform,box-shadow] duration-300 select-none sm:px-5 sm:py-3 sm:text-[13.5px] dark:text-[#B9C7C0] ${
                  isLegacyBusy ? "landing-c12-skill-float-busy" : ""
                }`}
              >
                {label}
              </div>
            );
          })}
        </div>

        {/* Pure SVG Dotted Detour Path + Smooth Animated Amber Orb via <animateMotion> */}
        <div className="relative mt-6 w-full max-w-[920px]">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-5 inset-y-0 z-0 hidden lg:block"
          >
            <svg
              key={`legacy-svg-${playId}`}
              viewBox="0 0 880 28"
              className="h-full w-full overflow-visible"
            >
              <defs>
                <linearGradient id="landing-c12-legacy-grad" x1="0%" y1="0%" x2="100%" y2="0%">
                  <stop offset="0%" stopColor="#d97706" stopOpacity="0.18" />
                  <stop offset="70%" stopColor="#d97706" stopOpacity="0.58" />
                  <stop offset="100%" stopColor="#f59e0b" stopOpacity="0.92" />
                </linearGradient>
                <radialGradient id="landing-c12-amber-orb-halo" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="#fbbf24" stopOpacity="0.9" />
                  <stop offset="45%" stopColor="#f59e0b" stopOpacity="0.4" />
                  <stop offset="100%" stopColor="#f59e0b" stopOpacity="0" />
                </radialGradient>
              </defs>

              {/* Subtle dotted baseline */}
              <path
                d="M 0 14 L 880 14"
                fill="none"
                stroke="rgba(120, 140, 152, 0.34)"
                strokeWidth="1.5"
                strokeDasharray="2 7"
                className={isLegacyBusy ? "landing-c12-svg-dash-drift" : ""}
              />

              {/* Warm amber progressive trace + animated gliding amber orb */}
              {active ? (
                <g>
                  <path
                    d="M 0 14 L 880 14"
                    pathLength={100}
                    fill="none"
                    stroke="url(#landing-c12-legacy-grad)"
                    strokeWidth="2"
                    strokeLinecap="round"
                    className="landing-c12-svg-legacy-trace"
                  />
                  <g opacity="0">
                    <circle r="11" fill="url(#landing-c12-amber-orb-halo)" />
                    <circle r="3.6" fill="#f59e0b" />
                    <circle r="1.5" fill="#fffbeb" />
                    <animate
                      attributeName="opacity"
                      from="0"
                      to="1"
                      dur="0.08s"
                      begin="0.15s"
                      fill="freeze"
                    />
                    <animateMotion
                      dur="1.95s"
                      begin="0.15s"
                      fill="freeze"
                      calcMode="spline"
                      keyTimes="0;1"
                      keySplines="0.37 0 0.63 1"
                      path="M 0 14 L 880 14"
                    />
                  </g>
                </g>
              ) : null}
            </svg>
          </div>

          <div className="relative z-10 flex flex-wrap items-center justify-center gap-2.5 lg:flex-nowrap lg:justify-between lg:gap-3">
            {skills.legacyNodes.map((node, idx) => {
              const stepNum = idx + 1;
              const isCurrent = !legacyDone && stage === stepNum;
              const isPassed = legacyDone || stage > stepNum;
              return (
                <div
                  key={node}
                  className={`landing-c12-detour-chip inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-4 py-2 font-mono text-[12px] font-medium ${
                    isCurrent
                      ? "landing-c12-detour-chip-active -translate-y-0.5 text-[#8a4d0e] dark:text-amber-200"
                      : isPassed
                        ? "landing-c12-detour-chip-passed text-[#694d2e] dark:text-amber-200/80"
                        : "text-[#586672] dark:text-[#96A9A0]"
                  }`}
                >
                  <span
                    className={`size-1.5 shrink-0 rounded-full transition-colors duration-200 ${
                      isCurrent
                        ? "bg-amber-500 shadow-[0_0_6px_rgba(245,158,11,0.85)] dark:bg-amber-400"
                        : isPassed
                          ? "bg-amber-400/75"
                          : "bg-slate-300 dark:bg-white/25"
                    }`}
                  />
                  <span>{node}</span>
                </div>
              );
            })}

            {/* Uncertain Endpoint Pill */}
            <div
              className={`landing-c12-detour-end inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-4 py-2 text-[12px] font-medium ${
                legacyDone
                  ? "landing-c12-detour-end-warn text-[#8c4f12] opacity-100 dark:text-amber-200/90"
                  : "text-[#6d7a86] opacity-72 dark:text-[#8E9F97]"
              }`}
            >
              <HelpCircle
                className={`size-3.5 shrink-0 transition-colors duration-200 ${
                  legacyDone
                    ? "text-amber-600 dark:text-amber-400"
                    : "text-slate-400 dark:text-[#70827a]"
                }`}
              />
              <span>{skills.legacyEnd}</span>
            </div>
          </div>
        </div>

        {/* Understated Legacy Token Bloat Meter (Locked Fixed-Width Tabular Readout) */}
        <div className="mt-3.5 flex items-center gap-3 text-xs text-[#73808c] dark:text-[#8E9F97]">
          <div className="h-[3px] w-24 overflow-hidden rounded-full bg-slate-900/[0.08] dark:bg-white/[0.1]">
            <div
              style={{ width: `${legacyPct}%` }}
              className="h-full rounded-full bg-amber-500/80 transition-[width] duration-300 ease-out dark:bg-amber-400/80"
            />
          </div>
          <span className="inline-block w-[46px] text-right font-mono tabular-nums text-[#8c5a20] dark:text-amber-300/90">
            {legacyTokensLabel}
          </span>
          <span className="text-slate-300 dark:text-white/20">·</span>
          <span className="font-mono">{skills.legacyMetric}</span>
        </div>
      </div>

      {/* =================================================================== */}
      {/* MIDDLE BRIDGE: Multi-Layer Glowing Emerald Optical Fan + Pearls     */}
      {/* =================================================================== */}
      <div
        aria-hidden="true"
        className="relative z-10 my-0.5 flex h-14 w-full items-center justify-center"
      >
        <svg
          key={`fan-svg-${playId}`}
          viewBox="0 0 960 56"
          className={`h-full w-full max-w-[960px] overflow-visible ${
            active ? "landing-c12-filament-glow" : "opacity-60"
          }`}
        >
          <defs>
            <linearGradient id="landing-c12-wing-left" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#65d5a5" stopOpacity="0" />
              <stop offset="42%" stopColor="#35b88f" stopOpacity="0.6" />
              <stop offset="100%" stopColor="#168263" stopOpacity="0.9" />
            </linearGradient>
            <linearGradient id="landing-c12-wing-right" x1="100%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="#65d5a5" stopOpacity="0" />
              <stop offset="42%" stopColor="#35b88f" stopOpacity="0.6" />
              <stop offset="100%" stopColor="#168263" stopOpacity="0.9" />
            </linearGradient>
            <linearGradient id="landing-c12-axis-grad" x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="#65d5a5" stopOpacity="0" />
              <stop offset="42%" stopColor="#35b88f" stopOpacity="0.65" />
              <stop offset="100%" stopColor="#168263" stopOpacity="0.95" />
            </linearGradient>
            <radialGradient id="landing-c12-pearl-halo" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="0.95" />
              <stop offset="42%" stopColor="#65d5a5" stopOpacity="0.72" />
              <stop offset="100%" stopColor="#35b88f" stopOpacity="0" />
            </radialGradient>
          </defs>

          {/* Soft wide glowing outer halo strokes (ZERO feGaussianBlur) */}
          <path
            d={FAN_PATH_LEFT}
            fill="none"
            stroke="url(#landing-c12-wing-left)"
            strokeOpacity="0.28"
            strokeWidth="7"
            strokeLinecap="round"
          />
          <path
            d={FAN_PATH_RIGHT}
            fill="none"
            stroke="url(#landing-c12-wing-right)"
            strokeOpacity="0.28"
            strokeWidth="7"
            strokeLinecap="round"
          />
          <path
            d={FAN_PATH_CENTER}
            fill="none"
            stroke="url(#landing-c12-axis-grad)"
            strokeOpacity="0.24"
            strokeWidth="6"
            strokeLinecap="round"
          />

          {/* Crisp luminous emerald core curves */}
          <path
            d={FAN_PATH_LEFT}
            fill="none"
            stroke="url(#landing-c12-wing-left)"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
          <path
            d={FAN_PATH_RIGHT}
            fill="none"
            stroke="url(#landing-c12-wing-right)"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
          <path
            d={FAN_PATH_INNER_LEFT}
            fill="none"
            stroke="url(#landing-c12-wing-left)"
            strokeOpacity="0.52"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
          <path
            d={FAN_PATH_INNER_RIGHT}
            fill="none"
            stroke="url(#landing-c12-wing-right)"
            strokeOpacity="0.52"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
          <path
            d={FAN_PATH_CENTER}
            fill="none"
            stroke="url(#landing-c12-axis-grad)"
            strokeWidth="1.75"
            strokeLinecap="round"
          />

          {/* Delicate drifting convergence pearls via pure SVG <animateMotion> (gated by active) */}
          {active ? (
            <g>
              <g opacity="0">
                <circle r="7.5" fill="url(#landing-c12-pearl-halo)" />
                <circle r="2.1" fill="#ecfdf5" />
                <animate
                  attributeName="opacity"
                  values="0;0.95;0.95;0"
                  keyTimes="0;0.12;0.88;1"
                  dur="2.6s"
                  begin="0s"
                  repeatCount="indefinite"
                />
                <animateMotion
                  dur="2.6s"
                  begin="0s"
                  repeatCount="indefinite"
                  path={FAN_PATH_LEFT}
                />
              </g>
              <g opacity="0">
                <circle r="7.5" fill="url(#landing-c12-pearl-halo)" />
                <circle r="2.1" fill="#ecfdf5" />
                <animate
                  attributeName="opacity"
                  values="0;0.95;0.95;0"
                  keyTimes="0;0.12;0.88;1"
                  dur="2.6s"
                  begin="0.9s"
                  repeatCount="indefinite"
                />
                <animateMotion
                  dur="2.6s"
                  begin="0.9s"
                  repeatCount="indefinite"
                  path={FAN_PATH_RIGHT}
                />
              </g>
              <g opacity="0">
                <circle r="6" fill="url(#landing-c12-pearl-halo)" />
                <circle r="1.8" fill="#ecfdf5" />
                <animate
                  attributeName="opacity"
                  values="0;0.9;0.9;0"
                  keyTimes="0;0.14;0.86;1"
                  dur="2.2s"
                  begin="0.45s"
                  repeatCount="indefinite"
                />
                <animateMotion
                  dur="2.2s"
                  begin="0.45s"
                  repeatCount="indefinite"
                  path={FAN_PATH_INNER_LEFT}
                />
              </g>
              <g opacity="0">
                <circle r="6" fill="url(#landing-c12-pearl-halo)" />
                <circle r="1.8" fill="#ecfdf5" />
                <animate
                  attributeName="opacity"
                  values="0;0.9;0.9;0"
                  keyTimes="0;0.14;0.86;1"
                  dur="2.2s"
                  begin="1.35s"
                  repeatCount="indefinite"
                />
                <animateMotion
                  dur="2.2s"
                  begin="1.35s"
                  repeatCount="indefinite"
                  path={FAN_PATH_INNER_RIGHT}
                />
              </g>
              <g opacity="0">
                <circle r="6.5" fill="url(#landing-c12-pearl-halo)" />
                <circle r="2" fill="#ffffff" />
                <animate
                  attributeName="opacity"
                  values="0;0.95;0.95;0"
                  keyTimes="0;0.14;0.86;1"
                  dur="1.8s"
                  begin="0.2s"
                  repeatCount="indefinite"
                />
                <animateMotion
                  dur="1.8s"
                  begin="0.2s"
                  repeatCount="indefinite"
                  path={FAN_PATH_CENTER}
                />
              </g>
            </g>
          ) : null}
        </svg>

        <span
          className={`pointer-events-none absolute bottom-0 left-1/2 size-12 -translate-x-1/2 translate-y-2 rounded-full bg-[radial-gradient(circle,rgba(101,213,165,0.62)_0%,rgba(53,184,143,0.22)_50%,transparent_76%)] ${
            active ? "landing-c12-filament-glow" : "opacity-50"
          }`}
        />
      </div>

      {/* =================================================================== */}
      {/* LOWER FOCAL ZONE: Flat Translucent Lorelum Bar + Fiber-Optic Beam   */}
      {/* =================================================================== */}
      <div className="relative z-20 flex flex-col items-center gap-3">
        <div className="relative w-full max-w-[1080px]">
          {/* Soft Radiant Emerald Aura Directly Beneath Lorelum Bar */}
          <div
            aria-hidden="true"
            className="landing-c12-lorelum-aura pointer-events-none absolute -inset-x-6 -inset-y-4 z-0 rounded-full"
          />

          <div className="landing-c12-lorelum-glassbar relative z-10 w-full overflow-hidden rounded-[24px] px-5 py-4 sm:px-7 sm:py-5">
            {/* Crisp Diagonal Specular Light Sheen on Arrival (450ms) */}
            {lorelumHit ? (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 overflow-hidden rounded-[24px]"
              >
                <div
                  key={`bar-sheen-${playId}`}
                  className="landing-c12-sheen-bar absolute inset-y-0 left-0"
                />
              </div>
            ) : null}

            <div className="relative z-10 grid grid-cols-1 items-center gap-4 lg:grid-cols-[148px_1fr_auto] lg:gap-6">
              {/* LEFT: Clean Flat Lorelum Mark + 1 Thin Entry */}
              <div className="flex items-center justify-center gap-3 lg:justify-start">
                <LorelumMark className="size-10 shrink-0" />
                <span className="whitespace-nowrap text-[15.5px] font-semibold tracking-[-0.015em] text-[#11181c] dark:text-[#ECF5F1]">
                  {skills.lorelumEntryLabel}
                </span>
              </div>

              {/* CENTER: Floating Caption + Lush Fiber-Optic Beam & 3 Streaking Energy Orbs */}
              <div className="flex min-w-0 flex-col items-center">
                <span className="mb-1 max-w-full truncate text-center text-[12.5px] font-medium text-[#244e41] sm:text-[13px] dark:text-[#9CD4C0]">
                  {skills.lorelumBeamLabel}
                </span>

                <div className="relative h-7 w-full">
                  <svg
                    key={`lorelum-svg-${playId}`}
                    aria-hidden="true"
                    viewBox="0 0 420 28"
                    className="h-full w-full overflow-visible"
                  >
                    <defs>
                      <linearGradient id="landing-c12-beam-outer" x1="0%" y1="0%" x2="100%" y2="0%">
                        <stop offset="0%" stopColor="#35b88f" stopOpacity="0.14" />
                        <stop offset="55%" stopColor="#35b88f" stopOpacity="0.34" />
                        <stop offset="100%" stopColor="#65d5a5" stopOpacity="0.46" />
                      </linearGradient>
                      <linearGradient id="landing-c12-beam-mid" x1="0%" y1="0%" x2="100%" y2="0%">
                        <stop offset="0%" stopColor="#168263" stopOpacity="0.65" />
                        <stop offset="50%" stopColor="#35b88f" stopOpacity="1" />
                        <stop offset="100%" stopColor="#65d5a5" stopOpacity="1" />
                      </linearGradient>
                      <linearGradient
                        id="landing-c12-beam-incand"
                        x1="0%"
                        y1="0%"
                        x2="100%"
                        y2="0%"
                      >
                        <stop offset="0%" stopColor="#d1fae5" stopOpacity="0.7" />
                        <stop offset="50%" stopColor="#ffffff" stopOpacity="0.96" />
                        <stop offset="100%" stopColor="#ecfdf5" stopOpacity="0.9" />
                      </linearGradient>
                      <radialGradient id="landing-c12-energy-orb" cx="50%" cy="50%" r="50%">
                        <stop offset="0%" stopColor="#ffffff" stopOpacity="1" />
                        <stop offset="35%" stopColor="#8ef5c8" stopOpacity="0.9" />
                        <stop offset="68%" stopColor="#35b88f" stopOpacity="0.36" />
                        <stop offset="100%" stopColor="#35b88f" stopOpacity="0" />
                      </radialGradient>
                    </defs>

                    {/* Subtle optical guide channel */}
                    <path
                      d={LORELUM_BEAM_PATH}
                      fill="none"
                      stroke="rgba(53, 184, 143, 0.2)"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                    />

                    {/* Multi-layer glowing emerald fiber-optic beam (0.45s zip + 3 streaking orbs) */}
                    {active ? (
                      <g>
                        {/* Outer wide emerald glow sheath */}
                        <path
                          d={LORELUM_BEAM_PATH}
                          pathLength={100}
                          fill="none"
                          stroke="url(#landing-c12-beam-outer)"
                          strokeWidth="12"
                          strokeLinecap="round"
                          className="landing-c12-svg-lorelum-beam"
                        />
                        {/* Focused vibrant emerald mid stream */}
                        <path
                          d={LORELUM_BEAM_PATH}
                          pathLength={100}
                          fill="none"
                          stroke="url(#landing-c12-beam-mid)"
                          strokeWidth="4.4"
                          strokeLinecap="round"
                          className="landing-c12-svg-lorelum-beam"
                        />
                        {/* Bright incandescent mint-white inner core */}
                        <path
                          d={LORELUM_BEAM_PATH}
                          pathLength={100}
                          fill="none"
                          stroke="url(#landing-c12-beam-incand)"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          className="landing-c12-svg-lorelum-beam"
                        />

                        {/* 3 rapid luminous mint-white energy orbs streaking across via <animateMotion> */}
                        <g opacity="0">
                          <circle r="11" fill="url(#landing-c12-energy-orb)" />
                          <circle r="3.2" fill="#ffffff" />
                          <animate
                            attributeName="opacity"
                            values="0;1;1;0"
                            keyTimes="0;0.1;0.88;1"
                            dur="1.35s"
                            begin="0.42s"
                            repeatCount="indefinite"
                          />
                          <animateMotion
                            dur="1.35s"
                            begin="0.42s"
                            repeatCount="indefinite"
                            path={LORELUM_BEAM_PATH}
                          />
                        </g>
                        <g opacity="0">
                          <circle r="11" fill="url(#landing-c12-energy-orb)" />
                          <circle r="3.2" fill="#ffffff" />
                          <animate
                            attributeName="opacity"
                            values="0;1;1;0"
                            keyTimes="0;0.1;0.88;1"
                            dur="1.35s"
                            begin="0.87s"
                            repeatCount="indefinite"
                          />
                          <animateMotion
                            dur="1.35s"
                            begin="0.87s"
                            repeatCount="indefinite"
                            path={LORELUM_BEAM_PATH}
                          />
                        </g>
                        <g opacity="0">
                          <circle r="11" fill="url(#landing-c12-energy-orb)" />
                          <circle r="3.2" fill="#ffffff" />
                          <animate
                            attributeName="opacity"
                            values="0;1;1;0"
                            keyTimes="0;0.1;0.88;1"
                            dur="1.35s"
                            begin="1.32s"
                            repeatCount="indefinite"
                          />
                          <animateMotion
                            dur="1.35s"
                            begin="1.32s"
                            repeatCount="indefinite"
                            path={LORELUM_BEAM_PATH}
                          />
                        </g>
                      </g>
                    ) : null}

                    {/* Crisp minimal arrowhead */}
                    <path
                      d="M 407 9.5 L 414 14 L 407 18.5"
                      fill="none"
                      stroke={lorelumHit ? "#35b88f" : "rgba(53, 184, 143, 0.36)"}
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </div>
              </div>

              {/* RIGHT: Flat Emerald-Tinted Frosted Hit Pill (Full Title Never Truncates) */}
              <div className="relative flex justify-center lg:justify-end">
                {lorelumHit ? (
                  <div
                    key={`ripple-${playId}`}
                    aria-hidden="true"
                    className="landing-c12-soft-ripple pointer-events-none absolute -inset-0.5 rounded-[18px]"
                  />
                ) : null}

                <div
                  className={`landing-c12-hit-pill flex items-center gap-3 rounded-[16px] px-4 py-3 ${
                    lorelumHit ? "landing-c12-hit-pill-locked opacity-100" : "opacity-65"
                  }`}
                >
                  <span
                    className={`flex size-6 shrink-0 items-center justify-center rounded-full transition-colors duration-200 ${
                      lorelumHit
                        ? "bg-[#168263] text-white shadow-[0_0_12px_rgba(53,184,143,0.65)] dark:bg-[#22b588] dark:text-[#071a14]"
                        : "bg-emerald-500/15 text-[#168263] dark:bg-emerald-400/15 dark:text-[#6EE7B7]"
                    }`}
                  >
                    <Check className="size-3.5" strokeWidth={2.6} />
                  </span>
                  <div className="text-left">
                    <div className="text-[14px] font-semibold leading-snug tracking-[-0.015em] text-[#0f5c47] sm:whitespace-nowrap dark:text-[#7AF0C7]">
                      {skills.lorelumHitTitle}
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-[#4c6c61] sm:whitespace-nowrap dark:text-[#96B8AA]">
                      {skills.lorelumHitMeta}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Serene Centered Efficiency Footer */}
        <div className="inline-flex items-center gap-2 font-mono text-xs font-medium text-[#167359] dark:text-[#6EE7B7]">
          <span className="size-1.5 rounded-full bg-[#35b88f] dark:bg-[#4CE0B3]" />
          <span>{skills.lorelumMetric}</span>
        </div>
      </div>
    </div>
  );
}
