import satori from "satori";
import type { ReactNode } from "react";
import { Resvg } from "@resvg/resvg-js";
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

// Try to load a named font from assets/ — returns null if not found
async function loadCustomFont(name: string): Promise<ArrayBuffer | null> {
  if (customFontCache.has(name)) return customFontCache.get(name)!;
  const variants = [
    `${name}.ttf`,
    `${name}-Regular.ttf`,
    `${name.replace(/ /g, "")}.ttf`,
    `${name.replace(/ /g, "")}-Regular.ttf`,
    `${name.replace(/ /g, "-")}.ttf`,
    `${name.replace(/ /g, "-")}-Regular.ttf`,
  ];
  for (const filename of variants) {
    try {
      const buf = await fs.readFile(path.join(ASSETS_DIR, filename));
      const data = buf.buffer as ArrayBuffer;
      customFontCache.set(name, data);
      return data;
    } catch {}
  }
  customFontCache.set(name, null);
  return null;
}

interface FontSet {
  headingData: ArrayBuffer;
  bodyData: ArrayBuffer;
  headingFamily: string;
  bodyFamily: string;
  satorifonts: { name: string; data: ArrayBuffer; weight: 400 | 700; style: "normal" }[];
}

async function buildFontSet(style?: BrandStyle): Promise<FontSet> {
  const baseFont = await getBaseFont();
  const headingCustom = style?.headingFont ? await loadCustomFont(style.headingFont) : null;
  const bodyCustom = style?.textFont ? await loadCustomFont(style.textFont) : null;

  const headingData = headingCustom ?? baseFont;
  const bodyData = bodyCustom ?? baseFont;
  const headingFamily = headingCustom ? (style!.headingFont as string) : "Base";
  const bodyFamily = bodyCustom ? (style!.textFont as string) : "Base";

  // Deduplicate font registrations
  const fontMap = new Map<ArrayBuffer, string>();
  fontMap.set(baseFont, "Base");
  if (headingCustom) fontMap.set(headingCustom, headingFamily);
  if (bodyCustom && bodyCustom !== headingCustom) fontMap.set(bodyCustom, bodyFamily);

  const satorifonts: FontSet["satorifonts"] = [];
  for (const [data, name] of fontMap) {
    satorifonts.push({ name, data, weight: 400, style: "normal" });
    satorifonts.push({ name, data, weight: 700, style: "normal" });
  }

  return { headingData, bodyData, headingFamily, bodyFamily, satorifonts };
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
  const { copy, brandColors, photoPath, photoUrl, productBadge, style } = input;
  const photoB64 = await loadPhotoBase64(photoPath, photoUrl);
  const caption = wrapText(copy.caption ?? "", 200);
  const cta = stripEmoji(copy.cta ?? "");
  const fonts = await buildFontSet(style);

  const bgColor = style?.backgroundColor ?? brandColors.primary;
  // When a photo is present, default to white text for contrast; brand color only on solid bg
  const headingColor = style?.headingColor ?? "#ffffff";
  const textColor = style?.textColor ?? (photoB64 ? "rgba(255,255,255,0.9)" : brandColors.accent);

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
          // Strong bottom gradient for legibility
          {
            type: "div",
            props: {
              style: {
                display: "flex",
                position: "absolute",
                bottom: 0,
                left: 0,
                right: 0,
                height: 580,
                backgroundImage: "linear-gradient(transparent, rgba(0,0,0,0.92))",
              },
            },
          },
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
                ...(photoB64 ? {
                  backgroundColor: "rgba(0,0,0,0.42)",
                  borderRadius: 20,
                  paddingLeft: 40,
                  paddingRight: 40,
                  paddingTop: 36,
                  paddingBottom: 36,
                } : {}),
              },
              children: [
                {
                  type: "p",
                  props: {
                    style: {
                      fontSize: 44,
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
                          fontSize: 28,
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

// ── Carousel slide template (1080×1080) ───────────────────────────────────────
async function renderCarouselSlide(
  slide: CarouselSlide,
  slideIndex: number,
  totalSlides: number,
  brandName: string,
  brandColors: { primary: string; accent: string },
  photoB64: string | null,
  style?: BrandStyle
): Promise<Buffer> {
  const isFirst = slideIndex === 0;
  const fonts = await buildFontSet(style);

  const bgColor = style?.backgroundColor ?? brandColors.primary;
  // On photo slides default to white; on content slides (non-first, no photo) default to dark
  const headingColor = style?.headingColor ?? (isFirst || photoB64 ? "#ffffff" : "#111111");
  const textColor = style?.textColor ?? (isFirst || photoB64 ? "rgba(255,255,255,0.9)" : "#444444");

  const contentSlideWithPhoto = !isFirst && photoB64;

  const svg = await satori(
    ({
      type: "div",
      props: {
        style: {
          width: 1080,
          height: 1080,
          backgroundColor: isFirst ? bgColor : (style?.backgroundColor ? bgColor : "#ffffff"),
          display: "flex",
          flexDirection: "column",
          fontFamily: fonts.bodyFamily,
          position: "relative",
          overflow: "hidden",
        },
        children: [
          // Photo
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
                    height: isFirst ? 1080 : 520,
                    objectFit: "cover",
                    opacity: isFirst ? 0.6 : 1,
                  },
                },
              }
            : null,
          // Cover slide: strong bottom gradient
          isFirst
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
                    backgroundImage: "linear-gradient(transparent, rgba(0,0,0,0.90))",
                  },
                },
              }
            // Content slide with photo: white fade at photo/text boundary
            : contentSlideWithPhoto
            ? {
                type: "div",
                props: {
                  style: {
                    display: "flex",
                    position: "absolute",
                    top: 380,
                    left: 0,
                    right: 0,
                    height: 160,
                    backgroundImage: `linear-gradient(transparent, ${style?.backgroundColor ?? "#ffffff"})`,
                  },
                },
              }
            : null,
          // Accent bar on non-cover slides without photo
          !isFirst && !photoB64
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
                  : contentSlideWithPhoto
                  ? { top: 520, bottom: 0, left: 56, right: 56 }
                  : { top: 0, bottom: 0, left: 80, right: 60 }),
                display: "flex",
                flexDirection: "column",
                justifyContent: isFirst ? "flex-end" : "center",
                gap: 20,
                // Scrim on photo slides (cover + content-with-photo)
                ...(photoB64 ? {
                  backgroundColor: "rgba(0,0,0,0.45)",
                  borderRadius: isFirst ? 20 : 16,
                  paddingLeft: 44,
                  paddingRight: 44,
                  paddingTop: isFirst ? 40 : 32,
                  paddingBottom: isFirst ? 40 : 32,
                } : {}),
              },
              children: [
                {
                  type: "p",
                  props: {
                    style: {
                      fontSize: isFirst ? 52 : 44,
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
                          fontSize: 28,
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

  return { paths, urls };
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
