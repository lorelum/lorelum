import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Check, FileCode2, FolderGit2, GitPullRequest } from "lucide-react";
import { LorelumMark } from "../components/agent-icons";
import { useLandingI18n } from "../i18n/landing-i18n";
import "../styles/cinema-review-team.css";

interface BeamAnchor {
  readonly x: number;
  readonly y: number;
}

interface SvgBeamPath {
  readonly id: string;
  readonly d: string;
  readonly roseEnd: boolean;
}

interface BeamSvgLayout {
  readonly width: number;
  readonly height: number;
  readonly paths: readonly SvgBeamPath[];
}

export interface TwinBeamCrChapterProps {
  readonly active?: boolean;
  readonly progress?: number;
}

const TS_KEYWORDS = new Set(["async", "function", "const", "let", "var", "await", "return"]);
const TS_TYPES = new Set(["Message", "Payment", "Promise", "void"]);
const TS_CALLS = new Set(["handle", "parse", "commitPayment", "ack"]);

function buildCubicPath(from: BeamAnchor, to: BeamAnchor): string {
  const dx = to.x - from.x;
  const cx1 = from.x + dx * 0.46;
  const cx2 = to.x - dx * 0.46;
  return `M ${from.x.toFixed(1)} ${from.y.toFixed(1)} C ${cx1.toFixed(1)} ${from.y.toFixed(1)}, ${cx2.toFixed(1)} ${to.y.toFixed(1)}, ${to.x.toFixed(1)} ${to.y.toFixed(1)}`;
}

function renderSyntaxTokens(raw: string): ReactNode[] {
  const commentIdx = raw.indexOf("//");
  const codePart = commentIdx >= 0 ? raw.slice(0, commentIdx) : raw;
  const commentPart = commentIdx >= 0 ? raw.slice(commentIdx) : "";

  const nodes: ReactNode[] = [];
  const tokenRegex = /([A-Za-z_][A-Za-z0-9_]*|\s+|[()[\]{}:;.,=+-]+)/g;
  let match: RegExpExecArray | null = tokenRegex.exec(codePart);
  let idx = 0;

  while (match !== null) {
    const token = match[0];
    idx += 1;
    if (/^\s+$/.test(token)) {
      nodes.push(<span key={`ws-${idx}`}>{token}</span>);
    } else if (TS_KEYWORDS.has(token)) {
      nodes.push(
        <span key={`kw-${idx}`} className="text-[#c4b5fd]">
          {token}
        </span>,
      );
    } else if (TS_TYPES.has(token)) {
      nodes.push(
        <span key={`ty-${idx}`} className="text-[#7dd3fc]">
          {token}
        </span>,
      );
    } else if (TS_CALLS.has(token)) {
      nodes.push(
        <span key={`fn-${idx}`} className="text-[#86efac]">
          {token}
        </span>,
      );
    } else if (/^[()[\]{}:;.,=+-]+$/.test(token)) {
      nodes.push(
        <span key={`op-${idx}`} className="text-[#7c948e]">
          {token}
        </span>,
      );
    } else {
      nodes.push(
        <span key={`id-${idx}`} className="text-[#e7f1ee]">
          {token}
        </span>,
      );
    }
    match = tokenRegex.exec(codePart);
  }

  if (commentPart) {
    nodes.push(
      <span key="comment" className="italic text-[#75928a]">
        {commentPart}
      </span>,
    );
  }

  return nodes;
}

export function TwinBeamCrChapter({ active = true }: TwinBeamCrChapterProps) {
  const { content, locale } = useLandingI18n();
  const { review } = content.cinema;

  const [locked, setLocked] = useState<boolean>(active);
  const [svgLayout, setSvgLayout] = useState<BeamSvgLayout | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const prismLeftPortRef = useRef<HTMLSpanElement>(null);
  const prismRightPortRef = useRef<HTMLSpanElement>(null);
  const codeTargetPortRef = useRef<HTMLSpanElement>(null);
  const diffPortMapRef = useRef<Map<number, HTMLSpanElement>>(new Map());

  useEffect(() => {
    if (!active) {
      setLocked(false);
      return;
    }

    setLocked(false);
    const lockTimer = window.setTimeout(() => setLocked(true), 640);
    return () => window.clearTimeout(lockTimer);
  }, [active]);

  const measureSvgBeams = useCallback(() => {
    const stageEl = stageRef.current;
    const leftPortEl = prismLeftPortRef.current;
    const rightPortEl = prismRightPortRef.current;
    if (!stageEl || !leftPortEl || !rightPortEl) return;

    const stageRect = stageEl.getBoundingClientRect();
    if (stageRect.width <= 0 || stageRect.height <= 0) return;

    const rel = (el: Element): BeamAnchor => {
      const r = el.getBoundingClientRect();
      return {
        x: r.left - stageRect.left + r.width * 0.5,
        y: r.top - stageRect.top + r.height * 0.5,
      };
    };

    const prismLeft = rel(leftPortEl);
    const prismRight = rel(rightPortEl);

    if (stageRect.width < 920 || prismRight.x <= prismLeft.x + 80) {
      setSvgLayout(null);
      return;
    }

    const paths: SvgBeamPath[] = [];

    if (codeTargetPortRef.current) {
      paths.push({
        id: "left-code",
        d: buildCubicPath(prismLeft, rel(codeTargetPortRef.current)),
        roseEnd: false,
      });
    }

    for (const line of review.reviewLines) {
      const el = diffPortMapRef.current.get(line.id);
      if (el) {
        paths.push({
          id: `right-diff-${line.id}`,
          d: buildCubicPath(prismRight, rel(el)),
          roseEnd: line.kind === "removed",
        });
      }
    }

    setSvgLayout({
      width: stageRect.width,
      height: stageRect.height,
      paths,
    });
  }, [review.reviewLines]);

  // Measure SVG beam paths strictly on mount & resize (zero continuous JS RAF!)
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;

    measureSvgBeams();
    const ro = new ResizeObserver(measureSvgBeams);
    ro.observe(stageEl);
    return () => ro.disconnect();
  }, [measureSvgBeams]);

  return (
    <div
      ref={stageRef}
      data-active={active ? "true" : "false"}
      className="landing-review-canvas relative flex h-full w-full items-center overflow-y-auto bg-transparent p-5 sm:p-7 lg:overflow-hidden lg:px-9 lg:py-8"
    >
      {/* Subtle Theme-Paired Diagonal Emerald Light Ribbons (Zero Blur Filter) */}
      <div
        aria-hidden="true"
        className="landing-silk-ribbon-primary pointer-events-none absolute -top-16 -left-32 z-0 h-56 w-[600px] origin-center -rotate-[32deg]"
      />
      <div
        aria-hidden="true"
        className="landing-silk-ribbon-secondary pointer-events-none absolute -right-32 -bottom-16 z-0 h-56 w-[580px] origin-center -rotate-[32deg]"
      />

      {/* Lush Multi-Layer SVG Twin Beams + Native animateMotion Glowing Photon Pearls */}
      {svgLayout ? (
        <svg
          aria-hidden="true"
          viewBox={`0 0 ${svgLayout.width} ${svgLayout.height}`}
          className="pointer-events-none absolute inset-0 z-[2] h-full w-full overflow-visible"
        >
          <defs>
            <linearGradient id="landing-beam-emerald-l" x1="100%" y1="50%" x2="0%" y2="50%">
              <stop
                offset="0%"
                style={{ stopColor: "var(--lc-beam-em-start)" }}
                stopOpacity="0.96"
              />
              <stop offset="52%" style={{ stopColor: "var(--lc-beam-em-mid)" }} stopOpacity="0.9" />
              <stop
                offset="100%"
                style={{ stopColor: "var(--lc-beam-em-end)" }}
                stopOpacity="0.96"
              />
            </linearGradient>
            <linearGradient id="landing-beam-emerald-r" x1="0%" y1="50%" x2="100%" y2="50%">
              <stop
                offset="0%"
                style={{ stopColor: "var(--lc-beam-em-start)" }}
                stopOpacity="0.96"
              />
              <stop offset="52%" style={{ stopColor: "var(--lc-beam-em-mid)" }} stopOpacity="0.9" />
              <stop
                offset="100%"
                style={{ stopColor: "var(--lc-beam-em-end)" }}
                stopOpacity="0.96"
              />
            </linearGradient>
            <linearGradient id="landing-beam-rose-r" x1="0%" y1="50%" x2="100%" y2="50%">
              <stop
                offset="0%"
                style={{ stopColor: "var(--lc-beam-em-start)" }}
                stopOpacity="0.95"
              />
              <stop
                offset="48%"
                style={{ stopColor: "var(--lc-beam-rose-mid)" }}
                stopOpacity="0.82"
              />
              <stop
                offset="100%"
                style={{ stopColor: "var(--lc-beam-rose-end)" }}
                stopOpacity="0.96"
              />
            </linearGradient>
            <radialGradient id="landing-pearl-emerald">
              <stop offset="0%" style={{ stopColor: "var(--lc-pearl-em-core)" }} stopOpacity="1" />
              <stop
                offset="34%"
                style={{ stopColor: "var(--lc-pearl-em-mid)" }}
                stopOpacity="0.9"
              />
              <stop
                offset="70%"
                style={{ stopColor: "var(--lc-pearl-em-outer)" }}
                stopOpacity="0.34"
              />
              <stop
                offset="100%"
                style={{ stopColor: "var(--lc-pearl-em-outer)" }}
                stopOpacity="0"
              />
            </radialGradient>
            <radialGradient id="landing-pearl-rose">
              <stop offset="0%" style={{ stopColor: "var(--lc-pearl-em-core)" }} stopOpacity="1" />
              <stop
                offset="34%"
                style={{ stopColor: "var(--lc-pearl-rose-mid)" }}
                stopOpacity="0.9"
              />
              <stop
                offset="70%"
                style={{ stopColor: "var(--lc-pearl-rose-outer)" }}
                stopOpacity="0.34"
              />
              <stop
                offset="100%"
                style={{ stopColor: "var(--lc-pearl-rose-outer)" }}
                stopOpacity="0"
              />
            </radialGradient>
          </defs>

          {svgLayout.paths.map((beam, idx) => {
            const isLeft = beam.id === "left-code";
            const strokeUrl = isLeft
              ? "url(#landing-beam-emerald-l)"
              : beam.roseEnd
                ? "url(#landing-beam-rose-r)"
                : "url(#landing-beam-emerald-r)";
            const ribbonColor = beam.roseEnd
              ? "var(--lc-beam-ribbon-rose)"
              : "var(--lc-beam-ribbon-em)";
            const pearlFill = beam.roseEnd
              ? "url(#landing-pearl-rose)"
              : "url(#landing-pearl-emerald)";
            const durationSec = isLeft ? "2.15s" : `${(2.2 + idx * 0.16).toFixed(2)}s`;

            return (
              <g key={beam.id}>
                {/* Subtle resting fiber guide */}
                <path
                  d={beam.d}
                  fill="none"
                  style={{ stroke: "var(--lc-beam-guide)" }}
                  strokeWidth="1"
                  strokeLinecap="round"
                />
                {/* Soft wide translucent emerald/rose glow ribbon (strokeWidth 6.5, opacity 0.24) */}
                <path
                  d={beam.d}
                  pathLength={100}
                  fill="none"
                  style={{ stroke: ribbonColor }}
                  strokeOpacity="0.24"
                  strokeWidth="6.5"
                  strokeLinecap="round"
                  className="landing-beam-draw"
                />
                {/* Razor-sharp luminous core filament (strokeWidth 1.8) */}
                <path
                  d={beam.d}
                  pathLength={100}
                  fill="none"
                  stroke={strokeUrl}
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  className="landing-beam-draw"
                />

                {/* Bright glowing photon pearls gliding continuously via native SVG animateMotion */}
                {active ? (
                  <>
                    <g className="landing-photon-pearl">
                      <circle r="8" fill={pearlFill} />
                      <circle r="2.1" fill="#ffffff" />
                      <animateMotion
                        path={beam.d}
                        dur={durationSec}
                        begin={`${(0.65 + idx * 0.22).toFixed(2)}s`}
                        repeatCount="indefinite"
                      />
                    </g>
                    {isLeft ? (
                      <g className="landing-photon-pearl">
                        <circle r="7" fill={pearlFill} />
                        <circle r="1.8" fill="#ffffff" />
                        <animateMotion
                          path={beam.d}
                          dur={durationSec}
                          begin="1.72s"
                          repeatCount="indefinite"
                        />
                      </g>
                    ) : null}
                  </>
                ) : null}
              </g>
            );
          })}
        </svg>
      ) : null}

      {/* Main 3-Column Workbench (Wider 276px Center Prism so ZH title never wraps) */}
      <div className="relative z-10 my-auto grid w-full grid-cols-1 items-center gap-5 lg:grid-cols-[1fr_276px_1fr] lg:gap-10">
        {/* LEFT PANEL: Smoked Dark-Editor Glass Pane (order-worker.ts) */}
        <div
          className="landing-smoked-ide min-w-0 rounded-[22px] text-white transition-opacity duration-500 ease-out"
          style={{ opacity: locked ? 1 : 0.84 }}
        >
          <div className="flex items-center justify-between gap-2 border-b border-white/[0.08] px-4 py-3">
            <div className="flex min-w-0 items-center gap-2">
              <div className="group flex shrink-0 items-center gap-1.5" aria-hidden="true">
                <span className="size-2.5 rounded-full bg-white/20 transition-colors group-hover:bg-[#ff5f57]" />
                <span className="size-2.5 rounded-full bg-white/20 transition-colors group-hover:bg-[#febc2e]" />
                <span className="size-2.5 rounded-full bg-white/20 transition-colors group-hover:bg-[#28c840]" />
              </div>
              <div className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-white/[0.09] bg-white/[0.05] px-2.5 py-0.5 font-mono text-[11px] font-medium text-[#d1fae5]">
                <FileCode2 className="size-3.5 shrink-0 text-[#65d5a5]" />
                <span>order-worker.ts</span>
              </div>
            </div>
            <span className="min-w-0 truncate text-[11px] font-medium text-emerald-300/88">
              {review.codingHeader}
            </span>
          </div>

          <div className="px-4 py-4 font-mono text-[11.5px] leading-[1.7] sm:text-[12px]">
            <div className="space-y-1.5">
              {review.codingLines.map((line) => {
                const isTarget = Boolean(line.highlight);
                const lineLit = isTarget && locked;
                return (
                  <div
                    key={line.num}
                    className={`relative flex items-center gap-3 rounded-lg border px-2.5 py-1.5 transition-colors duration-400 ${
                      lineLit
                        ? "landing-code-line-locked"
                        : isTarget
                          ? "border-white/[0.06] bg-white/[0.03] text-white/80"
                          : "border-transparent text-white/75"
                    }`}
                  >
                    <span
                      className={`w-3.5 shrink-0 select-none text-right text-[11px] transition-colors duration-400 ${
                        lineLit ? "font-semibold text-[#86efac]" : "text-white/28"
                      }`}
                    >
                      {line.num}
                    </span>
                    <code className="block min-w-0 flex-1 overflow-x-auto whitespace-pre font-mono">
                      {renderSyntaxTokens(line.text)}
                    </code>
                    {isTarget ? (
                      <span
                        ref={codeTargetPortRef}
                        aria-hidden="true"
                        className={`absolute top-1/2 -right-[20px] hidden size-2 -translate-y-1/2 rounded-full transition-colors duration-400 lg:block ${
                          lineLit ? "landing-anchor-dot" : "bg-white/24"
                        }`}
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>

            <div
              className={`mt-4 inline-flex max-w-full items-center gap-2 rounded-full border px-3.5 py-1.5 text-[12px] font-medium transition-colors duration-400 ${
                locked
                  ? "border-emerald-400/28 bg-emerald-400/[0.1] text-[#c0f7de]"
                  : "border-white/10 bg-white/[0.04] text-white/50"
              }`}
            >
              <Check
                className={`size-3.5 shrink-0 transition-colors duration-400 ${
                  locked ? "text-[#65d5a5]" : "text-white/35"
                }`}
              />
              <span className="truncate font-sans">{review.codingStatus}</span>
            </div>
          </div>
        </div>

        {/* CENTER JEWEL: Luminous Refraction Corona + Theme-Adaptive Liquid-Glass Practice Prism */}
        <div className="relative flex items-center justify-center">
          <div
            aria-hidden="true"
            className="landing-prism-corona pointer-events-none absolute -inset-12 z-0 rounded-full"
            style={{ opacity: active ? 1 : 0.35 }}
          />

          <div
            className="landing-prism-jewel relative z-10 w-full rounded-[24px] px-5 py-7 text-center text-[#0b1613] transition-opacity duration-400 ease-out dark:text-[#F2F7F4] sm:px-6 sm:py-8"
            style={{ opacity: active ? 1 : 0.86 }}
          >
            <span
              ref={prismLeftPortRef}
              aria-hidden="true"
              className="landing-anchor-dot pointer-events-none absolute top-1/2 -left-[4px] z-20 hidden size-2 -translate-y-1/2 rounded-full lg:block"
            />
            <span
              ref={prismRightPortRef}
              aria-hidden="true"
              className="landing-anchor-dot pointer-events-none absolute top-1/2 -right-[4px] z-20 hidden size-2 -translate-y-1/2 rounded-full lg:block"
            />

            {/* Theme-Adaptive Official Lorelum Brand Emblem */}
            <div className="relative z-10 flex justify-center">
              <LorelumMark
                variant="icon-light"
                className="size-10 rounded-[10px] shadow-sm dark:hidden"
              />
              <LorelumMark
                variant="icon-dark"
                className="hidden size-10 rounded-[10px] shadow-sm dark:block"
              />
            </div>

            <div className="relative z-10 mt-3.5 flex flex-col items-center gap-1.5">
              <div className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[#137c65]/16 bg-white/92 px-3 py-1 text-[10.5px] font-medium text-[#126853] shadow-[0_1px_4px_rgba(19,124,101,0.09)] dark:border-white/[0.1] dark:bg-white/[0.07] dark:text-[#A5BAB0] dark:shadow-none">
                <FolderGit2 className="size-3 shrink-0 text-[#168263] dark:text-[#4CE0B3]" />
                <span className="truncate font-mono">{review.centerSourceLabel}</span>
              </div>
              <div className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-[#15785e] dark:text-[#6EE7B7]">
                <span className="size-1.5 rounded-full bg-[#168263] dark:bg-[#4CE0B3]" />
                <span>{review.centerBadge}</span>
              </div>
            </div>

            <h3
              className={`relative z-10 mt-4 font-display font-semibold tracking-[-0.025em] text-[#091512] dark:text-[#F2F7F4] ${
                locale === "zh"
                  ? "whitespace-nowrap text-[19px] leading-snug sm:text-[21px]"
                  : "text-balance text-[19px] leading-[1.24] sm:text-[20.5px]"
              }`}
            >
              {review.centerTitle}
            </h3>

            <div className="relative z-10 mt-4.5 inline-flex items-center rounded-full border border-[#168263]/16 bg-[#168263]/[0.08] px-3.5 py-1 text-[11.5px] font-medium text-[#0f6852] dark:border-emerald-400/25 dark:bg-emerald-500/15 dark:text-[#6EE7B7]">
              <span>{review.centerCaption}</span>
            </div>
          </div>
        </div>

        {/* RIGHT PANEL: Smoked Dark-Editor PR Code Review Workbench */}
        <div
          className="landing-smoked-ide min-w-0 rounded-[22px] text-white transition-opacity duration-500 ease-out"
          style={{ opacity: locked ? 1 : 0.84 }}
        >
          <div className="flex items-center gap-2.5 border-b border-white/[0.08] px-4 py-3 text-[12px] font-semibold text-white">
            <span className="flex size-5.5 shrink-0 items-center justify-center rounded-md bg-emerald-400/12 text-[#65d5a5]">
              <GitPullRequest className="size-3.5" />
            </span>
            <span className="truncate">{review.reviewHeader}</span>
          </div>

          <div className="px-4 py-4">
            <div className="space-y-2 font-mono text-[11.5px] leading-[1.64] sm:text-[12px]">
              {review.reviewLines.map((line) => {
                const prefix = line.text.slice(0, 1);
                const body = line.text.slice(1);
                const isRemoved = line.kind === "removed";
                const lineLit = Boolean(line.highlight) && locked;

                return (
                  <div
                    key={line.id}
                    className={`relative flex items-center gap-2 rounded-lg border px-2.5 py-2 transition-[opacity,background-color,border-color] duration-400 ${
                      isRemoved
                        ? lineLit
                          ? "border-rose-400/42 bg-rose-500/[0.16] shadow-[inset_2.5px_0_0_#fb7185]"
                          : "border-white/[0.06] bg-white/[0.03] opacity-60"
                        : lineLit
                          ? "border-emerald-400/38 bg-emerald-500/[0.14] shadow-[inset_2.5px_0_0_#65d5a5]"
                          : "border-white/[0.06] bg-white/[0.03] opacity-60"
                    }`}
                  >
                    <span
                      ref={(node) => {
                        if (node) {
                          diffPortMapRef.current.set(line.id, node);
                        } else {
                          diffPortMapRef.current.delete(line.id);
                        }
                      }}
                      aria-hidden="true"
                      className={`absolute top-1/2 -left-[20px] hidden size-2 -translate-y-1/2 rounded-full transition-colors duration-400 lg:block ${
                        lineLit
                          ? isRemoved
                            ? "bg-rose-400 shadow-[0_0_0_2.5px_rgba(251,113,133,0.34),0_0_12px_rgba(251,113,133,0.82)] dark:bg-rose-200"
                            : "landing-anchor-dot"
                          : "bg-white/24"
                      }`}
                    />

                    <span
                      className={`w-3 shrink-0 select-none font-bold transition-colors duration-400 ${
                        isRemoved
                          ? lineLit
                            ? "text-rose-300"
                            : "text-rose-300/45"
                          : lineLit
                            ? "text-emerald-300"
                            : "text-emerald-300/45"
                      }`}
                    >
                      {prefix}
                    </span>
                    <code className="block min-w-0 flex-1 overflow-x-auto whitespace-pre font-mono">
                      {renderSyntaxTokens(body)}
                    </code>
                  </div>
                );
              })}
            </div>

            <div className="mt-4 flex items-center gap-2">
              <span
                className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 font-mono text-[11px] font-medium transition-colors duration-400 sm:text-[11.5px] ${
                  locked
                    ? "border-emerald-300/38 bg-emerald-400/[0.12] text-[#d4fce9]"
                    : "border-white/10 bg-white/[0.03] text-white/50"
                }`}
              >
                <span
                  className={`size-1.5 rounded-full transition-colors duration-400 ${
                    locked ? "bg-[#65d5a5]" : "bg-white/25"
                  }`}
                />
                <span>{review.reviewTag}</span>
              </span>
            </div>

            <p className="mt-3 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3.5 py-2 text-[11.5px] leading-relaxed text-white/70">
              {review.reviewFootnote}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
