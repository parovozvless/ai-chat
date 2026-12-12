/* Theme tokens from a seed hex, in OKLCH space.
   Neutral surfaces stay calm and readable; the seed becomes the single accent. */
(function (global) {
  'use strict';

  /* ---------- sRGB <-> OKLab / OKLCH ---------- */
  const toLin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const toSrgb = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
  const clamp01 = (x) => Math.min(1, Math.max(0, x));

  function hexToRgb(hex) {
    let h = String(hex || '').trim().replace(/^#/, '');
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    if (!/^[0-9a-fA-F]{6}$/.test(h)) return { r: 77, g: 107, b: 254 };
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
  }
  const rgbToHex = (r, g, b) =>
    '#' + [r, g, b].map((v) => Math.round(clamp01(v / 255) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();

  function rgbToOklab({ r, g, b }) {
    const lr = toLin(r / 255), lg = toLin(g / 255), lb = toLin(b / 255);
    const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
    const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
    const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;
    const l_ = Math.cbrt(l), m_ = Math.cbrt(m), s_ = Math.cbrt(s);
    return {
      L: 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
      a: 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
      b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
    };
  }

  function oklabToRgb({ L, a, b }) {
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.291485548 * b;
    const l = l_ * l_ * l_, m = m_ * m_ * m_, s = s_ * s_ * s_;
    const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
    return { r: clamp01(toSrgb(r)) * 255, g: clamp01(toSrgb(g)) * 255, b: clamp01(toSrgb(bl)) * 255 };
  }

  function labToLch({ L, a, b }) {
    return { L, C: Math.hypot(a, b), h: (Math.atan2(b, a) * 180) / Math.PI };
  }
  function lchToLab({ L, C, h }) {
    const rad = (h * Math.PI) / 180;
    return { L, a: Math.cos(rad) * C, b: Math.sin(rad) * C };
  }

  /* Convert seed to LCH, remembering native chroma so we can scale it. */
  function seedLch(hex) {
    const lab = rgbToOklab(hexToRgb(hex));
    const lch = labToLch(lab);
    return { L: lch.L, C: lch.C, h: (lch.h + 360) % 360 };
  }

  /* Tone = perceptual lightness target (0..100), M3-style. */
  /* Tone = CIELAB L* (0..100), like M3 tonal palettes.
     OKLab L is ~= cbrt(Y), so convert L* -> Y -> OKLab L. */
  function toneToOklabL(tone) {
    const lstar = Math.min(100, Math.max(0, tone));
    const Y = lstar <= 8 ? lstar / 903.2962962 : Math.pow((lstar + 16) / 116, 3);
    return Math.cbrt(Y);
  }

  const toneCache = new Map();

  function toneColor(h, c, tone) {
    if (tone <= 0) return '#000000';
    if (tone >= 100) return '#FFFFFF';
    const key = h.toFixed(3) + '|' + c.toFixed(4) + '|' + tone;
    const hit = toneCache.get(key);
    if (hit) return hit;
    // To make tonal ramps behave, we search chroma that keeps the target L
    // while staying inside sRGB.
    const L = toneToOklabL(tone);
    let lo = 0, hi = c, best = null;
    for (let i = 0; i < 22; i++) {
      const mid = (lo + hi) / 2;
      const rgb = oklabToRgb(lchToLab({ L, C: mid, h }));
      // chroma is representable if clamping barely moved the color
      const lab2 = rgbToOklab(rgb);
      const lch2 = labToLch(lab2);
      const ok = Math.abs(lch2.L - L) < 0.012 && Math.abs(lch2.C - mid) < 0.008;
      if (ok) { best = rgb; lo = mid; } else { hi = mid; }
    }
    if (!best) best = oklabToRgb(lchToLab({ L, C: 0, h }));
    const hex = rgbToHex(best.r, best.g, best.b);
    toneCache.set(key, hex);
    return hex;
  }

  function tonalPalette(h, cMax) {
    const out = {};
    [0, 4, 5, 6, 10, 12, 15, 17, 20, 22, 24, 25, 30, 35, 40, 45, 50, 60, 70, 80, 87, 90, 92, 94, 95, 96, 98, 99, 100].forEach((t) => {
      out[t] = toneColor(h, cMax, t);
    });
    return out;
  }

  /* Neutral palettes: slight chroma, with the warm/cool tilt M3 uses. */
  function build(seedHex) {
    const s = seedLch(seedHex);
    const h = s.h;
    // Boost dull seeds so they still feel "Material You"
    const c = Math.max(s.C, 0.085);
    const primary = tonalPalette(h, Math.min(c * 1.28, 0.33));
    const secondary = tonalPalette((h + 18) % 360, Math.min(c * 0.48, 0.14));
    const tertiary = tonalPalette((h + 62) % 360, Math.min(c * 0.86, 0.22));
    const neutral = tonalPalette(h, 0.011);
    const neutralVariant = tonalPalette(h, Math.max(0.03, Math.min(c * 0.3, 0.055)));
    const error = tonalPalette(25, 0.205);
    return { seed: seedHex.toUpperCase(), h, primary, secondary, tertiary, neutral, neutralVariant, error };
  }

  /* Relative luminance and contrast, used to keep the accent readable. */
  function relLuminance(hex) {
    const { r, g, b } = hexToRgb(hex);
    return 0.2126 * toLin(r / 255) + 0.7152 * toLin(g / 255) + 0.0722 * toLin(b / 255);
  }
  function contrast(a, b) {
    const la = relLuminance(a), lb = relLuminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }
  function readable(hex, bg, min) {
    let out = hex;
    const target = relLuminance(bg) > 0.5 ? '#11141B' : '#FFFFFF';
    for (let i = 0; i < 12 && contrast(out, bg) < min; i++) out = mixHex(out, target, 0.1);
    return out;
  }

  function mixHex(a, b, t) {
    const A = hexToRgb(a), B = hexToRgb(b);
    return rgbToHex(A.r + (B.r - A.r) * t, A.g + (B.g - A.g) * t, A.b + (B.b - A.b) * t);
  }

  /* ---- App scheme ----
     Light: white canvas, near-white panels, one vivid accent from the seed.
     Dark: deep graphite canvas, softer accent. Values are hand-tuned so the
     interface stays neutral even when the user picks a bright seed color. */
  function schemeFromPalettes(p, dark) {
    const seed = p.seed;
    const primary = dark
      ? mixHex(seed, '#FFFFFF', 0.36)
      : readable(seed, '#FFFFFF', 4.2);
    const primaryContainer = dark
      ? mixHex(seed, '#17191E', 0.62)
      : mixHex(seed, '#FFFFFF', 0.9);
    const onPrimaryContainer = dark
      ? mixHex(seed, '#FFFFFF', 0.8)
      : mixHex(seed, '#10131A', 0.52);
    const tertiarySeed = mixHex(seed, '#8B5CF6', 0.62);
    const tertiary = dark ? mixHex(tertiarySeed, '#FFFFFF', 0.4) : readable(tertiarySeed, '#FFFFFF', 4.2);

    const light = {
      primary, onPrimary: '#FFFFFF',
      primaryContainer, onPrimaryContainer,
      secondary: '#586171', onSecondary: '#FFFFFF',
      secondaryContainer: '#EEF1F6', onSecondaryContainer: '#1D2430',
      tertiary, onTertiary: '#FFFFFF',
      tertiaryContainer: mixHex(tertiary, '#FFFFFF', 0.88),
      onTertiaryContainer: mixHex(tertiary, '#10131A', 0.5),
      error: '#D14343', onError: '#FFFFFF',
      errorContainer: '#FDECEC', onErrorContainer: '#7A1E1E',
      surface: '#FFFFFF', surfaceDim: '#F3F5F8', surfaceBright: '#FFFFFF',
      surfaceContainerLowest: '#FFFFFF', surfaceContainerLow: '#F8F9FB',
      surfaceContainer: '#F1F3F7', surfaceContainerHigh: '#E9ECF2',
      surfaceContainerHighest: '#E1E5EC',
      onSurface: '#1B1F27', onSurfaceVariant: '#646C7A',
      outline: '#A9B0BD', outlineVariant: '#E4E8EF',
      inverseSurface: '#2A2F3A', inverseOnSurface: '#F5F7FA',
      inversePrimary: mixHex(seed, '#FFFFFF', 0.55),
      scrim: '#0B0E14', shadow: '#0B0E14',
    };
    const deep = {
      primary, onPrimary: '#0E1424',
      primaryContainer, onPrimaryContainer,
      secondary: '#B7C0CE', onSecondary: '#1D2430',
      secondaryContainer: '#262B35', onSecondaryContainer: '#E6EAF2',
      tertiary, onTertiary: '#140F2B',
      tertiaryContainer: mixHex(tertiary, '#17191E', 0.68),
      onTertiaryContainer: mixHex(tertiary, '#FFFFFF', 0.78),
      error: '#F08A8A', onError: '#3A0E0E',
      errorContainer: '#3A1D1F', onErrorContainer: '#FFD9D9',
      surface: '#17191E', surfaceDim: '#17191E', surfaceBright: '#2B303A',
      surfaceContainerLowest: '#121419', surfaceContainerLow: '#1B1E24',
      surfaceContainer: '#22262E', surfaceContainerHigh: '#2A2F38',
      surfaceContainerHighest: '#333944',
      onSurface: '#E9ECF2', onSurfaceVariant: '#A2AAB8',
      outline: '#6B7482', outlineVariant: '#323842',
      inverseSurface: '#E9ECF2', inverseOnSurface: '#1B1F27',
      inversePrimary: mixHex(seed, '#17191E', 0.1),
      scrim: '#000000', shadow: '#000000',
    };
    const sc = dark ? deep : light;
    sc.primaryFixed = primaryContainer;
    sc.primaryFixedDim = mixHex(primary, '#FFFFFF', 0.45);
    sc.primaryFixedSoft = mixHex(primaryContainer, primary, 0.18);
    sc.secondaryFixed = dark ? '#2A2F38' : '#F1F3F7';
    sc.tertiaryFixed = dark ? '#2E2748' : '#F2EEFF';
    return sc;
  }

  function scheme(seedHex, dark) {
    const seed = rgbToHex(hexToRgb(seedHex).r, hexToRgb(seedHex).g, hexToRgb(seedHex).b);
    return schemeFromPalettes({ seed }, !!dark);
  }

  const Palette = { scheme, build, mixHex, rgbToHex, seedLch, hexToRgb };
  global.Palette = Palette;
})(typeof globalThis !== 'undefined' ? globalThis : this);
