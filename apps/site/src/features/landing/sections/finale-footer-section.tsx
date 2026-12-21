import { useCallback, useEffect, useRef, useState, type PointerEvent } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight, ArrowUpRight, Check, Globe } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { gitConfig } from "@/shared/config/git";
import { ThemeToggle } from "@/shared/ui/theme-toggle";
import { LorelumMark } from "../components/agent-icons";
import { CopyButton } from "../components/copy-button";
import { useLandingI18n } from "../i18n/landing-i18n";
import "../styles/packs-finale.css";

/** Highlight embedded https:// URL in luminous mint inside the dark-smoked workbench. */
function HighlightedWorkbenchPrompt({ text }: { readonly text: string }) {
  const urlMatch = text.match(/https:\/\/\S+/);
  if (!urlMatch || urlMatch.index === undefined) {
    return <>{text}</>;
  }
  const start = urlMatch.index;
  const end = start + urlMatch[0].length;
  return (
    <>
      {text.slice(0, start)}
      <span className="font-mono text-[#65D5A5]">{urlMatch[0]}</span>
      {text.slice(end)}
    </>
  );
}

/** Render editorial headline with emerald-to-mint glow strictly on the closing light phrase. */
function LuminousHeadline({
  locale,
  line1,
  line2,
}: {
  readonly locale: "zh" | "en";
  readonly line1: string;
  readonly line2: string;
}) {
  const full = locale === "zh" ? `${line1}${line2}` : `${line1} ${line2}`;
  const target = locale === "zh" ? "发光" : "into light";
  const idx = full.indexOf(target);

  if (idx === -1) {
    return <>{full}</>;
  }

  return (
    <>
      {full.slice(0, idx)}
      <span className="bg-gradient-to-r from-[#0E6E53] via-[#168263] to-[#35B88F] bg-clip-text text-transparent dark:from-[#52D8A8] dark:via-[#7BECC2] dark:to-[#C8F9E4]">
        {target}
      </span>
      {full.slice(idx + target.length)}
    </>
  );
}

function StudioFooterLink({
  href,
  label,
  external,
}: {
  readonly href: string;
  readonly label: string;
  readonly external?: boolean;
}) {
  if (external) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="group inline-flex items-center gap-1 text-[13.5px] text-[#222c34] transition-colors duration-150 hover:text-[#168263] dark:text-white/75 dark:hover:text-[#65D5A5]"
      >
        <span>{label}</span>
        <ArrowUpRight className="size-3 opacity-45 transition-transform duration-150 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:opacity-100" />
      </a>
    );
  }

  return (
    <a
      href={href}
      className="text-[13.5px] text-[#222c34] transition-colors duration-150 hover:text-[#168263] dark:text-white/75 dark:hover:text-[#65D5A5]"
    >
      {label}
    </a>
  );
}

const CHAMBER_MOTES = [
  { left: "16%", top: "28%", size: 4, delay: "0s", dur: "7.2s" },
  { left: "28%", top: "62%", size: 3, delay: "-2.1s", dur: "8.4s" },
  { left: "41%", top: "22%", size: 3.5, delay: "-4.6s", dur: "6.8s" },
  { left: "61%", top: "24%", size: 4, delay: "-1.3s", dur: "7.8s" },
  { left: "74%", top: "58%", size: 3, delay: "-3.7s", dur: "8.1s" },
  { left: "84%", top: "30%", size: 3.5, delay: "-5.2s", dur: "7.4s" },
] as const;

const COLOPHON_MOTES = [
  { left: "18%", top: "68%", size: 3.5, delay: "-0.8s", dur: "7.4s" },
  { left: "33%", top: "58%", size: 3, delay: "-3.1s", dur: "8.2s" },
  { left: "49%", top: "74%", size: 4, delay: "-1.7s", dur: "6.9s" },
  { left: "66%", top: "60%", size: 3, delay: "-4.4s", dur: "7.9s" },
  { left: "81%", top: "66%", size: 3.5, delay: "-2.5s", dur: "7.1s" },
] as const;

export function FinaleFooterSection() {
  const { content, locale } = useLandingI18n();
  const { finale, hero, packs } = content;
  const isZh = locale === "zh";

  const [mode, setMode] = useState<"agent" | "cli">("agent");
  const [cliPlatform, setCliPlatform] = useState<"unix" | "windows">("unix");
  const sectionRef = useRef<HTMLElement>(null);
  const chamberRef = useRef<HTMLDivElement>(null);
  const colophonRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(true);

  const handleChamberPointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const el = chamberRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    el.style.setProperty("--cx", `${(event.clientX - rect.left).toFixed(1)}px`);
    el.style.setProperty("--cy", `${(event.clientY - rect.top).toFixed(1)}px`);
    el.style.setProperty("--cg", "1");
  }, []);

  const handleChamberPointerLeave = useCallback(() => {
    chamberRef.current?.style.setProperty("--cg", "0");
  }, []);

  const handleColophonPointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const el = colophonRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    el.style.setProperty("--fx", `${(event.clientX - rect.left).toFixed(1)}px`);
    el.style.setProperty("--fy", `${(event.clientY - rect.top).toFixed(1)}px`);
    el.style.setProperty("--fg", "1");
  }, []);

  const handleColophonPointerLeave = useCallback(() => {
    colophonRef.current?.style.setProperty("--fg", "0");
  }, []);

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

  const activeCliInstall =
    cliPlatform === "unix" ? finale.cliInstallUnix : finale.cliInstallWindows;
  const activeCopyValue = mode === "agent" ? hero.agentSetupPrompt : activeCliInstall;

  const githubUrl = `https://github.com/${gitConfig.user}/${gitConfig.repo}`;
  const currentYear = new Date().getFullYear();

  const proofPillars = isZh
    ? ["本地优先 · 知识留在你的设备", "Apache 2.0-NC 源码可用", "2 分钟原生接入 6 大编码 Agent"]
    : [
        "Local-first · Your rules stay yours",
        "Apache 2.0-NC Source-Available",
        "2-min native setup across 6 agents",
      ];

  const agentHelperText = isZh
    ? "直接粘贴给 Codex、Oh-My-Pi、Antigravity、Cursor 等任意 Agent 即可自动完成接入"
    : "Paste into Codex, Oh-My-Pi, Antigravity, Cursor, or any agent to configure automatically";

  const cliPlatformNote =
    cliPlatform === "unix"
      ? isZh
        ? "安装至 ~/.local/bin/lore（macOS Apple Silicon 优先适配，同时支持 Linux x64）"
        : "Installs to ~/.local/bin/lore (macOS Apple Silicon & Linux x64)"
      : isZh
        ? "请在 PowerShell 中运行，安装至 %LOCALAPPDATA%\\Lorelum\\bin\\lore.cmd"
        : "Run in PowerShell (Windows x64) — installs to %LOCALAPPDATA%\\Lorelum\\bin\\lore.cmd";

  const brandMission = isZh
    ? "本地优先的工程知识层，让每个编码 Agent 在决策瞬间命中关键经验。"
    : "The local-first engineering knowledge layer serving every coding agent at the moment of decision.";

  return (
    <section
      ref={sectionRef}
      className="landing-pf relative flex min-h-[100svh] w-full flex-col justify-between overflow-x-clip"
    >
      <div data-active={inView ? "true" : "false"} className="flex flex-1 flex-col justify-between">
        {/* ====================================================================
            BAND 1: Sculptural Luminous Closing Optical Chamber (Light + Dark)
            ==================================================================== */}
        <div className="relative flex flex-1 flex-col justify-center bg-white py-14 text-[#0d1316] dark:bg-[#0A0F0D] dark:text-[#F2F7F4] lg:py-20">
          <div className="mx-auto w-full max-w-[1280px] px-5 sm:px-8">
            <div
              ref={chamberRef}
              onPointerMove={handleChamberPointerMove}
              onPointerLeave={handleChamberPointerLeave}
              className="landing-pf-chamber relative overflow-hidden rounded-[32px] px-5 py-12 text-center sm:px-10 sm:py-16 lg:px-14 lg:py-[72px]"
            >
              {/* Lush Volumetric Emerald Aurora Canopy + Interactive Cursor Light */}
              <div
                aria-hidden="true"
                className="landing-pf-chamber-beam-primary pointer-events-none absolute -inset-12"
              />
              <div
                aria-hidden="true"
                className="landing-pf-chamber-beam-secondary pointer-events-none absolute -inset-12"
              />
              <div
                aria-hidden="true"
                className="landing-pf-chamber-cursor pointer-events-none absolute inset-0"
              />

              {/* Delicate Rising Luminous Micro-Motes */}
              <div aria-hidden="true" className="pointer-events-none absolute inset-0">
                {CHAMBER_MOTES.map((mote, idx) => (
                  <span
                    key={idx}
                    className="landing-pf-mote absolute"
                    style={{
                      left: mote.left,
                      top: mote.top,
                      width: `${mote.size}px`,
                      height: `${mote.size}px`,
                      animationDelay: mote.delay,
                      animationDuration: mote.dur,
                    }}
                  />
                ))}
              </div>

              {/* Softly Feathered Concentric Orbital Optical Hairlines Centered Behind Crest */}
              <svg
                aria-hidden="true"
                viewBox="0 0 760 360"
                className="landing-pf-chamber-rings pointer-events-none absolute left-1/2 top-0 h-[360px] w-[760px] -translate-x-1/2 text-[#168263] dark:text-[#35B88F]"
                fill="none"
              >
                <circle
                  cx="380"
                  cy="94"
                  r="76"
                  stroke="currentColor"
                  strokeOpacity="0.12"
                  strokeWidth="1"
                />
                <circle
                  cx="380"
                  cy="94"
                  r="142"
                  stroke="currentColor"
                  strokeOpacity="0.09"
                  strokeWidth="1"
                  strokeDasharray="3 6"
                />
                <circle
                  cx="380"
                  cy="94"
                  r="224"
                  stroke="currentColor"
                  strokeOpacity="0.06"
                  strokeWidth="1"
                />
                <circle
                  cx="380"
                  cy="94"
                  r="316"
                  stroke="currentColor"
                  strokeOpacity="0.04"
                  strokeWidth="1"
                />
                <line
                  x1="138"
                  y1="336"
                  x2="622"
                  y2="-148"
                  stroke="currentColor"
                  strokeOpacity="0.08"
                  strokeWidth="1"
                />
              </svg>

              {/* Chamber Foreground Content */}
              <div className="relative z-10 flex flex-col items-center">
                {/* Top Official Gradient Brand Crest */}
                <div className="relative flex items-center justify-center">
                  <div
                    aria-hidden="true"
                    className="landing-pf-crest-glow pointer-events-none absolute -inset-6 rounded-full"
                  />
                  <div className="rounded-[24px] border border-[#168263]/[0.09] bg-white/55 p-1.5 dark:border-[#35B88F]/20 dark:bg-[#111C18]/70">
                    <div className="landing-pf-crest-badge flex size-[68px] items-center justify-center rounded-[20px]">
                      <LorelumMark variant="gradient" className="size-10 sm:size-11" />
                    </div>
                  </div>
                </div>

                {/* Commanding Display Headline with Luminous Emerald Glow Emphasis */}
                <h2
                  className="mx-auto mt-6 max-w-4xl text-balance font-semibold leading-[1.08] tracking-[-0.04em] text-[#0d1316] dark:text-[#F2F7F4]"
                  style={{ fontSize: "clamp(2.4rem, 4.4vw, 3.75rem)" }}
                >
                  <LuminousHeadline
                    locale={locale}
                    line1={finale.headlineLine1}
                    line2={finale.headlineLine2}
                  />
                </h2>

                {/* Concise Editorial Subtitle */}
                <p className="mx-auto mt-3.5 max-w-2xl text-[15px] leading-relaxed text-[#55616d] dark:text-[#96A8A0] sm:text-[16.5px]">
                  {finale.subtitle}
                </p>

                {/* Crisp 3-Pillar Engineering Proof Strip */}
                <div className="mt-5 flex flex-wrap items-center justify-center gap-x-6 gap-y-2">
                  {proofPillars.map((pillar) => (
                    <span
                      key={pillar}
                      className="inline-flex items-center gap-2 text-[13px] font-medium text-[#3b4752] dark:text-[#AFC2B9]"
                    >
                      <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-[#168263]/12 text-[#168263] dark:bg-[#35B88F]/16 dark:text-[#65D5A5]">
                        <Check className="size-2.5 stroke-[2.8]" />
                      </span>
                      <span>{pillar}</span>
                    </span>
                  ))}
                </div>

                {/* Elevated Dark-Smoked Dual-Mode Quickstart Workbench (Locked 0.00px Shift) */}
                <div className="landing-pf-workbench mx-auto mt-8 flex min-h-[154px] w-full max-w-[780px] flex-col overflow-hidden rounded-[22px] text-white lg:h-[156px]">
                  {/* Top Smoked Chrome Header */}
                  <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-white/[0.08] bg-white/[0.02] px-4 py-2.5">
                    <div className="flex items-center gap-3">
                      <div aria-hidden="true" className="hidden items-center gap-1.5 sm:flex">
                        <span className="size-2.5 rounded-full bg-white/15" />
                        <span className="size-2.5 rounded-full bg-white/15" />
                        <span className="size-2.5 rounded-full bg-white/15" />
                      </div>

                      <div
                        role="tablist"
                        aria-label="Quickstart mode"
                        className="inline-flex items-center rounded-full border border-white/[0.08] bg-white/[0.04] p-0.5"
                      >
                        <button
                          type="button"
                          role="tab"
                          aria-selected={mode === "agent"}
                          onClick={() => setMode("agent")}
                          className={`relative cursor-pointer rounded-full px-3.5 py-1 text-xs font-medium transition-colors duration-200 ${
                            mode === "agent" ? "text-white" : "text-white/55 hover:text-white/85"
                          }`}
                        >
                          {mode === "agent" ? (
                            <motion.span
                              layoutId="landing-finale-tab"
                              transition={{ type: "spring", stiffness: 430, damping: 32 }}
                              className="landing-pf-tab-emerald absolute inset-0 rounded-full"
                            />
                          ) : null}
                          <span className="relative z-10 whitespace-nowrap">{finale.tabAgent}</span>
                        </button>

                        <button
                          type="button"
                          role="tab"
                          aria-selected={mode === "cli"}
                          onClick={() => setMode("cli")}
                          className={`relative cursor-pointer rounded-full px-3.5 py-1 text-xs font-medium transition-colors duration-200 ${
                            mode === "cli" ? "text-white" : "text-white/55 hover:text-white/85"
                          }`}
                        >
                          {mode === "cli" ? (
                            <motion.span
                              layoutId="landing-finale-tab"
                              transition={{ type: "spring", stiffness: 430, damping: 32 }}
                              className="landing-pf-tab-emerald absolute inset-0 rounded-full"
                            />
                          ) : null}
                          <span className="relative z-10 whitespace-nowrap">{finale.tabCli}</span>
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      {/* Sleek OS Sub-Tabs in Manual CLI Mode (Zero height/width shift) */}
                      {mode === "cli" ? (
                        <div
                          role="tablist"
                          aria-label="CLI platform"
                          className="inline-flex items-center rounded-full border border-white/[0.09] bg-white/[0.06] p-0.5"
                        >
                          <button
                            type="button"
                            role="tab"
                            aria-selected={cliPlatform === "unix"}
                            onClick={() => setCliPlatform("unix")}
                            className={`relative cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 ${
                              cliPlatform === "unix"
                                ? "text-[#A7F3D0]"
                                : "text-white/50 hover:text-white/80"
                            }`}
                          >
                            {cliPlatform === "unix" ? (
                              <motion.span
                                layoutId="landing-finale-os-tab"
                                transition={{ type: "spring", stiffness: 440, damping: 34 }}
                                className="absolute inset-0 rounded-full bg-white/[0.13]"
                              />
                            ) : null}
                            <span className="relative z-10 whitespace-nowrap">macOS / Linux</span>
                          </button>

                          <button
                            type="button"
                            role="tab"
                            aria-selected={cliPlatform === "windows"}
                            onClick={() => setCliPlatform("windows")}
                            className={`relative cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 ${
                              cliPlatform === "windows"
                                ? "text-[#A7F3D0]"
                                : "text-white/50 hover:text-white/80"
                            }`}
                          >
                            {cliPlatform === "windows" ? (
                              <motion.span
                                layoutId="landing-finale-os-tab"
                                transition={{ type: "spring", stiffness: 440, damping: 34 }}
                                className="absolute inset-0 rounded-full bg-white/[0.13]"
                              />
                            ) : null}
                            <span className="relative z-10 whitespace-nowrap">Windows</span>
                          </button>
                        </div>
                      ) : null}

                      <CopyButton
                        value={activeCopyValue}
                        label={packs.copyLabel}
                        copiedLabel={packs.copiedLabel}
                        tone="dark"
                      />
                    </div>
                  </div>

                  {/* Bottom Locked-Height Readout Body */}
                  <div className="flex flex-1 flex-col justify-center px-5 py-4 text-left">
                    <AnimatePresence mode="wait" initial={false}>
                      {mode === "agent" ? (
                        <motion.div
                          key="agent"
                          initial={{ opacity: 0, y: 4 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0, y: -4 }}
                          transition={{ duration: 0.14 }}
                        >
                          <p className="text-[13px] leading-relaxed text-white/90 sm:text-[14px]">
                            <HighlightedWorkbenchPrompt text={finale.agentPromptDisplay} />
                          </p>
                          <p className="mt-1.5 text-[11.5px] leading-relaxed text-white/48">
                            {agentHelperText}
                          </p>
                        </motion.div>
                      ) : (
                        <motion.div
                          key={`cli-${cliPlatform}`}
                          initial={{ opacity: 0, y: 4 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0, y: -4 }}
                          transition={{ duration: 0.14 }}
                        >
                          <code className="block break-all font-mono text-[12px] leading-relaxed text-white/90 sm:break-normal sm:text-[12.5px]">
                            <span className="mr-2 select-none text-[#4CE0B3]">
                              {cliPlatform === "unix" ? "$" : "PS>"}
                            </span>
                            <span>{activeCliInstall}</span>
                          </code>
                          <p className="mt-1.5 text-[11.5px] leading-relaxed text-white/48">
                            {cliPlatformNote}
                          </p>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                </div>

                {/* Prominent Dual Action Row */}
                <div className="mt-7 flex flex-wrap items-center justify-center gap-3.5">
                  <Link
                    to="/$lang/docs/$"
                    params={{ lang: locale, _splat: "quickstart" }}
                    className="landing-pf-cta-emerald group inline-flex h-[50px] items-center justify-center gap-2 rounded-full px-7 text-sm font-medium"
                  >
                    <span>{finale.primaryCta}</span>
                    <ArrowRight className="size-4 transition-transform duration-200 group-hover:translate-x-0.5" />
                  </Link>

                  <a
                    href={githubUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="landing-pf-cta-paper group inline-flex h-[50px] items-center justify-center gap-2 rounded-full px-6 text-sm font-medium"
                  >
                    <span>{finale.secondaryCta}</span>
                    <ArrowUpRight className="size-4 opacity-65 transition-transform duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:opacity-100" />
                  </a>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* ====================================================================
            BAND 2: Architectural Studio Footer (Cohesive Light & Dark Modes)
            ==================================================================== */}
        <footer className="landing-pf-studio-footer relative w-full overflow-hidden border-t border-slate-900/[0.06] text-[#11181e] dark:border-white/[0.08] dark:text-[#F0F5F2]">
          {/* Top 5-Column Architectural Grid */}
          <div className="relative z-10 mx-auto w-full max-w-[1280px] px-5 pb-10 pt-14 sm:px-8">
            <div className="grid grid-cols-1 gap-10 lg:grid-cols-[1.45fr_repeat(4,1fr)]">
              {/* Brand Column: Official Light & Dark Horizontal Lockups */}
              <div>
                <img
                  src="/brand/lorelum-horizontal-light.svg"
                  alt="Lorelum"
                  width={403}
                  height={96}
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                  className="h-6 w-auto dark:hidden"
                />
                <img
                  src="/brand/lorelum-horizontal-dark.svg"
                  alt="Lorelum"
                  width={403}
                  height={96}
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                  className="hidden h-6 w-auto dark:block"
                />

                <p className="mt-4 max-w-[270px] text-[13.5px] leading-relaxed text-[#5a6672] dark:text-white/58">
                  {brandMission}
                </p>

                <div className="mt-4 inline-flex items-center gap-2 rounded-full border border-[#168263]/18 bg-[#168263]/[0.06] px-3 py-1 text-[11px] font-medium text-[#126f55] dark:border-[#35B88F]/25 dark:bg-[#35B88F]/[0.08] dark:text-[#6EE7B7]">
                  <span className="size-1.5 rounded-full bg-[#168263] dark:bg-[#35B88F]" />
                  <span>Apache 2.0-NC · Local-first</span>
                </div>
              </div>

              {/* 4 Balanced Architectural Link Columns */}
              {finale.columns.map((column) => (
                <div key={column.title}>
                  <h3 className="text-[11.5px] font-semibold uppercase tracking-[0.06em] text-[#7a8692] dark:text-white/45">
                    {column.title}
                  </h3>
                  <ul className="mt-4 space-y-2.5">
                    {column.links.map((item) => (
                      <li key={item.href + item.label}>
                        <StudioFooterLink
                          href={item.href}
                          label={item.label}
                          external={item.external}
                        />
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </div>

          {/* Sleek Utility & Metadata Bar (Copyright + Language & Theme Controls) */}
          <div className="relative z-10 mx-auto w-full max-w-[1280px] px-5 sm:px-8">
            <div className="flex flex-wrap items-center justify-between gap-4 border-y border-slate-900/[0.06] py-5 dark:border-white/[0.08]">
              <p className="text-xs text-[#6e7a86] dark:text-white/45">
                © {currentYear} Lorelum · Apache 2.0-NC Source-Available.
              </p>

              <div className="inline-flex items-center gap-2.5 rounded-full border border-slate-900/[0.1] bg-white/90 py-1 pl-3.5 pr-1.5 text-xs shadow-[0_1px_2px_rgba(15,23,42,0.03)] dark:border-white/[0.12] dark:bg-white/[0.05] dark:shadow-none">
                <div className="inline-flex items-center gap-2">
                  <Globe className="size-3.5 text-[#7a8692] dark:text-white/50" />
                  <Link
                    to="/$lang"
                    params={{ lang: "zh" }}
                    className={`transition-colors duration-150 ${
                      locale === "zh"
                        ? "font-medium text-[#0f1417] dark:text-white"
                        : "text-[#6c7682] hover:text-[#0f1417] dark:text-white/55 dark:hover:text-white"
                    }`}
                  >
                    简体中文
                  </Link>
                  <span aria-hidden="true" className="text-slate-300 dark:text-white/25">
                    /
                  </span>
                  <Link
                    to="/"
                    className={`transition-colors duration-150 ${
                      locale === "en"
                        ? "font-medium text-[#0f1417] dark:text-white"
                        : "text-[#6c7682] hover:text-[#0f1417] dark:text-white/55 dark:hover:text-white"
                    }`}
                  >
                    English
                  </Link>
                </div>

                <span aria-hidden="true" className="h-3.5 w-px bg-slate-900/12 dark:bg-white/15" />

                <ThemeToggle
                  lang={locale}
                  className="size-7 text-[#4c5864] hover:text-[#168263] dark:text-white/70 dark:hover:text-[#65D5A5] [&_svg]:size-3.5"
                />
              </div>
            </div>
          </div>

          {/* Sculptural Architectural Brand Colophon (Volumetric Emerald Aurora + Interactive Cursor Spotlight) */}
          <div
            ref={colophonRef}
            onPointerMove={handleColophonPointerMove}
            onPointerLeave={handleColophonPointerLeave}
            className="landing-pf-colophon relative overflow-hidden py-12 sm:py-16"
          >
            {/* Lush Volumetric Emerald Aurora Curtains + Horizon Caustic Bloom (Top-feathered seamless blend) */}
            <div
              aria-hidden="true"
              className="landing-pf-colophon-backdrop pointer-events-none absolute inset-0"
            >
              <div className="landing-pf-colophon-ray-a absolute -inset-10" />
              <div className="landing-pf-colophon-ray-b absolute -inset-10" />
              <div className="landing-pf-colophon-cursor absolute inset-0" />
            </div>

            {/* Delicate Drifting Emerald Light Motes */}
            <div aria-hidden="true" className="pointer-events-none absolute inset-0">
              {COLOPHON_MOTES.map((mote, idx) => (
                <span
                  key={idx}
                  className="landing-pf-mote absolute"
                  style={{
                    left: mote.left,
                    top: mote.top,
                    width: `${mote.size}px`,
                    height: `${mote.size}px`,
                    animationDelay: mote.delay,
                    animationDuration: mote.dur,
                  }}
                />
              ))}
            </div>

            <div className="relative z-10 mx-auto max-w-[1280px] px-5 sm:px-8">
              <img
                src="/brand/lorelum-horizontal-flow-light.svg"
                alt=""
                aria-hidden="true"
                width={403}
                height={96}
                loading="lazy"
                decoding="async"
                draggable={false}
                className="mx-auto block h-auto w-full max-w-[680px] select-none opacity-92 dark:hidden"
              />
              <img
                src="/brand/lorelum-horizontal-flow-dark.svg"
                alt=""
                aria-hidden="true"
                width={403}
                height={96}
                loading="lazy"
                decoding="async"
                draggable={false}
                className="landing-pf-colophon-wordmark mx-auto hidden h-auto w-full max-w-[680px] select-none opacity-96 dark:block"
              />
            </div>
          </div>
        </footer>
      </div>
    </section>
  );
}
