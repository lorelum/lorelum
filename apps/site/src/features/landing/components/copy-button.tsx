import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";

interface CopyButtonProps {
  readonly value: string;
  readonly label?: string;
  readonly copiedLabel?: string;
  readonly tone?: "light" | "dark" | "auto";
  readonly compact?: boolean;
  readonly className?: string;
}

export function CopyButton({
  value,
  label = "Copy",
  copiedLabel = "Copied",
  tone = "dark",
  compact = false,
  className = "",
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable on non-HTTPS previews; fail quietly.
    }
  };

  const baseTone =
    tone === "dark"
      ? "text-white/70 hover:bg-white/10 hover:text-white border-white/10"
      : tone === "auto"
        ? "text-slate-600 hover:bg-slate-900/5 hover:text-slate-900 border-slate-900/10 dark:text-white/70 dark:hover:bg-white/10 dark:hover:text-white dark:border-white/12"
        : "text-slate-600 hover:bg-slate-900/5 hover:text-slate-900 border-slate-900/10";

  return (
    <button
      type="button"
      onClick={handleCopy}
      title={copied ? copiedLabel : label}
      aria-label={copied ? copiedLabel : label}
      className={`inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border text-xs font-medium transition-colors duration-150 ${
        compact ? "size-7 p-0" : "px-2.5 py-1.5"
      } ${baseTone} ${className}`}
    >
      <AnimatePresence mode="wait" initial={false}>
        {copied ? (
          <motion.span
            key="check"
            initial={{ scale: 0.75, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.75, opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="inline-flex items-center gap-1 text-emerald-500"
          >
            <Check className="size-3.5" />
            {compact ? null : <span>{copiedLabel}</span>}
          </motion.span>
        ) : (
          <motion.span
            key="copy"
            initial={{ scale: 0.85, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.85, opacity: 0 }}
            transition={{ duration: 0.14 }}
            className="inline-flex items-center gap-1"
          >
            <Copy className="size-3.5" />
            {compact ? null : <span>{label}</span>}
          </motion.span>
        )}
      </AnimatePresence>
    </button>
  );
}
