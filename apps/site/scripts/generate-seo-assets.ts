/**
 * Generate static SEO image and icon assets into an output directory (defaults
 * to `apps/site/dist/client` during `vite build`):
 *
 *   - `<out>/og/lorelum-og.png`           (1200x630 light Hero-inspired OG / X share card)
 *   - `<out>/blog/covers/<slug>.png`      (1200x630 PNG rasterizations of every blog cover SVG)
 *   - `<out>/icon-192.png`                (192x192 transparent brand icon)
 *   - `<out>/apple-touch-icon.png`        (180x180 opaque emerald tile for iOS home screen)
 *   - `<out>/favicon.ico`                 (multi-size 16/32/48 PNG-framed ICO)
 *
 * Usage:
 *   bun run --filter @lorelum/site build                         # runs automatically after vite build
 *   bun run --filter @lorelum/site seo:assets                    # regenerate into dist/client
 *   bun run --filter @lorelum/site seo:assets --out .cache/og    # custom output directory
 *   bun run --filter @lorelum/site seo:assets --only og          # subset: og | covers | icons
 *
 * Requires a local Chromium / Google Chrome binary (preinstalled on macOS dev machines
 * and GitHub Actions `ubuntu-24.04` runners; override via `CHROME_PATH`).
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SITE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PUBLIC_DIR = join(SITE_ROOT, "public");
const DEFAULT_OUT_DIR = join(SITE_ROOT, "dist", "client");

export type SeoAssetGroup = "og" | "covers" | "icons";

interface AgentTileSpec {
  readonly name: string;
  readonly assetPath: string;
  readonly background: string;
  readonly ring: string;
  readonly imgStyle: string;
}

/**
 * Calibrated 1:1 with `apps/site/src/features/landing/components/agent-icons.tsx`.
 * Keep in sync when adding or updating official agent icons.
 */
const AGENT_TILES: readonly AgentTileSpec[] = [
  {
    name: "Codex",
    assetPath: "logos/agents-color/codex.png",
    background: "#FFFFFF",
    ring: "rgba(15,23,42,0.09)",
    imgStyle: "width:100%;height:100%;object-fit:cover",
  },
  {
    name: "Oh-My-Pi",
    assetPath: "logos/agents-color/omp.svg",
    background: "#0f0a14",
    ring: "rgba(255,255,255,0.12)",
    imgStyle: "width:100%;height:100%;object-fit:cover",
  },
  {
    name: "Antigravity",
    assetPath: "logos/agents-color/antigravity.svg",
    background: "linear-gradient(180deg,#FFFFFF 0%,#F5F7FA 100%)",
    ring: "rgba(15,23,42,0.09)",
    imgStyle: "width:72%;height:72%;object-fit:contain",
  },
  {
    name: "Claude Code",
    assetPath: "logos/agents-color/claude.png",
    background: "#D97757",
    ring: "rgba(0,0,0,0.08)",
    imgStyle: "width:100%;height:100%;object-fit:cover",
  },
  {
    name: "Cursor",
    assetPath: "logos/agents-color/cursor.png",
    background: "#0a0c0f",
    ring: "rgba(255,255,255,0.12)",
    imgStyle: "width:100%;height:100%;object-fit:cover",
  },
  {
    name: "WorkBuddy",
    assetPath: "logos/agents-color/workbuddy.svg",
    background: "#06c897",
    ring: "rgba(0,0,0,0.06)",
    imgStyle: "width:100%;height:100%;object-fit:cover",
  },
  {
    name: "ZCode",
    assetPath: "logos/agents-color/zcode.png",
    background: "#262626",
    ring: "rgba(255,255,255,0.12)",
    imgStyle: "width:100%;height:100%;object-fit:cover",
  },
];

function findExecutableOnPath(names: readonly string[]): string | undefined {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const fullPath = join(dir, name);
      if (existsSync(fullPath)) return fullPath;
    }
  }
  return undefined;
}

export function findChromeBinary(): string {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  const onPath = findExecutableOnPath([
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ]);
  if (onPath) return onPath;

  throw new Error(
    "No Chrome/Chromium binary found. Install Google Chrome or set CHROME_PATH=/path/to/chrome.",
  );
}

function toDataUri(relativePublicPath: string): string {
  const fullPath = join(PUBLIC_DIR, relativePublicPath);
  const ext = extname(fullPath).toLowerCase();
  const mime = ext === ".svg" ? "image/svg+xml" : "image/png";
  const base64 = readFileSync(fullPath).toString("base64");
  return `data:${mime};base64,${base64}`;
}

interface RenderHtmlOptions {
  readonly chrome: string;
  readonly html: string;
  readonly width: number;
  readonly height: number;
  readonly outputPath: string;
  readonly transparent?: boolean;
  readonly waitBudgetMs?: number;
  readonly workDir: string;
  readonly tag: string;
}

function renderHtmlToPng(options: RenderHtmlOptions): void {
  const htmlPath = join(options.workDir, `${options.tag}.html`);
  writeFileSync(htmlPath, options.html, "utf8");
  mkdirSync(resolve(options.outputPath, ".."), { recursive: true });

  const args = [
    "--headless=new",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--hide-scrollbars",
    "--force-device-scale-factor=1",
    `--window-size=${options.width},${options.height}`,
    ...(options.transparent ? ["--default-background-color=00000000"] : []),
    ...(options.waitBudgetMs ? [`--virtual-time-budget=${options.waitBudgetMs}`] : []),
    `--screenshot=${options.outputPath}`,
    pathToFileURL(htmlPath).href,
  ];

  const result = spawnSync(options.chrome, args, { encoding: "utf8" });
  if (result.status !== 0 || !existsSync(options.outputPath)) {
    throw new Error(
      `Chrome failed to render ${options.outputPath} (exit ${result.status}): ${result.stderr}`,
    );
  }
}

/**
 * Light, mobile-first X / OpenGraph share card (1200x630).
 * Keeps typography large and high-contrast so it stays legible at ~360px mobile card width.
 */
function buildDefaultOgHtml(): string {
  const lockup = toDataUri("brand/lorelum-horizontal-light.svg");
  const markGrad = toDataUri("brand/lorelum-logo-gradient.svg");

  const agentTilesHtml = AGENT_TILES.map(
    (agent) =>
      `<div class="tile" style="background:${agent.background};box-shadow:inset 0 0 0 1px ${agent.ring},0 8px 20px -8px rgba(15,23,42,0.28),0 2px 4px rgba(15,23,42,0.08)"><img src="${toDataUri(agent.assetPath)}" alt="${agent.name}" style="${agent.imgStyle}" /></div>`,
  ).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600;12..96,700&family=JetBrains+Mono:wght@500;600&family=Manrope:wght@500;600&display=swap" rel="stylesheet" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1200px;
    height: 630px;
    overflow: hidden;
    background: #FFFFFF;
    color: #0F1413;
    font-family: "Manrope", -apple-system, BlinkMacSystemFont, sans-serif;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  .card {
    position: relative;
    width: 1200px;
    height: 630px;
    background:
      radial-gradient(620px 380px at 50% 96%, rgba(72, 214, 165, 0.30) 0%, rgba(52, 186, 144, 0.11) 46%, transparent 74%),
      radial-gradient(500px 320px at 86% 12%, rgba(110, 224, 182, 0.20) 0%, transparent 68%),
      radial-gradient(460px 300px at 12% 18%, rgba(53, 184, 143, 0.10) 0%, transparent 68%),
      linear-gradient(180deg, #FFFFFF 0%, #FAFDFC 58%, #EFF7F4 100%);
    padding: 50px 72px 48px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: space-between;
    overflow: hidden;
  }
  .top-edge {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 5px;
    background: linear-gradient(90deg, #0C6B52 0%, #148363 32%, #35B88F 68%, #6EE0B6 100%);
  }
  .arc {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 1;
  }
  .topbar {
    position: relative;
    z-index: 2;
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .brand {
    height: 40px;
    width: auto;
    display: block;
  }
  .domain {
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-size: 19px;
    font-weight: 600;
    color: #0E7054;
    background: rgba(255, 255, 255, 0.78);
    border: 1px solid rgba(18, 128, 97, 0.2);
    box-shadow: 0 2px 8px rgba(12, 34, 26, 0.04), inset 0 1px 0 #fff;
    padding: 8px 20px;
    border-radius: 999px;
    letter-spacing: -0.015em;
  }
  .hero {
    position: relative;
    z-index: 2;
    text-align: center;
    margin-top: 4px;
  }
  h1 {
    font-family: "Bricolage Grotesque", -apple-system, sans-serif;
    font-size: 84px;
    font-weight: 700;
    line-height: 1.08;
    letter-spacing: -0.042em;
    color: #0F1413;
  }
  .line-1 { display: block; }
  .hl-gradient {
    display: inline-block;
    padding: 0.04em 0.08em 0.08em 0.02em;
    margin: -0.04em -0.08em -0.08em -0.02em;
    background: linear-gradient(108deg, #0B654D 0%, #128061 32%, #24B085 68%, #3CC99D 100%);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
  .line-2 {
    margin-top: 12px;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 18px;
  }
  .agent-pill {
    display: inline-flex;
    align-items: center;
    gap: 15px;
    height: 92px;
    padding: 0 28px 0 22px;
    border-radius: 26px;
    background: linear-gradient(180deg, #F6FDFA 0%, #E5F5EE 100%);
    border: 2px solid rgba(22, 130, 99, 0.26);
    box-shadow:
      0 2px 4px rgba(12, 34, 26, 0.05),
      0 16px 34px -14px rgba(22, 130, 99, 0.34),
      inset 0 2px 0 rgba(255, 255, 255, 0.96);
  }
  .agent-pill img {
    width: 48px;
    height: 48px;
    display: block;
    object-fit: contain;
  }
  .agent-pill span {
    display: inline-block;
    padding: 0.06em 0.06em 0.1em 0.02em;
    margin: -0.06em -0.06em -0.1em -0.02em;
    font-size: 72px;
    font-weight: 700;
    letter-spacing: -0.036em;
    line-height: 1;
    background: linear-gradient(105deg, #0B654D 0%, #128061 52%, #24AC82 100%);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
  .sub {
    margin-top: 22px;
    font-size: 27px;
    font-weight: 500;
    color: #4D5862;
    letter-spacing: -0.015em;
  }
  .dock-wrap {
    position: relative;
    z-index: 2;
    display: inline-flex;
    align-items: center;
    gap: 20px;
    padding: 16px 26px;
    border-radius: 28px;
    background: rgba(255, 255, 255, 0.76);
    border: 1.5px solid rgba(255, 255, 255, 0.96);
    box-shadow:
      0 2px 6px rgba(12, 26, 22, 0.05),
      0 20px 44px -18px rgba(15, 58, 45, 0.22),
      0 8px 24px -10px rgba(52, 186, 144, 0.18),
      inset 0 1.5px 0 #FFFFFF;
  }
  .tile {
    width: 68px;
    height: 68px;
    border-radius: 24%;
    overflow: hidden;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .tile img {
    display: block;
  }
</style>
</head>
<body>
  <div class="card">
    <div class="top-edge"></div>
    <svg class="arc" viewBox="0 0 1200 630" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M -40 545 Q 600 390 1240 545" stroke="rgba(18,128,97,0.14)" stroke-width="2" />
      <path d="M -40 585 Q 600 440 1240 585" stroke="rgba(53,184,143,0.12)" stroke-width="1.5" />
    </svg>

    <div class="topbar">
      <img class="brand" src="${lockup}" alt="Lorelum" />
      <div class="domain">lorelum.com</div>
    </div>

    <div class="hero">
      <h1>
        <span class="line-1">One <span class="hl-gradient">Knowledge Layer</span>.</span>
        <span class="line-2">
          <span>For</span>
          <span class="agent-pill">
            <img src="${markGrad}" alt="" />
            <span>Every Agent</span>
          </span>
        </span>
      </h1>
      <p class="sub">Retrieve the right engineering Practice at every decision.</p>
    </div>

    <div class="dock-wrap">
      ${agentTilesHtml}
    </div>
  </div>
</body>
</html>`;
}

function buildBlogCoverHtml(svgFilePath: string): string {
  const svgSource = readFileSync(svgFilePath, "utf8");
  const bgMatch = svgSource.match(/<rect[^>]*fill="(#[0-9a-fA-F]{3,8})"/);
  const bg = bgMatch?.[1] ?? "#F0F2EB";
  const dataUri = `data:image/svg+xml;base64,${Buffer.from(svgSource, "utf8").toString("base64")}`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1200px;
    height: 630px;
    overflow: hidden;
    background: ${bg};
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px 24px;
  }
  img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    display: block;
  }
</style>
</head>
<body>
  <img src="${dataUri}" alt="" />
</body>
</html>`;
}

function buildTransparentIconHtml(size: number): string {
  const icon = toDataUri("brand/lorelum-icon.svg");
  const pad = Math.round(size * 0.06);
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: ${size}px;
    height: ${size}px;
    overflow: hidden;
    background: transparent;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: ${pad}px;
  }
  img { width: 100%; height: 100%; object-fit: contain; display: block; }
</style>
</head>
<body><img src="${icon}" alt="" /></body>
</html>`;
}

function buildAppleTouchIconHtml(): string {
  const markGrad = toDataUri("brand/lorelum-logo-gradient.svg");
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 180px;
    height: 180px;
    overflow: hidden;
    background: radial-gradient(circle at 75% 22%, #204B3C 0%, #102A22 52%, #091A16 100%);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 28px;
  }
  img { width: 100%; height: 100%; object-fit: contain; display: block; }
</style>
</head>
<body><img src="${markGrad}" alt="" /></body>
</html>`;
}

/** Pack PNG frames (16/32/48) into a standard multi-image ICO file. */
function packPngsToIco(frames: ReadonlyArray<{ size: number; data: Buffer }>): Buffer {
  const headerSize = 6;
  const entrySize = 16;
  const directorySize = headerSize + entrySize * frames.length;
  const totalBytes = directorySize + frames.reduce((sum, frame) => sum + frame.data.length, 0);

  const out = Buffer.alloc(totalBytes);
  out.writeUInt16LE(0, 0);
  out.writeUInt16LE(1, 2);
  out.writeUInt16LE(frames.length, 4);

  let dataOffset = directorySize;
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    const entryOffset = headerSize + i * entrySize;
    const dim = frame.size >= 256 ? 0 : frame.size;
    out.writeUInt8(dim, entryOffset);
    out.writeUInt8(dim, entryOffset + 1);
    out.writeUInt8(0, entryOffset + 2);
    out.writeUInt8(0, entryOffset + 3);
    out.writeUInt16LE(1, entryOffset + 4);
    out.writeUInt16LE(32, entryOffset + 6);
    out.writeUInt32LE(frame.data.length, entryOffset + 8);
    out.writeUInt32LE(dataOffset, entryOffset + 12);

    frame.data.copy(out, dataOffset);
    dataOffset += frame.data.length;
  }

  return out;
}

export interface GenerateSeoAssetsOptions {
  readonly outDir?: string;
  readonly targets?: ReadonlySet<SeoAssetGroup>;
  readonly quiet?: boolean;
}

export function generateSeoAssets(options: GenerateSeoAssetsOptions = {}): string[] {
  const outDir = resolve(SITE_ROOT, options.outDir ?? DEFAULT_OUT_DIR);
  const targets = options.targets ?? new Set<SeoAssetGroup>(["og", "covers", "icons"]);
  const chrome = findChromeBinary();
  const workDir = mkdtempSync(join(tmpdir(), "lorelum-seo-assets-"));
  const generated: string[] = [];

  try {
    if (targets.has("og")) {
      const outputPath = join(outDir, "og", "lorelum-og.png");
      renderHtmlToPng({
        chrome,
        html: buildDefaultOgHtml(),
        width: 1200,
        height: 630,
        outputPath,
        waitBudgetMs: 3500,
        workDir,
        tag: "lorelum-og",
      });
      generated.push(outputPath);
    }

    if (targets.has("covers")) {
      const coversDir = join(PUBLIC_DIR, "blog", "covers");
      if (existsSync(coversDir)) {
        const svgFiles = readdirSync(coversDir)
          .filter((name) => name.endsWith(".svg"))
          .sort();

        for (const fileName of svgFiles) {
          const slug = fileName.slice(0, -4);
          const svgPath = join(coversDir, fileName);
          const pngPath = join(outDir, "blog", "covers", `${slug}.png`);
          renderHtmlToPng({
            chrome,
            html: buildBlogCoverHtml(svgPath),
            width: 1200,
            height: 630,
            outputPath: pngPath,
            workDir,
            tag: `cover-${slug}`,
          });
          generated.push(pngPath);
        }
      }
    }

    if (targets.has("icons")) {
      const icon192Path = join(outDir, "icon-192.png");
      renderHtmlToPng({
        chrome,
        html: buildTransparentIconHtml(192),
        width: 192,
        height: 192,
        outputPath: icon192Path,
        transparent: true,
        workDir,
        tag: "icon-192",
      });
      generated.push(icon192Path);

      const appleTouchPath = join(outDir, "apple-touch-icon.png");
      renderHtmlToPng({
        chrome,
        html: buildAppleTouchIconHtml(),
        width: 180,
        height: 180,
        outputPath: appleTouchPath,
        workDir,
        tag: "apple-touch-icon",
      });
      generated.push(appleTouchPath);

      const icoFrames = [16, 32, 48].map((size) => {
        const framePath = join(workDir, `favicon-${size}.png`);
        renderHtmlToPng({
          chrome,
          html: buildTransparentIconHtml(size),
          width: size,
          height: size,
          outputPath: framePath,
          transparent: true,
          workDir,
          tag: `favicon-${size}`,
        });
        return { size, data: readFileSync(framePath) };
      });
      const faviconPath = join(outDir, "favicon.ico");
      writeFileSync(faviconPath, packPngsToIco(icoFrames));
      generated.push(faviconPath);
    }

    if (!options.quiet) {
      for (const file of generated) {
        console.log(`[seo-assets] generated ${file}`);
      }
    }

    return generated;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv: readonly string[]): GenerateSeoAssetsOptions {
  let outDir: string | undefined;
  let targets: Set<SeoAssetGroup> | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") {
      const next = argv[++i];
      if (!next) throw new Error("Missing path after --out.");
      outDir = next;
    } else if (arg === "--only") {
      const next = argv[++i] ?? "";
      const valid = new Set<SeoAssetGroup>(["og", "covers", "icons"]);
      const selected = new Set<SeoAssetGroup>();
      for (const value of next
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean)) {
        if (!valid.has(value as SeoAssetGroup)) {
          throw new Error(`Invalid --only target "${value}". Expected one of: og, covers, icons.`);
        }
        selected.add(value as SeoAssetGroup);
      }
      if (selected.size === 0) {
        throw new Error("Missing value for --only. Expected one of: og, covers, icons.");
      }
      targets = selected;
    }
  }

  return { outDir, targets };
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntryPoint) {
  generateSeoAssets(parseCliArgs(process.argv.slice(2)));
}
