import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import {
  ArrowUpRight,
  Check,
  Compass,
  Database,
  GitPullRequest,
  Search,
  Send,
  ShieldCheck,
} from "lucide-react";
import { LorelumMark } from "../components/agent-icons";
import { CopyButton } from "../components/copy-button";
import { useLandingI18n } from "../i18n/landing-i18n";
import type { PackItem } from "../model/landing-content";
import "../styles/packs-finale.css";

interface FlatGlassArtifactCardProps {
  readonly variant: "obsidian" | "light" | "market";
  readonly className?: string;
  readonly children: ReactNode;
}

/**
 * Pure flat-2.5D editorial artifact card.
 * Tracks pointer position via CSS custom properties (`--mx`, `--my`, `--glow-o`)
 * with zero React re-renders per pixel for smooth 120fps spotlight & Fresnel rim.
 */
function FlatGlassArtifactCard({ variant, className = "", children }: FlatGlassArtifactCardProps) {
  const cardRef = useRef<HTMLElement>(null);

  const handlePointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    const el = cardRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    el.style.setProperty("--mx", `${x.toFixed(1)}px`);
    el.style.setProperty("--my", `${y.toFixed(1)}px`);
    el.style.setProperty("--glow-o", "1");
  }, []);

  const handlePointerLeave = useCallback(() => {
    const el = cardRef.current;
    if (!el) return;
    el.style.setProperty("--glow-o", "0");
  }, []);

  const surfaceClass =
    variant === "obsidian"
      ? "landing-pf-card-obsidian"
      : variant === "market"
        ? "landing-pf-card-market"
        : "landing-pf-card-light";

  return (
    <article
      ref={cardRef}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      className={`landing-pf-card ${surfaceClass} group relative flex flex-col justify-between overflow-hidden rounded-[26px] ${className}`}
    >
      <div aria-hidden="true" className="landing-pf-card-sheen z-20" />
      <div aria-hidden="true" className="landing-pf-card-fresnel z-20" />
      {children}
    </article>
  );
}

/* ==========================================================================
   ARTWORK 1: `agentic-coding` — Spacious 3-Stage AI-Native Engineering System
   ========================================================================== */
function AgenticCodingArtwork({ isZh }: { readonly isZh: boolean }) {
  const stages = isZh
    ? [
        {
          num: "01",
          title: "规划与范围",
          tag: "Plan",
          accent: false,
          pills: ["范围按风险缩放", "方案先对齐再动手", "不擅自扩 Scope"],
        },
        {
          num: "02",
          title: "工程实现",
          tag: "Build",
          accent: false,
          pills: ["最小清晰改动", "根因真迹排障", "克制过度抽象"],
        },
        {
          num: "03",
          title: "验证与交付",
          tag: "Verify",
          accent: true,
          pills: ["走真实路径实测", "补齐回归测试", "结论严格对齐证据"],
        },
      ]
    : [
        {
          num: "01",
          title: "Plan & Scope",
          tag: "Plan",
          accent: false,
          pills: ["Scale by risk", "Align plan first", "No scope creep"],
        },
        {
          num: "02",
          title: "Build & Debug",
          tag: "Build",
          accent: false,
          pills: ["Minimal clear diff", "Root-cause traces", "Restrained design"],
        },
        {
          num: "03",
          title: "Verify & Ship",
          tag: "Verify",
          accent: true,
          pills: ["Walk real paths", "Regression tests", "Evidence-backed"],
        },
      ];

  return (
    <div aria-hidden="true" className="relative flex w-full flex-col justify-center">
      <div
        className="pointer-events-none absolute -inset-x-6 -inset-y-4"
        style={{
          background:
            "radial-gradient(64% 64% at 52% 50%, rgba(53, 184, 143, 0.24) 0%, rgba(22, 130, 99, 0.08) 46%, transparent 74%)",
        }}
      />

      <div className="relative z-10 pl-5">
        <div
          className="pointer-events-none absolute bottom-7 left-[7px] top-7 w-px overflow-hidden"
          style={{
            background:
              "linear-gradient(180deg, rgba(148, 245, 206, 0.28) 0%, rgba(53, 184, 143, 0.72) 52%, rgba(167, 243, 208, 0.95) 100%)",
          }}
        >
          <span
            className="landing-pf-spine-packet block h-10 w-full"
            style={{
              background:
                "linear-gradient(180deg, transparent 0%, #c8f9e4 55%, #ffffff 85%, transparent 100%)",
            }}
          />
        </div>

        <div className="space-y-3">
          {stages.map((stage, index) => (
            <div key={stage.num} className="relative">
              <span
                className={`landing-pf-dot-pulse pointer-events-none absolute -left-[18px] top-1/2 rounded-full ${
                  stage.accent
                    ? "size-2.5 bg-[#8cf3c8] shadow-[0_0_14px_rgba(140,243,200,0.95)]"
                    : "size-2 border border-emerald-300/85 bg-[#123026] shadow-[0_0_8px_rgba(101,213,165,0.55)]"
                }`}
                style={{ animationDelay: `${index * 0.65}s` }}
              />

              <span className="pointer-events-none absolute -left-[9px] top-1/2 h-px w-2.5 -translate-y-1/2 bg-emerald-300/40" />

              <div
                className={`landing-pf-stage-tile rounded-[16px] px-3.5 py-3 ${
                  stage.accent ? "landing-pf-stage-tile-accent" : ""
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[10.5px] font-semibold text-emerald-300/90">
                      {stage.num}
                    </span>
                    <span className="text-[13px] font-semibold tracking-tight text-white">
                      {stage.title}
                    </span>
                  </div>
                  <span className="rounded-full border border-white/12 bg-black/28 px-2 py-0.5 font-mono text-[9.5px] text-emerald-200/85">
                    {stage.tag}
                  </span>
                </div>

                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {stage.pills.map((pill) => (
                    <span
                      key={pill}
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] leading-snug ${
                        stage.accent
                          ? "border-emerald-300/32 bg-emerald-400/14 text-emerald-50"
                          : "border-white/[0.09] bg-black/32 text-emerald-50/85"
                      }`}
                    >
                      <Check className="size-2.5 shrink-0 text-emerald-300" />
                      <span>{pill}</span>
                    </span>
                  ))}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ==========================================================================
   ARTWORK 2: `code-review` — Spacious Flat Pull Request Subtractive Audit
   ========================================================================== */
function CodeReviewArtwork({ isZh }: { readonly isZh: boolean }) {
  return (
    <div aria-hidden="true" className="relative flex h-[138px] w-full items-center justify-center">
      <div
        className="pointer-events-none absolute -inset-2"
        style={{
          background:
            "radial-gradient(52% 62% at 78% 24%, rgba(53, 184, 143, 0.16) 0%, transparent 72%)",
        }}
      />

      <div className="relative w-full overflow-hidden rounded-xl border border-slate-900/[0.08] bg-[#fafcfb] shadow-[0_8px_22px_-16px_rgba(15,23,42,0.16),inset_0_1px_0_rgba(255,255,255,0.95)] dark:border-white/[0.08] dark:bg-[#0B110F] dark:shadow-[0_12px_28px_-16px_rgba(0,0,0,0.65)]">
        {/* Flat PR Window Header */}
        <div className="flex items-center justify-between gap-2 border-b border-slate-900/[0.06] bg-white px-3 py-1.5 dark:border-white/[0.07] dark:bg-[#111916]">
          <div className="flex min-w-0 items-center gap-1.5 font-mono text-[10px] text-[#334155] dark:text-[#D5E3DC]">
            <GitPullRequest className="size-3 shrink-0 text-[#168263] dark:text-[#35B88F]" />
            <span className="font-medium">PR #142 · handler.ts</span>
          </div>
          <span className="shrink-0 rounded-full border border-[#168263]/20 bg-emerald-50 px-2 py-0.5 text-[9.5px] font-medium text-[#117056] dark:border-[#35B88F]/30 dark:bg-[#35B88F]/14 dark:text-[#7CE8BC]">
            {isZh ? "减法评审" : "Subtractive"}
          </span>
        </div>

        {/* Crisp 3-Line Diff Body + Silky Animated Green Audit Scanline */}
        <div className="relative space-y-1.5 p-2 font-mono text-[9.5px] leading-tight xl:text-[10px]">
          <div className="landing-pf-audit-scan pointer-events-none absolute inset-x-0 top-1.5 z-10 h-4">
            <div
              className="h-[1.5px] w-full"
              style={{
                background:
                  "linear-gradient(90deg, transparent 0%, rgba(53, 184, 143, 0.92) 50%, transparent 100%)",
              }}
            />
            <div
              className="h-3.5 w-full"
              style={{
                background:
                  "linear-gradient(180deg, rgba(53, 184, 143, 0.14) 0%, transparent 100%)",
              }}
            />
          </div>

          <div className="flex items-center justify-between gap-1.5 rounded bg-rose-50/90 px-2 py-1 text-rose-700/85 dark:bg-rose-500/[0.11] dark:text-rose-200/90">
            <span className="whitespace-nowrap">- createStrategyFactory(cfg)</span>
            <span className="shrink-0 rounded bg-white px-1.5 py-0.5 font-sans text-[9px] font-medium text-rose-600 shadow-[0_1px_2px_rgba(15,23,42,0.05)] dark:border dark:border-rose-400/20 dark:bg-[#1a1316] dark:text-rose-300">
              {isZh ? "删冗余抽象" : "Cut bloat"}
            </span>
          </div>

          <div className="flex items-center justify-between gap-1.5 rounded bg-rose-50/80 px-2 py-1 text-rose-700/80 dark:bg-rose-500/[0.09] dark:text-rose-200/85">
            <span className="whitespace-nowrap">- if (fallback) return noop();</span>
            <span className="shrink-0 rounded bg-white px-1.5 py-0.5 font-sans text-[9px] font-medium text-rose-600 shadow-[0_1px_2px_rgba(15,23,42,0.05)] dark:border dark:border-rose-400/20 dark:bg-[#1a1316] dark:text-rose-300">
              {isZh ? "除无依据兜底" : "Drop fallback"}
            </span>
          </div>

          <div className="flex items-center justify-between gap-1.5 rounded border-l-2 border-[#168263] bg-emerald-50/95 px-2 py-1 font-medium text-[#0e684f] transition-colors duration-200 group-hover:bg-emerald-100/80 dark:border-[#35B88F] dark:bg-[#35B88F]/[0.14] dark:text-[#8DF3C9] dark:group-hover:bg-[#35B88F]/[0.2]">
            <span className="whitespace-nowrap">+ resolveHandler(cfg.mode)</span>
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[#168263] px-1.5 py-0.5 font-sans text-[9px] font-medium text-white">
              <Check className="size-2.5 stroke-[2.8]" />
              <span>{isZh ? "精简通过" : "Clean"}</span>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ==========================================================================
   ARTWORK 3: `backend-engineering` — Production Backend Infrastructure Flow
   ========================================================================== */
function BackendEngineeringArtwork({ isZh }: { readonly isZh: boolean }) {
  return (
    <div
      aria-hidden="true"
      className="relative flex h-[138px] w-full flex-col items-center justify-center"
    >
      <div
        className="pointer-events-none absolute -inset-2"
        style={{
          background:
            "radial-gradient(64% 62% at 50% 46%, rgba(53, 184, 143, 0.16) 0%, rgba(51, 103, 145, 0.05) 54%, transparent 76%)",
        }}
      />

      <div className="relative w-full">
        {/* Continuous Horizontal Optical Signal Rail */}
        <div className="pointer-events-none absolute inset-x-4 top-1/2 h-[2px] -translate-y-1/2 overflow-hidden rounded-full bg-slate-900/[0.08] dark:bg-white/[0.1]">
          <div
            className="landing-pf-flow-pulse h-full w-24 rounded-full"
            style={{
              background:
                "linear-gradient(90deg, transparent 0%, #35b88f 55%, #a7f3d0 85%, transparent 100%)",
            }}
          />
        </div>

        {/* 3 Flat Production Backend Infrastructure Nodes */}
        <div className="relative z-10 grid grid-cols-3 gap-2">
          <div className="flex flex-col justify-between rounded-xl border border-slate-900/90 bg-[#12181b] p-2.5 text-white shadow-[0_8px_20px_-14px_rgba(15,23,42,0.5),inset_0_1px_0_rgba(255,255,255,0.14)] dark:border-white/[0.12] dark:bg-[#090E0C]">
            <div className="flex items-center justify-between gap-1">
              <ShieldCheck className="size-3.5 text-emerald-400" />
              <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[8px] text-white/75">
                JWT
              </span>
            </div>
            <div className="mt-2.5">
              <div className="font-mono text-[10.5px] font-semibold tracking-tight text-white">
                API · Auth
              </div>
              <div className="mt-0.5 font-mono text-[8.5px] text-emerald-300/85">owner_id</div>
            </div>
          </div>

          <div className="flex flex-col justify-between rounded-xl border border-slate-900/[0.09] bg-white/95 p-2.5 text-[#111417] shadow-[0_8px_20px_-14px_rgba(15,23,42,0.14),inset_0_1px_0_rgba(255,255,255,0.98)] dark:border-white/[0.1] dark:bg-[#15201C] dark:text-[#EEF6F2] dark:shadow-[0_10px_24px_-14px_rgba(0,0,0,0.65)]">
            <div className="flex items-center justify-between gap-1">
              <Database className="size-3.5 text-[#336791] dark:text-[#6BA5D8]" />
              <span className="rounded bg-[#336791]/10 px-1.5 py-0.5 font-mono text-[8px] font-medium text-[#336791] dark:bg-[#6BA5D8]/16 dark:text-[#89BEF0]">
                TX
              </span>
            </div>
            <div className="mt-2.5">
              <div className="font-mono text-[10.5px] font-semibold tracking-tight text-[#0f1417] dark:text-[#F2F7F4]">
                Postgres
              </div>
              <div className="mt-0.5 font-mono text-[8.5px] text-slate-500 dark:text-[#8DA39A]">
                short lock
              </div>
            </div>
          </div>

          <div className="flex flex-col justify-between rounded-xl border border-[#168263]/30 bg-emerald-50/95 p-2.5 text-[#0e684f] shadow-[0_10px_22px_-14px_rgba(22,130,99,0.32),inset_0_1px_0_rgba(255,255,255,0.95)] transition-colors duration-200 group-hover:border-[#168263]/45 dark:border-[#35B88F]/35 dark:bg-[#102921] dark:text-[#A7F3D0] dark:shadow-[0_10px_24px_-14px_rgba(0,0,0,0.65)] dark:group-hover:border-[#65D5A5]/50">
            <div className="flex items-center justify-between gap-1">
              <Send className="size-3.5 text-[#168263] dark:text-[#65D5A5]" />
              <span className="rounded bg-[#168263]/12 px-1.5 py-0.5 font-mono text-[8px] font-medium text-[#116e54] dark:bg-[#35B88F]/18 dark:text-[#8EF4CA]">
                idem
              </span>
            </div>
            <div className="mt-2.5">
              <div className="font-mono text-[10.5px] font-semibold tracking-tight text-[#0b5b44] dark:text-[#D1FAE5]">
                Outbox / MQ
              </div>
              <div className="mt-0.5 font-mono text-[8.5px] font-medium text-[#168263] dark:text-[#65D5A5]">
                commit → ack ✓
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-slate-900/[0.06] bg-[#f7f9f8] px-3 py-0.5 font-mono text-[9.5px] text-[#4c5864] dark:border-white/[0.08] dark:bg-[#0B110F] dark:text-[#96A8A0]">
        <span className="size-1.5 rounded-full bg-[#35b88f]" />
        <span>
          {isZh ? "短事务隔离 · 幂等键 · 先落账再 Ack" : "short tx · idem_key · commit before ack"}
        </span>
      </div>
    </div>
  );
}

/* ==========================================================================
   ARTWORK 4: `react-web-craft` — Authentic React & Modern Web Component Flow
   ========================================================================== */
function ReactAtomMark() {
  return (
    <svg
      viewBox="-11.5 -10.23174 23 20.46348"
      className="size-4 shrink-0 text-[#087EA4] dark:text-[#38BDF8]"
      fill="none"
    >
      <circle cx="0" cy="0" r="2.05" fill="currentColor" />
      <g stroke="currentColor" strokeWidth="1.05">
        <ellipse rx="10.2" ry="3.9" />
        <ellipse rx="10.2" ry="3.9" transform="rotate(60)" />
        <ellipse rx="10.2" ry="3.9" transform="rotate(120)" />
      </g>
    </svg>
  );
}

function ReactWebCraftArtwork({ isZh }: { readonly isZh: boolean }) {
  return (
    <div
      aria-hidden="true"
      className="relative flex h-[138px] w-full flex-col items-center justify-center"
    >
      <div
        className="pointer-events-none absolute -inset-2"
        style={{
          background:
            "radial-gradient(62% 62% at 50% 50%, rgba(8, 126, 164, 0.11) 0%, rgba(53, 184, 143, 0.14) 48%, transparent 76%)",
        }}
      />

      <div className="relative z-10 flex w-full flex-col items-stretch">
        <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-900/[0.08] bg-white px-3 py-2 shadow-[0_4px_14px_-10px_rgba(15,23,42,0.12)] dark:border-white/[0.09] dark:bg-[#0B110F] dark:shadow-none">
          <div className="flex min-w-0 items-center gap-2">
            <ReactAtomMark />
            <code className="whitespace-nowrap font-mono text-[10px] font-medium text-[#0f172a] dark:text-[#E8F2ED] xl:text-[10.5px]">
              {"<OrderSummary items={items} />"}
            </code>
          </div>
          <span className="shrink-0 rounded bg-sky-50 px-1.5 py-0.5 font-mono text-[8.5px] font-semibold text-[#087EA4] dark:bg-sky-400/15 dark:text-sky-300">
            TSX
          </span>
        </div>

        <div className="mx-auto flex h-2.5 items-center justify-center">
          <span className="h-full w-px bg-[#35b88f]/65" />
        </div>

        <div className="flex items-center justify-between gap-2 rounded-xl border border-[#168263]/30 bg-emerald-50/95 px-3 py-2 shadow-[0_8px_20px_-14px_rgba(22,130,99,0.28),inset_0_1px_0_rgba(255,255,255,0.95)] dark:border-[#35B88F]/35 dark:bg-[#102921] dark:shadow-none">
          <code className="whitespace-nowrap font-mono text-[10px] font-semibold text-[#0d684f] dark:text-[#8EF4CA] xl:text-[10.5px]">
            const total = sum(items)
          </code>
          <span className="shrink-0 rounded-full bg-white px-2 py-0.5 font-mono text-[8.5px] font-medium text-[#168263] dark:bg-[#08130F] dark:text-[#65D5A5]">
            0 useEffect
          </span>
        </div>

        <div className="mx-auto flex h-2.5 items-center justify-center">
          <span className="h-full w-px bg-slate-900/20 dark:bg-white/18" />
        </div>

        <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-900/90 bg-[#12181b] px-3 py-2 text-white shadow-[0_8px_20px_-14px_rgba(15,23,42,0.45),inset_0_1px_0_rgba(255,255,255,0.14)] dark:border-white/[0.11] dark:bg-[#070B09]">
          <div className="flex items-center gap-2">
            <span className="size-1.5 rounded-full bg-emerald-400" />
            <span className="text-[10.5px] text-white/80">
              {isZh ? "渲染期直出 · 零陈旧态" : "1 render · 0 stale state"}
            </span>
          </div>
          <span className="font-mono text-[10.5px] font-semibold text-emerald-300">$128.00</span>
        </div>
      </div>
    </div>
  );
}

/* ==========================================================================
   ARTWORK 5: `pack-marketplace` — Open Developer Pack Registry Preview
   ========================================================================== */
const REGISTRY_ENTRIES = [
  {
    name: "nextjs-app-router",
    stacks: [
      { label: "Next.js", dotClass: "bg-[#111827] dark:bg-white" },
      { label: "TypeScript", dotClass: "bg-[#3178C6]" },
    ],
  },
  {
    name: "rust-async-safety",
    stacks: [
      { label: "Rust", dotClass: "bg-[#D95F2B]" },
      { label: "Go", dotClass: "bg-[#00ADD8]" },
    ],
  },
  {
    name: "pg-k8s-production",
    stacks: [
      { label: "PostgreSQL", dotClass: "bg-[#336791] dark:bg-[#6BA5D8]" },
      { label: "K8s", dotClass: "bg-[#326CE5] dark:bg-[#60A5FA]" },
    ],
  },
] as const;

function MarketplaceArtwork() {
  return (
    <div
      aria-hidden="true"
      className="relative flex min-h-[138px] w-full flex-col justify-center gap-2"
    >
      {/* Recessed Flat Open Registry Search Input */}
      <div className="flex items-center justify-between gap-2 rounded-xl border border-[#168263]/18 bg-white/95 px-3 py-1.5 shadow-[0_4px_12px_-10px_rgba(22,130,99,0.22)] dark:border-[#35B88F]/25 dark:bg-[#0A1310] dark:shadow-none">
        <div className="flex min-w-0 items-center gap-1.5 font-mono text-[10.5px] text-[#1f3b32] dark:text-[#DCECE5]">
          <Search className="size-3 shrink-0 text-[#168263] dark:text-[#35B88F]" />
          <span className="whitespace-nowrap">
            <span className="text-[#168263] dark:text-[#35B88F]">$</span> lore pack search
          </span>
          <span className="landing-pf-caret inline-block h-3 w-[1.5px] bg-[#168263] dark:bg-[#35B88F]" />
        </div>
        <span className="shrink-0 rounded bg-emerald-50 px-1.5 py-0.5 font-mono text-[8.5px] font-medium text-[#168263] dark:bg-[#35B88F]/16 dark:text-[#7CE8BC]">
          registry
        </span>
      </div>

      {/* 3 Crisp Flat Community Stack Registry Rows */}
      <div className="space-y-1.5">
        {REGISTRY_ENTRIES.map((entry) => (
          <div
            key={entry.name}
            className="flex items-center justify-between gap-2 rounded-lg border border-[#168263]/14 bg-white/94 px-2.5 py-1 transition-colors duration-200 group-hover:border-[#168263]/28 group-hover:bg-white dark:border-[#35B88F]/18 dark:bg-[#0E1915] dark:group-hover:border-[#35B88F]/36 dark:group-hover:bg-[#11201B]"
          >
            <span className="min-w-0 truncate font-mono text-[10px] font-medium text-[#11241e] dark:text-[#E6F3ED]">
              {entry.name}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {entry.stacks.map((stack) => (
                <span
                  key={stack.label}
                  className="inline-flex items-center gap-1 rounded-full border border-slate-900/[0.07] bg-[#f7faf9] px-1.5 py-0.5 font-mono text-[8.5px] text-[#334155] dark:border-white/[0.09] dark:bg-[#08100D] dark:text-[#B6C8C0]"
                >
                  <span className={`size-1.5 shrink-0 rounded-full ${stack.dotClass}`} />
                  <span>{stack.label}</span>
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function PackFlatArtwork({ packId, isZh }: { readonly packId: string; readonly isZh: boolean }) {
  switch (packId) {
    case "agentic-coding":
      return <AgenticCodingArtwork isZh={isZh} />;
    case "code-review":
      return <CodeReviewArtwork isZh={isZh} />;
    case "backend-engineering":
      return <BackendEngineeringArtwork isZh={isZh} />;
    case "react-web-craft":
      return <ReactWebCraftArtwork isZh={isZh} />;
    default:
      return <MarketplaceArtwork />;
  }
}

function CompanionPackCard({
  item,
  isZh,
  copyLabel,
  copiedLabel,
}: {
  readonly item: PackItem;
  readonly isZh: boolean;
  readonly copyLabel: string;
  readonly copiedLabel: string;
}) {
  return (
    <FlatGlassArtifactCard variant="light" className="h-full p-5 lg:min-h-[306px]">
      <div className="relative z-10 flex items-center justify-center">
        <PackFlatArtwork packId={item.id} isZh={isZh} />
      </div>

      <div className="relative z-10 mt-3.5 flex flex-1 flex-col justify-between gap-2.5">
        <div>
          <h3 className="font-mono text-[16.5px] font-semibold leading-tight tracking-[-0.02em] text-[#0f1417] dark:text-[#F2F7F4]">
            {item.name}
          </h3>
          <p className="mt-1 line-clamp-2 text-[13px] leading-[1.48] text-[#55606b] dark:text-[#95A8A0]">
            {item.tagline}
          </p>
        </div>

        {item.command ? (
          <div className="landing-pf-cli-light flex h-[38px] items-center justify-between gap-1.5 rounded-xl px-2.5">
            <code className="min-w-0 flex-1 whitespace-nowrap font-mono text-[10.5px] tracking-[-0.02em] text-[#222c34] dark:text-[#D5E3DC] lg:text-[9.5px] lg:tracking-[-0.02em] xl:text-[11px] xl:tracking-[-0.01em]">
              {item.command}
            </code>
            <CopyButton
              value={item.command}
              label={copyLabel}
              copiedLabel={copiedLabel}
              tone="auto"
              compact
            />
          </div>
        ) : null}
      </div>
    </FlatGlassArtifactCard>
  );
}

export function PackShelfSection() {
  const { content, locale } = useLandingI18n();
  const { packs } = content;
  const isZh = locale === "zh";

  const sectionRef = useRef<HTMLElement>(null);
  const [inView, setInView] = useState(true);

  useEffect(() => {
    const el = sectionRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setInView(entries.some((entry) => entry.isIntersecting));
      },
      { threshold: 0.02 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <section
      ref={sectionRef}
      id="packs"
      className="landing-pf landing-pf-shelf-stage relative flex min-h-[100svh] w-full flex-col justify-center overflow-x-clip border-t border-slate-900/[0.06] bg-[#FAFBFB] py-16 text-[#0f1417] dark:border-white/[0.07] dark:bg-[#0A0F0D] dark:text-[#F2F7F4] lg:py-20"
    >
      <div
        data-active={inView ? "true" : "false"}
        className="relative z-10 mx-auto w-full max-w-[1280px] px-5 sm:px-8"
      >
        {/* Commanding Editorial Header + Subtle Catalog Link */}
        <div className="mb-8 flex flex-col justify-between gap-5 lg:flex-row lg:items-end">
          <div className="max-w-2xl">
            <h2 className="text-balance text-3xl font-semibold tracking-[-0.036em] text-[#0f1417] dark:text-[#F2F7F4] sm:text-4xl lg:text-[2.65rem] lg:leading-[1.1]">
              {packs.title}
            </h2>
            <p className="mt-2.5 text-sm leading-relaxed text-[#55606b] dark:text-[#96A8A0] sm:text-[15.5px]">
              {packs.subtitle}
            </p>
          </div>

          <a
            href={packs.browseAllHref}
            target="_blank"
            rel="noreferrer"
            className="group inline-flex shrink-0 items-center gap-1.5 self-start rounded-full border border-slate-900/[0.09] bg-white/94 px-4 py-2 text-xs font-medium text-[#222c34] shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-colors duration-200 hover:border-[#168263]/35 hover:text-[#168263] dark:border-white/[0.1] dark:bg-[#131C19] dark:text-[#E2EDE8] dark:hover:border-[#35B88F]/40 dark:hover:text-[#65D5A5] lg:self-auto"
          >
            <span>{packs.browseAllLabel}</span>
            <ArrowUpRight className="size-3.5 opacity-65 transition-transform duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:opacity-100" />
          </a>
        </div>

        {/* Flagship Asymmetric Flat-2.5D Pack Bento Gallery (auto-balanced rows, zero bottom clipping) */}
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-[1.14fr_1fr_1fr] lg:grid-rows-2">
          {packs.items.map((item) => {
            if (item.featured) {
              return (
                <FlatGlassArtifactCard
                  key={item.id}
                  variant="obsidian"
                  className="h-full p-6 text-white lg:row-span-2"
                >
                  {/* Silky Flat Architectural Emerald Glass Light Panes */}
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0"
                    style={{
                      background:
                        "linear-gradient(90deg, rgba(255,255,255,0.03) 0%, transparent 18%, rgba(53,184,143,0.07) 48%, rgba(255,255,255,0.05) 48.3%, transparent 64%, rgba(122,230,186,0.11) 100%)",
                    }}
                  />
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 left-[48%] w-px bg-gradient-to-b from-emerald-200/20 via-emerald-300/10 to-transparent"
                  />

                  {/* Top Official Brand Badge Row (Official white reverse Lorelum mark) */}
                  <div className="relative z-10 flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/[0.1] px-3 py-1 text-[11px] font-medium text-emerald-100">
                      <LorelumMark variant="white" className="size-3.5 shrink-0" />
                      <span>{item.badge}</span>
                    </span>
                    <span className="font-mono text-[10.5px] tracking-[0.08em] text-emerald-100/45 uppercase">
                      Official
                    </span>
                  </div>

                  {/* Rich 3-Stage AI-Collaborative Engineering System */}
                  <div className="relative z-10 my-3 flex flex-1 items-center justify-center">
                    <PackFlatArtwork packId={item.id} isZh={isZh} />
                  </div>

                  {/* Bottom Title, Tagline & High-Contrast CLI Bar */}
                  <div className="relative z-10 space-y-3.5">
                    <div>
                      <h3 className="font-mono text-[22px] font-semibold leading-tight tracking-[-0.025em] text-white">
                        {item.name}
                      </h3>
                      <p className="mt-1.5 line-clamp-2 text-[13.5px] leading-relaxed text-emerald-50/75">
                        {item.tagline}
                      </p>
                    </div>

                    {item.command ? (
                      <div className="landing-pf-cli-dark flex h-[40px] items-center justify-between gap-2 rounded-xl px-3">
                        <code className="min-w-0 flex-1 whitespace-nowrap font-mono text-[11.5px] font-medium text-[#11181c] dark:text-[#E5F7EF] sm:text-xs">
                          <span className="mr-1.5 select-none text-[#168263] dark:text-[#4CE0B3]">
                            $
                          </span>
                          {item.command}
                        </code>
                        <CopyButton
                          value={item.command}
                          label={packs.copyLabel}
                          copiedLabel={packs.copiedLabel}
                          tone="auto"
                          compact
                        />
                      </div>
                    ) : null}
                  </div>
                </FlatGlassArtifactCard>
              );
            }

            if (item.upcoming) {
              return (
                <FlatGlassArtifactCard
                  key={item.id}
                  variant="market"
                  className="h-full p-5 lg:min-h-[306px]"
                >
                  <div className="relative z-10 flex items-center justify-center">
                    <PackFlatArtwork packId={item.id} isZh={isZh} />
                  </div>

                  <div className="relative z-10 mt-3.5 flex flex-1 flex-col justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
                        <h3 className="whitespace-nowrap text-[16.5px] font-semibold leading-tight tracking-[-0.02em] text-[#0f1417] dark:text-[#F2F7F4]">
                          {item.name}
                        </h3>
                        {item.badge ? (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[#168263]/20 bg-white/94 px-2 py-0.5 text-[10.5px] font-medium text-[#13745b] dark:border-[#35B88F]/30 dark:bg-[#0D1A16] dark:text-[#7CE8BC]">
                            <Compass className="size-3 text-[#168263] dark:text-[#35B88F]" />
                            <span>{item.badge}</span>
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1.5 line-clamp-2 text-[13px] leading-[1.48] text-[#465b53] dark:text-[#96ABA2]">
                        {item.tagline}
                      </p>
                    </div>

                    {item.href && item.ctaLabel ? (
                      <a
                        href={item.href}
                        target="_blank"
                        rel="noreferrer"
                        className="group/cta inline-flex h-[38px] w-full items-center justify-between gap-2 rounded-xl border border-[#168263]/22 bg-white/94 px-3.5 text-xs font-medium text-[#126f58] transition-colors duration-200 hover:border-[#168263] hover:bg-[#168263] hover:text-white dark:border-[#35B88F]/30 dark:bg-[#0E1C17] dark:text-[#7CE8BC] dark:hover:border-[#35B88F] dark:hover:bg-[#168263] dark:hover:text-white"
                      >
                        <span className="inline-flex items-center gap-1.5">
                          <Search className="size-3.5 opacity-75" />
                          <span>{item.ctaLabel}</span>
                        </span>
                        <ArrowUpRight className="size-3.5 transition-transform duration-200 group-hover/cta:-translate-y-0.5 group-hover/cta:translate-x-0.5" />
                      </a>
                    ) : null}
                  </div>
                </FlatGlassArtifactCard>
              );
            }

            return (
              <CompanionPackCard
                key={item.id}
                item={item}
                isZh={isZh}
                copyLabel={packs.copyLabel}
                copiedLabel={packs.copiedLabel}
              />
            );
          })}
        </div>
      </div>
    </section>
  );
}
