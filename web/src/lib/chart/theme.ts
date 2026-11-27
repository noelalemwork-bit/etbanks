// Chart tokens. Categorical order + steps from the validated reference palette
// (dataviz skill, palette.md); bank brand colours are used instead when the
// banks in one chart are distinguishable (see pickColors).

export type Tokens = {
  mode: "light" | "dark";
  surface: string;
  ink: string;
  ink2: string;
  muted: string;
  grid: string;
  axis: string;
  ring: string;
  categorical: string[];
  seq: string[];
  diverging: [string, string, string];
  font: string;
};

const SEQ = ["#cde2fb", "#9ec5f4", "#6da7ec", "#3987e5", "#256abf", "#184f95", "#0d366b"];

export const LIGHT: Tokens = {
  mode: "light",
  surface: "#fcfcfb",
  ink: "#0b0b0b",
  ink2: "#52514e",
  muted: "#898781",
  grid: "#e1e0d9",
  axis: "#c3c2b7",
  ring: "rgba(11,11,11,0.10)",
  categorical: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"],
  seq: SEQ,
  diverging: ["#e34948", "#f0efec", "#2a78d6"], // negative = red, positive = blue
  font: "system-ui, sans-serif",
};

export const DARK: Tokens = {
  mode: "dark",
  surface: "#1a1a19",
  ink: "#f0efec",
  ink2: "#c3c2b7",
  muted: "#898781",
  grid: "#2c2c2a",
  axis: "#383835",
  ring: "rgba(255,255,255,0.10)",
  categorical: ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#0ca30c", "#9085e9", "#e66767"],
  seq: [...SEQ].reverse(), // near-zero recedes into the dark surface
  diverging: ["#e66767", "#383835", "#3987e5"],
  font: "system-ui, sans-serif",
};

// --- colour distance (OKLab, x100) used to decide if brand colours can stand in for slots
function srgbToLinear(c: number) {
  c /= 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
function oklab(hex: string): [number, number, number] {
  const n = parseInt(hex.replace("#", "").slice(0, 6), 16);
  const r = srgbToLinear((n >> 16) & 255), g = srgbToLinear((n >> 8) & 255), b = srgbToLinear(n & 255);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
export function deltaE(a: string, b: string) {
  const [l1, a1, b1] = oklab(a), [l2, a2, b2] = oklab(b);
  return 100 * Math.hypot(l1 - l2, a1 - a2, b1 - b2);
}
function luminance(hex: string) {
  const n = parseInt(hex.replace("#", "").slice(0, 6), 16);
  return 0.2126 * srgbToLinear((n >> 16) & 255) + 0.7152 * srgbToLinear((n >> 8) & 255) + 0.0722 * srgbToLinear(n & 255);
}

/**
 * Colours for a set of entities in display order. Brand colours win when every
 * pair is >= 15 OKLab apart (the normal-vision floor) and readable on the
 * surface; otherwise the whole chart uses palette slots in fixed order — never a
 * mix, so a bank never wears another bank's brand colour.
 */
export function pickColors(entities: { key: string; brand?: string | null }[], t: Tokens): Map<string, string> {
  const out = new Map<string, string>();
  const brands = entities.map((e) => e.brand ?? null);
  const surfaceL = luminance(t.surface);
  const usable =
    brands.every((b): b is string => !!b && /^#[0-9a-f]{6}$/i.test(b)) &&
    brands.every((b) => {
      const L = luminance(b);
      const contrast = (Math.max(L, surfaceL) + 0.05) / (Math.min(L, surfaceL) + 0.05);
      return contrast >= 1.6;
    }) &&
    brands.every((b, i) => brands.every((c, j) => j <= i || deltaE(b, c) >= 15));
  entities.forEach((e, i) => out.set(e.key, usable ? (e.brand as string) : t.categorical[i % t.categorical.length]));
  return out;
}
