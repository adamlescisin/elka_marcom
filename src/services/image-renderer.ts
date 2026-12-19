import satori from "satori";
import type { ReactNode } from "react";
import { Resvg } from "@resvg/resvg-js";
import sharp from "sharp";
import * as fs from "fs/promises";
import * as path from "path";
import { v4 as uuid } from "uuid";
import type { GeneratedCopy, CarouselSlide, BrandStyle } from "@/types/brand";

export interface ProductBadge {
  name: string;
  price: string;
  originalPrice?: string; // set when on sale
}

export interface RenderInput {
  format: "single_post" | "carousel" | string;
  copy: GeneratedCopy;
  brandName: string;
  brandColors: { primary: string; accent: string };
  photoPath?: string;    // absolute path to uploaded photo (takes priority)
  photoUrl?: string;     // external image URL fallback (e.g. WooCommerce gallery)
  photoPaths?: string[]; // per-slide paths for carousel (index matches slide index)
  productBadge?: ProductBadge;
  slideIndex?: number;
  style?: BrandStyle;    // visual overrides (from brand DNA or per-post)
}

export interface RenderResult {
  paths: string[]; // absolute paths to generated PNGs
  urls: string[];  // public URLs (/uploads/...)
  warnings: string[]; // e.g. a chosen font lacking Czech letters
}

const OUTPUT_DIR = path.join(process.cwd(), "public", "uploads");
const ASSETS_DIR = path.join(process.cwd(), "assets");

// Base font cache (Arial/Inter fallback)
let baseFontData: ArrayBuffer | null = null;
// Named custom font cache
const customFontCache = new Map<string, ArrayBuffer | null>();

async function getBaseFont(): Promise<ArrayBuffer> {
  if (baseFontData) return baseFontData;
  const candidates = [
    path.join(ASSETS_DIR, "Inter-Regular.ttf"),
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/Library/Fonts/Arial.ttf",
    "/System/Library/Fonts/Arial.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/liberation/LiberationSans-Regular.ttf",
  ];
  for (const p of candidates) {
    try {
      const buf = await fs.readFile(p);
      baseFontData = buf.buffer as ArrayBuffer;
      return baseFontData;
    } catch {}
  }
  // npm @fontsource/inter fallback
  const interPath = path.join(process.cwd(), "node_modules", "@fontsource", "inter", "files", "inter-latin-400-normal.woff");
  try {
    const buf = await fs.readFile(interPath);
    baseFontData = buf.buffer as ArrayBuffer;
    return baseFontData;
  } catch {}
  throw new Error("Nenalezen žádný font. Uložte Inter-Regular.ttf do assets/");
}

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

// Satori needs ttf/otf/woff. Google Fonts serves a single full .ttf (incl. latin-ext) to non-browser clients.
async function fetchGoogleFont(family: string, weight: number): Promise<Buffer | null> {
  try {
    const cssUrl = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family).replace(/%20/g, "+")}:wght@${weight}`;
    const cssRes = await fetch(cssUrl, { headers: { "User-Agent": "node" }, signal: AbortSignal.timeout(8000) });
    if (!cssRes.ok) return null;
    const match = (await cssRes.text()).match(/src:\s*url\(([^)]+)\)\s*format\('(?:truetype|opentype|woff)'\)/);
    if (!match) return null;
    const fontRes = await fetch(match[1], { signal: AbortSignal.timeout(15000) });
    if (!fontRes.ok) return null;
    return Buffer.from(await fontRes.arrayBuffer());
  } catch {
    return null;
  }
}

// Load a named font at a given weight: assets/ first, then Google Fonts (cached to assets/fonts/)
async function loadCustomFont(name: string, weight: 400 | 700): Promise<ArrayBuffer | null> {
  const key = `${name}|${weight}`;
  if (customFontCache.has(key)) return customFontCache.get(key)!;

  const compact = name.replace(/\s+/g, "");
  const dashed = name.replace(/\s+/g, "-");
  const weightSuffix = weight === 700 ? "Bold" : "Regular";
  const localCandidates = [
    path.join(ASSETS_DIR, "fonts", `${dashed}-${weight}.ttf`),
    ...[name, compact, dashed].flatMap((n) => [
      path.join(ASSETS_DIR, `${n}-${weightSuffix}.ttf`),
      path.join(ASSETS_DIR, `${n}.ttf`),
    ]),
  ];
  for (const p of localCandidates) {
    try {
      const data = toArrayBuffer(await fs.readFile(p));
      customFontCache.set(key, data);
      return data;
    } catch {}
  }

  const downloaded = await fetchGoogleFont(name, weight);
  if (downloaded) {
    try {
      await fs.mkdir(path.join(ASSETS_DIR, "fonts"), { recursive: true });
      await fs.writeFile(path.join(ASSETS_DIR, "fonts", `${dashed}-${weight}.ttf`), downloaded);
    } catch {}
    const data = toArrayBuffer(downloaded);
    customFontCache.set(key, data);
    return data;
  }

  // Don't cache failures permanently — a later render may have network again
  return null;
}

// ── Glyph coverage (reads the TrueType/OpenType cmap table) ───────────────────
const CZECH_GLYPHS = "áčďéěíňóřšťúůýžÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ";

// Returns the characters of `chars` that the font has no glyph for, or null if unreadable.
function missingGlyphs(font: ArrayBuffer, chars: string): string[] | null {
  try {
    const v = new DataView(font);
    const numTables = v.getUint16(4);
    let cmap = -1;
    for (let i = 0; i < numTables; i++) {
      const rec = 12 + i * 16;
      if (String.fromCharCode(v.getUint8(rec), v.getUint8(rec + 1), v.getUint8(rec + 2), v.getUint8(rec + 3)) === "cmap") {
        cmap = v.getUint32(rec + 8);
        break;
      }
    }
    if (cmap < 0) return null;

    // Prefer a full-Unicode (format 12) subtable, else BMP (format 4)
    let sub4 = -1, sub12 = -1;
    const n = v.getUint16(cmap + 2);
    for (let i = 0; i < n; i++) {
      const rec = cmap + 4 + i * 8;
      const platform = v.getUint16(rec), encoding = v.getUint16(rec + 2);
      if (platform !== 0 && !(platform === 3 && (encoding === 1 || encoding === 10))) continue;
      const off = cmap + v.getUint32(rec + 4);
      const format = v.getUint16(off);
      if (format === 12) sub12 = off;
      else if (format === 4) sub4 = off;
    }

    const has = (cp: number): boolean => {
      if (sub12 >= 0) {
        const groups = v.getUint32(sub12 + 12);
        for (let g = 0; g < groups; g++) {
          const p = sub12 + 16 + g * 12;
          if (cp >= v.getUint32(p) && cp <= v.getUint32(p + 4)) return true;
        }
        return false;
      }
      if (sub4 < 0) return false;
      const segX2 = v.getUint16(sub4 + 6);
      const ends = sub4 + 14, starts = ends + segX2 + 2, deltas = starts + segX2, ranges = deltas + segX2;
      for (let s = 0; s < segX2; s += 2) {
        const end = v.getUint16(ends + s);
        if (cp > end) continue;
        const start = v.getUint16(starts + s);
        if (cp < start) return false;
        const rangeOffset = v.getUint16(ranges + s);
        if (rangeOffset === 0) return ((cp + v.getInt16(deltas + s)) & 0xffff) !== 0;
        const glyph = v.getUint16(ranges + s + rangeOffset + (cp - start) * 2);
        return glyph !== 0;
      }
      return false;
    };
    return [...chars].filter((c) => !has(c.codePointAt(0)!));
  } catch {
    return null;
  }
}

// Google Fonts serves some families in an old version without Central European letters.
// These substitutes are the same design with full coverage.
const FONT_SUBSTITUTES: Record<string, string> = {
  lato: "Carlito", // Carlito is built from Lato 2.0
};

type SatoriFont = { name: string; data: ArrayBuffer; weight: 400 | 700; style: "normal" };

interface FontSet {
  headingFamily: string;
  bodyFamily: string;
  satorifonts: SatoriFont[];
  warnings: string[];
}

async function buildFontSet(style?: BrandStyle): Promise<FontSet> {
  const baseFont = await getBaseFont();
  const satorifonts: SatoriFont[] = [
    { name: "Base", data: baseFont, weight: 400, style: "normal" },
    { name: "Base", data: baseFont, weight: 700, style: "normal" },
  ];
  const warnings: string[] = [];

  async function loadPair(name: string) {
    const regular = await loadCustomFont(name, 400);
    const bold = (await loadCustomFont(name, 700)) ?? regular;
    return regular || bold ? { regular: (regular ?? bold)!, bold: bold! } : null;
  }

  async function register(family?: string): Promise<string> {
    const name = family?.trim();
    if (!name) return "Base";
    if (satorifonts.some((f) => f.name === name)) return name;

    let pair = await loadPair(name);
    if (!pair) {
      warnings.push(`Font „${name}“ nebyl nalezen (assets/ ani Google Fonts) — použit náhradní font.`);
      return "Base";
    }

    const missing = missingGlyphs(pair.regular, CZECH_GLYPHS) ?? [];
    if (missing.length) {
      const substitute = FONT_SUBSTITUTES[name.toLowerCase()];
      const subPair = substitute ? await loadPair(substitute) : null;
      if (subPair && (missingGlyphs(subPair.regular, CZECH_GLYPHS) ?? ["?"]).length === 0) {
        pair = subPair;
      } else {
        warnings.push(
          `Font „${name}“ neobsahuje znaky ${missing.join(" ")} — zobrazí se jiným fontem. Zvolte font s podporou češtiny.`
        );
      }
    }

    // Registered under the requested name so headings/body keep referring to it
    satorifonts.push({ name, data: pair.regular, weight: 400, style: "normal" });
    satorifonts.push({ name, data: pair.bold, weight: 700, style: "normal" });
    return name;
  }

  const headingFamily = await register(style?.headingFont);
  const bodyFamily = await register(style?.textFont);
  for (const w of warnings) console.warn(`[image-renderer] ${w}`);
  return { headingFamily, bodyFamily, satorifonts, warnings };
}

// Font sizes: brand/post setting if given, else the template's default
function sizes(style: BrandStyle, headingDefault: number, textDefault: number) {
  return { headingSize: style.headingSize ?? headingDefault, textSize: style.textSize ?? textDefault };
}

// ── Contrast helpers (WCAG relative luminance) ────────────────────────────────
type RGB = [number, number, number];

function parseColor(c?: string): RGB | null {
  if (!c) return null;
  const hex = c.trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].split("").map((x) => x + x).join("") : hex[1].slice(0, 6);
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgb = c.trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  return rgb ? [+rgb[1], +rgb[2], +rgb[3]] : null;
}

function toHex(rgb: RGB): string {
  return "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");
}

// Drop empty/invalid values so they fall back to brand/default instead of rendering as black
export function cleanStyle(style?: BrandStyle | null): BrandStyle {
  const out: BrandStyle = {};
  if (!style) return out;
  for (const key of ["backgroundColor", "headingColor", "textColor"] as const) {
    const rgb = parseColor(style[key]);
    if (rgb) out[key] = toHex(rgb);
  }
  for (const key of ["headingFont", "textFont"] as const) {
    const v = style[key]?.trim();
    if (v) out[key] = v;
  }
  const clampSize = (v: unknown, min: number, max: number) => {
    const n = typeof v === "string" ? parseFloat(v) : typeof v === "number" ? v : NaN;
    return Number.isFinite(n) && n > 0 ? Math.round(Math.min(max, Math.max(min, n))) : undefined;
  };
  const hs = clampSize(style.headingSize, 24, 96);
  const ts = clampSize(style.textSize, 16, 60);
  if (hs) out.headingSize = hs;
  if (ts) out.textSize = ts;
  return out;
}

function luminance([r, g, b]: RGB): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrastRatio(a: RGB, b: RGB): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// Keep the requested hue but push it toward white/black until it meets the contrast ratio
function ensureContrast(color: string, bg: RGB, min = 4.5): string {
  const rgb = parseColor(color);
  if (!rgb) return color;
  if (contrastRatio(rgb, bg) >= min) return color;
  const target: RGB = luminance(bg) > 0.4 ? [0, 0, 0] : [255, 255, 255];
  for (let t = 0.1; t <= 1.001; t += 0.1) {
    const mixed = rgb.map((v, i) => Math.round(v + (target[i] - v) * t)) as RGB;
    if (contrastRatio(mixed, bg) >= min) return `rgb(${mixed.join(",")})`;
  }
  return luminance(bg) > 0.4 ? "#000000" : "#ffffff";
}

// Text over a photo sits on a semi-opaque box. Contrast is checked against the worst case
// photo pixel showing through (white under the dark box, black under the light box).
interface Scrim {
  css: string;
  worstBg: RGB;
  dark: boolean;
}
const DARK_SCRIM: Scrim = { css: "rgba(0,0,0,0.7)", worstBg: [77, 77, 77], dark: true };
const LIGHT_SCRIM: Scrim = { css: "rgba(255,255,255,0.9)", worstBg: [230, 230, 230], dark: false };

// Large headings need 3:1, body text 4.5:1 (WCAG AA)
const HEADING_MIN = 3;
const BODY_MIN = 4.5;

// Pick the box that lets the brand's exact colours read best; only then nudge colours if still needed
function resolveTextOnScrim(style: BrandStyle): { scrim: Scrim; headingColor: string; textColor: string } {
  const score = (s: Scrim) => {
    const h = parseColor(style.headingColor ?? (s.dark ? "#ffffff" : "#111111"))!;
    const b = parseColor(style.textColor ?? (s.dark ? "#f2f2f2" : "#222222"))!;
    return Math.min(contrastRatio(h, s.worstBg) / HEADING_MIN, contrastRatio(b, s.worstBg) / BODY_MIN);
  };
  const scrim = !style.headingColor && !style.textColor
    ? DARK_SCRIM
    : score(LIGHT_SCRIM) > score(DARK_SCRIM) ? LIGHT_SCRIM : DARK_SCRIM;
  return {
    scrim,
    headingColor: ensureContrast(style.headingColor ?? (scrim.dark ? "#ffffff" : "#111111"), scrim.worstBg, HEADING_MIN),
    textColor: ensureContrast(style.textColor ?? (scrim.dark ? "#f2f2f2" : "#222222"), scrim.worstBg, BODY_MIN),
  };
}

// Average colour of the photo's outer edge, and whether that edge is a plain backdrop
// (studio product shot) or busy (lifestyle photo).
async function analyzeEdges(dataUrl: string): Promise<{ color: string; plain: boolean } | null> {
  try {
    const buf = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
    const N = 16;
    const { data, info } = await sharp(buf)
      .removeAlpha()
      .resize(N, N, { fit: "fill" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const px: RGB[] = [];
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        if (x > 0 && x < N - 1 && y > 0 && y < N - 1) continue;
        const i = (y * N + x) * info.channels;
        px.push([data[i], data[i + 1], data[i + 2]]);
      }
    }
    // Median, so a product touching the edge doesn't tint the backdrop colour
    const median = [0, 1, 2].map((c) => {
      const s = px.map((p) => p[c]).sort((a, b) => a - b);
      return s[Math.floor(s.length / 2)];
    }) as RGB;
    const close = px.filter((p) => Math.max(...p.map((v, c) => Math.abs(v - median[c]))) <= 14).length;
    return { color: toHex(median), plain: close / px.length >= 0.75 };
  } catch {
    return null;
  }
}

// Crop away the plain backdrop so the product itself fills the card. Works on a blurred
// thumbnail with a tight tolerance so pale garment parts and shadows count as product.
// Falls back to the original photo whenever the result looks implausible.
async function trimBackdrop(dataUrl: string, backdrop: string): Promise<string> {
  try {
    const buf = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
    const meta = await sharp(buf).rotate().metadata();
    const fullW = meta.autoOrient?.width ?? meta.width ?? 0;
    const fullH = meta.autoOrient?.height ?? meta.height ?? 0;
    if (!fullW || !fullH) return dataUrl;

    const { data, info } = await sharp(buf)
      .rotate()
      .removeAlpha()
      .resize(240, 240, { fit: "inside" })
      .blur(1.2)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const bg = parseColor(backdrop)!;
    const { width: w, height: h, channels } = info;
    const rowHits = new Array(h).fill(0);
    const colHits = new Array(w).fill(0);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * channels;
        const d = Math.max(Math.abs(data[i] - bg[0]), Math.abs(data[i + 1] - bg[1]), Math.abs(data[i + 2] - bg[2]));
        if (d > 7) { rowHits[y]++; colHits[x]++; }
      }
    }
    // A row/column counts as product only with a few hits, so stray specks don't widen the box
    const minHits = 3;
    const top = rowHits.findIndex((n) => n >= minHits);
    const bottom = h - 1 - [...rowHits].reverse().findIndex((n) => n >= minHits);
    const left = colHits.findIndex((n) => n >= minHits);
    const right = w - 1 - [...colHits].reverse().findIndex((n) => n >= minHits);
    if (top < 0 || left < 0) return dataUrl;

    const boxArea = ((right - left + 1) * (bottom - top + 1)) / (w * h);
    if (boxArea > 0.85 || boxArea < 0.03) return dataUrl;

    // Margin of backdrop around the product: never clips edges/shadows, and gives room to feather
    const pad = 0.05;
    const sx = fullW / w, sy = fullH / h;
    const x0 = Math.max(0, Math.floor((left - w * pad) * sx));
    const y0 = Math.max(0, Math.floor((top - h * pad) * sy));
    const x1 = Math.min(fullW, Math.ceil((right + 1 + w * pad) * sx));
    const y1 = Math.min(fullH, Math.ceil((bottom + 1 + h * pad) * sy));
    const cw = x1 - x0, ch = y1 - y0;

    // Fade the crop's edges to transparent so the card colour shows through and no rectangle
    // is visible when the backdrop has a slight gradient. Fade stays within the padding.
    // Blurred rect inset by f with sigma f/2: opacity ramps 0→1 over the outer ~2f px, i.e. 80% of the pad
    const f = Math.max(2, Math.round(Math.min(w * pad * sx, h * pad * sy) * 0.4));
    const mask = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${cw}" height="${ch}">` +
        `<defs><filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${f / 2}"/></filter></defs>` +
        `<rect x="${f}" y="${f}" width="${Math.max(1, cw - f * 2)}" height="${Math.max(1, ch - f * 2)}" fill="#fff" filter="url(#b)"/>` +
      `</svg>`
    );
    const cropped = await sharp(buf)
      .rotate()
      .extract({ left: x0, top: y0, width: cw, height: ch })
      .ensureAlpha()
      .composite([{ input: mask, blend: "dest-in" }])
      .png()
      .toBuffer();
    return `data:image/png;base64,${cropped.toString("base64")}`;
  } catch {
    return dataUrl;
  }
}

function detectMime(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return "image/webp";
  return "image/jpeg";
}

async function loadPhotoBase64(photoPath?: string, photoUrl?: string): Promise<string | null> {
  // Uploaded file takes priority
  if (photoPath) {
    try {
      const buf = await fs.readFile(photoPath);
      const mime = detectMime(buf);
      return `data:${mime};base64,${buf.toString("base64")}`;
    } catch {}
  }
  // Fall back to fetching an external URL (e.g. WooCommerce product image)
  if (photoUrl) {
    try {
      const res = await fetch(photoUrl, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      const mime = detectMime(buf);
      return `data:${mime};base64,${buf.toString("base64")}`;
    } catch {}
  }
  return null;
}

// Arial/Liberation have no emoji glyphs — strip them so Satori doesn't render boxes
function stripEmoji(text: string): string {
  return text
    .replace(/\p{Emoji_Presentation}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function wrapText(text: string, maxLen: number): string {
  const clean = stripEmoji(text);
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 1) + "…";
}

// ── Single-post template (1080×1080) ──────────────────────────────────────────
async function renderSinglePost(input: RenderInput): Promise<Buffer> {
  const { copy, brandColors, photoPath, photoUrl, productBadge } = input;
  const style = cleanStyle(input.style);
  const photoB64 = await loadPhotoBase64(photoPath, photoUrl);
  const caption = wrapText(copy.caption ?? "", 200);
  const cta = stripEmoji(copy.cta ?? "");
  const fonts = await buildFontSet(style);
  const sz = sizes(style, 44, 32);

  const bgColor = style.backgroundColor ?? brandColors.primary;
  const { scrim, headingColor, textColor } = resolveTextOnScrim(style);

  const svg = await satori(
    ({
      type: "div",
      props: {
        style: {
          width: 1080,
          height: 1080,
          backgroundColor: bgColor,
          display: "flex",
          flexDirection: "column",
          fontFamily: fonts.bodyFamily,
          position: "relative",
          overflow: "hidden",
        },
        children: [
          // Photo background or gradient block
          photoB64
            ? {
                type: "img",
                props: {
                  src: photoB64,
                  style: {
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: 1080,
                    height: 1080,
                    objectFit: "cover",
                    // Lighter photo so text reads better on top
                    opacity: 0.7,
                  },
                },
              }
            : {
                type: "div",
                props: {
                  style: {
                    display: "flex",
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: 1080,
                    height: 1080,
                    backgroundImage: `linear-gradient(135deg, ${bgColor} 0%, ${brandColors.accent} 100%)`,
                  },
                },
              },
          // Bottom darkening only pairs with the dark box; a light box sits directly on the photo
          scrim.dark
            ? {
                type: "div",
                props: {
                  style: {
                    display: "flex",
                    position: "absolute",
                    bottom: 0,
                    left: 0,
                    right: 0,
                    height: 580,
                    backgroundImage: "linear-gradient(rgba(0,0,0,0), rgba(0,0,0,0.85))",
                  },
                },
              }
            : null,
          // Text block with dark scrim behind it when photo present
          {
            type: "div",
            props: {
              style: {
                position: "absolute",
                bottom: 64,
                left: 64,
                right: 64,
                display: "flex",
                flexDirection: "column",
                gap: 18,
                backgroundColor: scrim.css,
                borderRadius: 20,
                paddingLeft: 40,
                paddingRight: 40,
                paddingTop: 36,
                paddingBottom: 36,
              },
              children: [
                {
                  type: "p",
                  props: {
                    style: {
                      fontSize: sz.headingSize,
                      fontWeight: 700,
                      fontFamily: fonts.headingFamily,
                      color: headingColor,
                      lineHeight: 1.25,
                      margin: 0,
                    },
                    children: caption,
                  },
                },
                cta
                  ? {
                      type: "p",
                      props: {
                        style: {
                          fontSize: sz.textSize,
                          lineHeight: 1.4,
                          fontFamily: fonts.bodyFamily,
                          color: textColor,
                          fontWeight: 600,
                          margin: 0,
                          marginTop: 4,
                        },
                        children: cta,
                      },
                    }
                  : null,
              ].filter(Boolean),
            },
          },
          // Product price badge (top-right)
          productBadge
            ? {
                type: "div",
                props: {
                  style: {
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "flex-end",
                    position: "absolute",
                    top: 56,
                    right: 72,
                  },
                  children: [
                    productBadge.originalPrice
                      ? {
                          type: "span",
                          props: {
                            style: {
                              fontSize: 20,
                              color: "rgba(255,255,255,0.6)",
                              textDecoration: "line-through",
                              marginBottom: 4,
                            },
                            children: productBadge.originalPrice,
                          },
                        }
                      : null,
                    {
                      type: "div",
                      props: {
                        style: {
                          display: "flex",
                          backgroundColor: brandColors.accent,
                          borderRadius: 32,
                          paddingLeft: 20,
                          paddingRight: 20,
                          paddingTop: 10,
                          paddingBottom: 10,
                        },
                        children: {
                          type: "span",
                          props: {
                            style: { fontSize: 26, color: "#ffffff", fontWeight: 700 },
                            children: productBadge.price,
                          },
                        },
                      },
                    },
                  ].filter(Boolean),
                },
              }
            : null,
        ].filter(Boolean),
      },
    }) as ReactNode,
    {
      width: 1080,
      height: 1080,
      fonts: fonts.satorifonts,
    }
  );

  return Buffer.from(new Resvg(svg).render().asPng());
}

// ── Carousel product slide (slides 2+ with a photo) ───────────────────────────
// Photo in a large inset card (whole product visible), compact text block underneath.
const PS_MARGIN = 56;
const PS_CARD_MAX_H = 670;
const PS_CARD_MIN_H = 380;
const PS_GAP = 40;

async function renderProductSlide(
  slide: CarouselSlide,
  slideIndex: number,
  totalSlides: number,
  photoB64: string,
  style: BrandStyle,
  fonts: FontSet
): Promise<Buffer> {
  const slideBg = style.backgroundColor ?? "#ffffff";
  const textBg: RGB = parseColor(slideBg) ?? [255, 255, 255];
  const darkBg = luminance(textBg) < 0.4;
  const headingColor = ensureContrast(style.headingColor ?? (darkBg ? "#ffffff" : "#111111"), textBg, HEADING_MIN);
  const textColor = ensureContrast(style.textColor ?? (darkBg ? "#f2f2f2" : "#333333"), textBg, BODY_MIN);

  const edges = await analyzeEdges(photoB64);
  // Plain studio backdrop → show the whole product on a card matching the backdrop.
  // Busy lifestyle photo → fill the card (no mismatched bars).
  const showWhole = edges?.plain ?? false;
  const cardBg = showWhole ? edges!.color : slideBg;
  const cardW = 1080 - PS_MARGIN * 2;

  // Size the photo card to leave room for the text at the chosen font sizes
  const sz = sizes(style, 42, 26);
  const headline = wrapText(slide.headline ?? "", 70);
  const body = slide.body ? wrapText(slide.body, 140) : "";
  const textW = 1080 - (PS_MARGIN + 8) * 2;
  const estLines = (t: string, size: number, charW: number) => (t ? Math.ceil((t.length * size * charW) / textW) : 0);
  const textH =
    5 + 14 + estLines(headline, sz.headingSize, 0.52) * sz.headingSize * 1.15 +
    (body ? 14 + estLines(body, sz.textSize, 0.5) * sz.textSize * 1.45 : 0);
  const cardH = Math.round(Math.min(PS_CARD_MAX_H, Math.max(PS_CARD_MIN_H, 1080 - PS_MARGIN * 2 - PS_GAP - textH)));
  const textTop = PS_MARGIN + cardH + PS_GAP;

  const imgSrc = showWhole ? await trimBackdrop(photoB64, edges!.color) : photoB64;
  // Breathing room between the trimmed product and the card edge
  const inset = showWhole ? 24 : 0;

  const svg = await satori(
    ({
      type: "div",
      props: {
        style: {
          width: 1080,
          height: 1080,
          backgroundColor: slideBg,
          display: "flex",
          position: "relative",
          fontFamily: fonts.bodyFamily,
          overflow: "hidden",
        },
        children: [
          // Photo card
          {
            type: "div",
            props: {
              style: {
                position: "absolute",
                top: PS_MARGIN,
                left: PS_MARGIN,
                width: cardW,
                height: cardH,
                display: "flex",
                backgroundColor: cardBg,
                borderRadius: 28,
                overflow: "hidden",
              },
              children: {
                type: "img",
                props: {
                  src: imgSrc,
                  // Absolute positioning: Satori ignores objectFit on a flex-sized img
                  style: {
                    position: "absolute",
                    top: inset,
                    left: inset,
                    width: cardW - inset * 2,
                    height: cardH - inset * 2,
                    objectFit: showWhole ? "contain" : "cover",
                  },
                },
              },
            },
          },
          // Slide counter, inside the card's top-right corner
          {
            type: "div",
            props: {
              style: {
                position: "absolute",
                top: PS_MARGIN + 24,
                right: PS_MARGIN + 24,
                display: "flex",
                backgroundColor: "rgba(0,0,0,0.45)",
                borderRadius: 24,
                paddingLeft: 16,
                paddingRight: 16,
                paddingTop: 8,
                paddingBottom: 8,
              },
              children: {
                type: "span",
                props: {
                  style: { fontSize: 22, color: "#ffffff" },
                  children: `${slideIndex + 1} / ${totalSlides}`,
                },
              },
            },
          },
          // Text block directly under the card
          {
            type: "div",
            props: {
              style: {
                position: "absolute",
                top: textTop,
                left: PS_MARGIN + 8,
                right: PS_MARGIN + 8,
                bottom: PS_MARGIN - 8,
                display: "flex",
                flexDirection: "column",
                gap: 14,
              },
              children: [
                {
                  type: "div",
                  props: {
                    style: { width: 56, height: 5, borderRadius: 3, backgroundColor: headingColor },
                  },
                },
                {
                  type: "p",
                  props: {
                    style: {
                      fontSize: sz.headingSize,
                      fontWeight: 700,
                      fontFamily: fonts.headingFamily,
                      color: headingColor,
                      lineHeight: 1.15,
                      margin: 0,
                    },
                    children: headline,
                  },
                },
                body
                  ? {
                      type: "p",
                      props: {
                        style: {
                          fontSize: sz.textSize,
                          fontFamily: fonts.bodyFamily,
                          color: textColor,
                          lineHeight: 1.45,
                          margin: 0,
                        },
                        children: body,
                      },
                    }
                  : null,
              ].filter(Boolean),
            },
          },
        ],
      },
    }) as ReactNode,
    { width: 1080, height: 1080, fonts: fonts.satorifonts }
  );

  return Buffer.from(new Resvg(svg).render().asPng());
}

// ── Carousel slide template (1080×1080) ───────────────────────────────────────
async function renderCarouselSlide(
  slide: CarouselSlide,
  slideIndex: number,
  totalSlides: number,
  brandName: string,
  brandColors: { primary: string; accent: string },
  photoB64: string | null,
  rawStyle?: BrandStyle
): Promise<Buffer> {
  const isFirst = slideIndex === 0;
  const style = cleanStyle(rawStyle);
  const fonts = await buildFontSet(style);

  if (!isFirst && photoB64) {
    return renderProductSlide(slide, slideIndex, totalSlides, photoB64, style, fonts);
  }
  // Cover heading stays a step larger than the chosen heading size
  const sz = sizes(style, 44, 30);
  const headingPx = isFirst ? Math.round(sz.headingSize * 1.18) : sz.headingSize;

  const bgColor = style.backgroundColor ?? brandColors.primary;
  // Cover slide: text over photo/brand colour → scrim box. Content slides: text on plain slide background.
  const textOnScrim = isFirst;
  const slideBg = isFirst ? bgColor : (style.backgroundColor ?? "#ffffff");
  let scrim: Scrim = DARK_SCRIM;
  let headingColor: string;
  let textColor: string;
  if (textOnScrim) {
    ({ scrim, headingColor, textColor } = resolveTextOnScrim(style));
  } else {
    const textBg: RGB = parseColor(slideBg) ?? [255, 255, 255];
    const darkBg = luminance(textBg) < 0.4;
    headingColor = ensureContrast(style.headingColor ?? (darkBg ? "#ffffff" : "#111111"), textBg, HEADING_MIN);
    textColor = ensureContrast(style.textColor ?? (darkBg ? "#f2f2f2" : "#333333"), textBg, BODY_MIN);
  }

  const svg = await satori(
    ({
      type: "div",
      props: {
        style: {
          width: 1080,
          height: 1080,
          backgroundColor: slideBg,
          display: "flex",
          flexDirection: "column",
          fontFamily: fonts.bodyFamily,
          position: "relative",
          overflow: "hidden",
        },
        children: [
          // Full-bleed photo (cover slide only; content slides with a photo use renderProductSlide)
          photoB64
            ? {
                type: "img",
                props: {
                  src: photoB64,
                  style: {
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: 1080,
                    height: 1080,
                    objectFit: "cover",
                    opacity: scrim.dark ? 0.6 : 1,
                  },
                },
              }
            : null,
          // Cover slide: bottom darkening only pairs with the dark box
          isFirst
            ? scrim.dark
              ? {
                  type: "div",
                  props: {
                    style: {
                      display: "flex",
                      position: "absolute",
                      bottom: 0,
                      left: 0,
                      right: 0,
                      height: 560,
                      backgroundImage: "linear-gradient(rgba(0,0,0,0), rgba(0,0,0,0.85))",
                    },
                  },
                }
              : null
            : null,
          // Accent bar on non-cover slides without photo
          !isFirst
            ? {
                type: "div",
                props: {
                  style: {
                    display: "flex",
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: 12,
                    height: 1080,
                    backgroundColor: brandColors.accent,
                  },
                },
              }
            : null,
          // Text content
          {
            type: "div",
            props: {
              style: {
                position: "absolute",
                ...(isFirst
                  ? { bottom: 80, left: 72, right: 72 }
                  : { top: 0, bottom: 0, left: 80, right: 60 }),
                display: "flex",
                flexDirection: "column",
                justifyContent: isFirst ? "flex-end" : "center",
                gap: 20,
                ...(textOnScrim ? {
                  backgroundColor: scrim.css,
                  borderRadius: 20,
                  paddingLeft: 44,
                  paddingRight: 44,
                  paddingTop: 40,
                  paddingBottom: 40,
                } : {}),
              },
              children: [
                {
                  type: "p",
                  props: {
                    style: {
                      fontSize: headingPx,
                      fontWeight: 700,
                      fontFamily: fonts.headingFamily,
                      color: headingColor,
                      lineHeight: 1.2,
                      margin: 0,
                    },
                    children: stripEmoji(slide.headline),
                  },
                },
                slide.body
                  ? {
                      type: "p",
                      props: {
                        style: {
                          fontSize: sz.textSize,
                          fontFamily: fonts.bodyFamily,
                          color: textColor,
                          lineHeight: 1.5,
                          margin: 0,
                          marginTop: 4,
                        },
                        children: wrapText(slide.body ?? "", 160),
                      },
                    }
                  : null,
              ].filter(Boolean),
            },
          },
          // Slide counter
          {
            type: "div",
            props: {
              style: {
                position: "absolute",
                top: 56,
                right: 72,
                display: "flex",
                gap: 8,
                alignItems: "center",
                backgroundColor: "rgba(0,0,0,0.4)",
                borderRadius: 24,
                paddingLeft: 16,
                paddingRight: 16,
                paddingTop: 8,
                paddingBottom: 8,
              },
              children: [
                {
                  type: "span",
                  props: {
                    style: {
                      fontSize: 22,
                      color: "rgba(255,255,255,0.9)",
                    },
                    children: `${slideIndex + 1} / ${totalSlides}`,
                  },
                },
              ],
            },
          },
        ].filter(Boolean),
      },
    }) as ReactNode,
    {
      width: 1080,
      height: 1080,
      fonts: fonts.satorifonts,
    }
  );

  return Buffer.from(new Resvg(svg).render().asPng());
}

// ── Public API ────────────────────────────────────────────────────────────────
export async function renderContentImage(input: RenderInput): Promise<RenderResult> {
  await fs.mkdir(OUTPUT_DIR, { recursive: true });
  const photoB64 = await loadPhotoBase64(input.photoPath, input.photoUrl);

  const paths: string[] = [];
  const urls: string[] = [];

  if (input.format === "carousel" && input.copy.carousel_slides?.length) {
    const slides = input.copy.carousel_slides;
    for (let i = 0; i < slides.length; i++) {
      const slidePhotoB64 = input.photoPaths?.[i]
        ? (await loadPhotoBase64(input.photoPaths[i])) ?? photoB64
        : photoB64;
      const png = await renderCarouselSlide(
        slides[i],
        i,
        slides.length,
        input.brandName,
        input.brandColors,
        slidePhotoB64,
        input.style
      );
      const filename = `${uuid()}.png`;
      const filePath = path.join(OUTPUT_DIR, filename);
      await fs.writeFile(filePath, png);
      paths.push(filePath);
      urls.push(`/api/uploads/${filename}`);
    }
  } else {
    const png = await renderSinglePost(input);
    const filename = `${uuid()}.png`;
    const filePath = path.join(OUTPUT_DIR, filename);
    await fs.writeFile(filePath, png);
    paths.push(filePath);
    urls.push(`/api/uploads/${filename}`);
  }

  // Fonts are cached, so this only re-reads the warnings from the set used above
  const { warnings } = await buildFontSet(cleanStyle(input.style));
  return { paths, urls, warnings };
}

export function defaultBrandColors(dna: { colors?: string[] }): {
  primary: string;
  accent: string;
} {
  const colors = dna.colors ?? [];
  return {
    primary: colors[0] ?? "#1a1a2e",
    accent: colors[1] ?? "#e94560",
  };
}
