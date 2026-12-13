// Pure geometry, palette specs, and 2D canvas drawing primitives for the
// Telegram light ("telegram") and night ("telegram-dark") doodle wallpapers.


// tg-pattern.svg
// ==============

// Telegram's doodle wallpaper pattern.

// Source: https://github.com/Ajaxy/telegram-tt — src/assets/pattern.svg
//         (Telegram Web A, the client at web.telegram.org/a)

// Copyright (C) 2019-2025 The Telegram Web A project
// Licensed under the GNU General Public License v3.0 (GPL-3.0).
// See https://github.com/Ajaxy/telegram-tt/blob/master/LICENSE

// The file in this directory is the same artwork, with the XML declaration,
// comments and indentation stripped so it ships smaller (495.5 KB -> 490.8 KB).
// Its geometry is unchanged.

// It is used, unmodified in shape, as the wallpaper doodle layer by the
// "telegram" and "telegram-dark" themes in app/telegram.css.

export const PATTERN_URL = "/api/telegram-pattern";
export const PATTERN_VIEWBOX_WIDTH = 1440;
export const PATTERN_VIEWBOX_HEIGHT = 2960;
export const PATTERN_ASPECT_RATIO =
  PATTERN_VIEWBOX_WIDTH / PATTERN_VIEWBOX_HEIGHT;

// Matches Telegram Web A's MIN_PATTERN_VIEW_HEIGHT (500px = 31.25rem) and
// 92rem (1472px) cap, plus two draw passes so sub-pixel doodle strokes keep
// crisp edge coverage.
export const MIN_TILE_REM = 31.25;
export const MAX_TILE_REM = 92;
export const DRAW_PASSES = 2;
export const MAX_CANVAS_SIDE = 4096;

export function parseSvgPatternPaths(svgText) {
  if (typeof svgText !== "string" || !svgText) {
    return {
      width: PATTERN_VIEWBOX_WIDTH,
      height: PATTERN_VIEWBOX_HEIGHT,
      paths: [],
    };
  }

  const viewBoxMatch = svgText.match(
    /\bviewBox="\s*[+-]?\d*\.?\d+\s+[+-]?\d*\.?\d+\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*"/
  );
  const width = viewBoxMatch
    ? Number(viewBoxMatch[1]) || PATTERN_VIEWBOX_WIDTH
    : PATTERN_VIEWBOX_WIDTH;
  const height = viewBoxMatch
    ? Number(viewBoxMatch[2]) || PATTERN_VIEWBOX_HEIGHT
    : PATTERN_VIEWBOX_HEIGHT;

  const paths = [];
  const pathRegex = /<path\b[^>]*\bd=(?:"([^"]+)"|'([^']+)')/g;
  let match;
  while ((match = pathRegex.exec(svgText)) !== null) {
    const d = match[1] || match[2];
    if (d) paths.push(d);
  }

  return { width, height, paths };
}

export const LIGHT_WALLPAPER_SPEC = {
  base: "#aac192",
  linearAngleDeg: 155,
  linearStops: [
    [0, "#bdcd8c"],
    [0.36, "#a9c595"],
    [0.68, "#8fbb93"],
    [1, "#c5d3b0"],
  ],
  // Ordered bottom-to-top to match CSS background-image stacking.
  radials: [
    {
      cxPct: 0.16,
      cyPct: 0.08,
      radiusPct: 0.46,
      inner: "#bdcd8c",
      outer: "rgba(189, 205, 140, 0)",
    },
    {
      cxPct: 0.87,
      cyPct: 0.12,
      radiusPct: 0.42,
      inner: "#8eba89",
      outer: "rgba(142, 186, 137, 0)",
    },
    {
      cxPct: 0.77,
      cyPct: 0.62,
      radiusPct: 0.34,
      inner: "#83b28f",
      outer: "rgba(131, 178, 143, 0)",
    },
    {
      cxPct: 0.23,
      cyPct: 0.86,
      radiusPct: 0.36,
      inner: "#c5d3b0",
      outer: "rgba(197, 211, 176, 0)",
    },
  ],
};

export const DARK_WALLPAPER_SPEC = {
  base: "#000000",
  linearAngleDeg: 155,
  linearStops: [
    [0, "#4f5bd5"],
    [0.36, "#962fbf"],
    [0.68, "#dd6cb9"],
    [1, "#fec496"],
  ],
  radials: [
    {
      cxPct: 0.16,
      cyPct: 0.08,
      radiusPct: 0.46,
      inner: "#962fbf",
      outer: "rgba(150, 47, 191, 0)",
    },
    {
      cxPct: 0.87,
      cyPct: 0.12,
      radiusPct: 0.42,
      inner: "#4f5bd5",
      outer: "rgba(79, 91, 213, 0)",
    },
    {
      cxPct: 0.77,
      cyPct: 0.62,
      radiusPct: 0.34,
      inner: "#dd6cb9",
      outer: "rgba(221, 108, 185, 0)",
    },
    {
      cxPct: 0.23,
      cyPct: 0.86,
      radiusPct: 0.36,
      inner: "#fec496",
      outer: "rgba(254, 196, 150, 0)",
    },
  ],
};

export function computeWallpaperMetrics(
  cssWidth,
  cssHeight,
  devicePixelRatio = 1,
  rootFontPx = 16,
  aspectRatio = PATTERN_ASPECT_RATIO
) {
  const safeW = Math.max(1, Number(cssWidth) || 1);
  const safeH = Math.max(1, Number(cssHeight) || 1);
  const safeFont = Math.max(1, Number(rootFontPx) || 16);
  const safeDpr = Math.max(1, Number(devicePixelRatio) || 1);

  // Supersample 1x desktop monitors at 2x so thin 1440x2960 SVG strokes retain
  // solid stroke centers instead of thinning into faint sub-pixel hairlines.
  const desiredScale = Math.min(Math.max(safeDpr, 2), 3);
  const scale = Math.max(
    1,
    Math.min(desiredScale, MAX_CANVAS_SIDE / Math.max(safeW, safeH))
  );

  const canvasWidth = Math.max(1, Math.round(safeW * scale));
  const canvasHeight = Math.max(1, Math.round(safeH * scale));

  const minTileCssH = MIN_TILE_REM * safeFont;
  const maxTileCssH = MAX_TILE_REM * safeFont;
  const tileCssHeight = Math.min(Math.max(safeH, minTileCssH), maxTileCssH);
  const tileHeight = Math.max(1, Math.round(tileCssHeight * scale));
  const tileWidth = Math.max(1, Math.round(tileHeight * aspectRatio));

  let startY = canvasHeight - tileHeight;
  while (startY > 0) {
    startY -= tileHeight;
  }

  return {
    scale,
    canvasWidth,
    canvasHeight,
    tileWidth,
    tileHeight,
    startY,
  };
}

export function paintGradientField(ctx, width, height, spec) {
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
  ctx.fillStyle = spec.base;
  ctx.fillRect(0, 0, width, height);

  const rad = (spec.linearAngleDeg * Math.PI) / 180;
  const dx = Math.sin(rad);
  const dy = -Math.cos(rad);
  const halfLen = (Math.abs(width * dx) + Math.abs(height * dy)) / 2;
  const linear = ctx.createLinearGradient(
    width / 2 - dx * halfLen,
    height / 2 - dy * halfLen,
    width / 2 + dx * halfLen,
    height / 2 + dy * halfLen
  );
  for (const [offset, color] of spec.linearStops) {
    linear.addColorStop(offset, color);
  }
  ctx.fillStyle = linear;
  ctx.fillRect(0, 0, width, height);

  for (const radial of spec.radials) {
    const cx = radial.cxPct * width;
    const cy = radial.cyPct * height;
    const farthestCorner = Math.hypot(
      Math.max(cx, width - cx),
      Math.max(cy, height - cy)
    );
    const radius = Math.max(1, farthestCorner * radial.radiusPct);
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
    grad.addColorStop(0, radial.inner);
    grad.addColorStop(1, radial.outer);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
  }
}

export function tilePatternFromBottomLeft(ctx, tile, metrics) {
  const { canvasWidth, canvasHeight, tileWidth, tileHeight, startY } = metrics;
  for (let y = startY; y < canvasHeight; y += tileHeight) {
    for (let x = 0; x < canvasWidth; x += tileWidth) {
      ctx.drawImage(tile, x, y, tileWidth, tileHeight);
    }
  }
}
