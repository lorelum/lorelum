import type { AgentHostId } from "../model/landing-content";

interface AgentIconProps {
  readonly hostId: AgentHostId;
  /** Uniform outer squircle size (e.g., "size-10", "size-11", "size-14"). */
  readonly className?: string;
  /** Render with a lighter contact shadow for compact inline surfaces (e.g. Hero rotator pill). */
  readonly flat?: boolean;
  /** Image loading strategy; defaults to "lazy" to avoid unnecessary below-the-fold SSR preloads. */
  readonly loading?: "eager" | "lazy";
}

interface AgentIconMeta {
  readonly src: string;
  readonly frameClass: string;
  readonly imgClass: string;
}

/**
 * Calibrated full-bleed macOS-grade squircle app icons for all 7 official coding agents:
 * - Codex: sculpted official white OpenAI macOS app icon (outer shadow trimmed flush)
 * - Oh-My-Pi: official obsidian pixel Pi
 * - Antigravity: official Google multicolor A on crisp white squircle surface
 * - Claude Code: official full-bleed terracotta app icon with white starburst
 * - Cursor: official full-bleed black shaded prism
 * - WorkBuddy: official full-bleed emerald gradient mascot
 * - ZCode: official full-bleed charcoal Z (outer whitespace trimmed flush)
 */
const AGENT_ICON_META: Record<AgentHostId, AgentIconMeta> = {
  codex: {
    src: "/logos/agents-color/codex.png",
    frameClass: "bg-white p-0 ring-1 ring-inset ring-slate-900/[0.09]",
    imgClass: "size-full object-cover",
  },
  omp: {
    src: "/logos/agents-color/omp.svg",
    frameClass: "bg-[#0f0a14] p-0 ring-1 ring-inset ring-white/[0.12]",
    imgClass: "size-full object-cover",
  },
  agy: {
    src: "/logos/agents-color/antigravity.svg",
    frameClass:
      "bg-gradient-to-b from-[#FFFFFF] to-[#F5F7FA] p-0 ring-1 ring-inset ring-slate-900/[0.09]",
    imgClass: "size-[72%] object-contain",
  },
  claude: {
    src: "/logos/agents-color/claude.png",
    frameClass: "bg-[#D97757] p-0 ring-1 ring-inset ring-black/[0.08]",
    imgClass: "size-full object-cover",
  },
  cursor: {
    src: "/logos/agents-color/cursor.png",
    frameClass: "bg-[#0a0c0f] p-0 ring-1 ring-inset ring-white/[0.12]",
    imgClass: "size-full object-cover",
  },
  workbuddy: {
    src: "/logos/agents-color/workbuddy.svg",
    frameClass: "bg-[#06c897] p-0 ring-1 ring-inset ring-black/[0.06]",
    imgClass: "size-full object-cover",
  },
  zcode: {
    src: "/logos/agents-color/zcode.png",
    frameClass: "bg-[#262626] p-0 ring-1 ring-inset ring-white/[0.12]",
    imgClass: "size-full object-cover",
  },
};

export function AgentIcon({
  hostId,
  className = "size-11",
  flat = false,
  loading = "lazy",
}: AgentIconProps) {
  const meta = AGENT_ICON_META[hostId];
  const shadowClass = flat
    ? "shadow-[0_1px_2px_rgba(15,23,42,0.12)]"
    : "shadow-[0_8px_20px_-8px_rgba(15,23,42,0.28),0_2px_4px_rgba(15,23,42,0.08)]";

  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[24%] ${shadowClass} ${meta.frameClass} ${className}`}
    >
      <img
        src={meta.src}
        alt=""
        aria-hidden="true"
        width={64}
        height={64}
        loading={loading}
        decoding="async"
        draggable={false}
        className={meta.imgClass}
      />
    </span>
  );
}

export type LorelumMarkVariant = "green" | "gradient" | "white" | "icon-dark" | "icon-light";

const LORELUM_MARK_SRC: Record<LorelumMarkVariant, string> = {
  green: "/brand/lorelum-icon.svg",
  gradient: "/brand/lorelum-logo-gradient.svg",
  white: "/brand/lorelum-logo-white.svg",
  "icon-dark": "/brand/lorelum-icon-dark.svg",
  "icon-light": "/brand/lorelum-icon-light.svg",
};

export function LorelumMark({
  className = "size-6",
  variant = "green",
  loading = "lazy",
}: {
  readonly className?: string;
  readonly variant?: LorelumMarkVariant;
  readonly loading?: "eager" | "lazy";
}) {
  return (
    <img
      src={LORELUM_MARK_SRC[variant]}
      alt=""
      aria-hidden="true"
      width={64}
      height={64}
      loading={loading}
      decoding="async"
      draggable={false}
      className={`${className} object-contain`}
    />
  );
}
