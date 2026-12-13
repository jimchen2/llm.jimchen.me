"use client";

import { useEffect, useRef, useState } from "react";
import useActiveTheme from "../lib/useActiveTheme";
import {
  DARK_WALLPAPER_SPEC,
  DRAW_PASSES,
  LIGHT_WALLPAPER_SPEC,
  PATTERN_ASPECT_RATIO,
  PATTERN_URL,
  computeWallpaperMetrics,
  paintGradientField,
  parseSvgPatternPaths,
  tilePatternFromBottomLeft,
} from "../lib/telegramWallpaper";

let cachedPatternSourcePromise = null;
const lightTileCache = new Map();
const darkTileCache = new Map();
const MAX_TILE_CACHE_ENTRIES = 6;

function setBoundedCache(map, key, value) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_TILE_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  map.set(key, value);
}

function loadPatternSvgImage() {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      const aspectRatio =
        img.naturalWidth > 0 && img.naturalHeight > 0
          ? img.naturalWidth / img.naturalHeight
          : PATTERN_ASPECT_RATIO;
      resolve({ kind: "image", img, aspectRatio });
    };
    img.onerror = reject;
    img.src = PATTERN_URL;
  });
}

async function loadPatternPaths() {
  if (typeof Path2D !== "function" || typeof fetch !== "function") {
    throw new Error("Path2D unavailable");
  }
  const res = await fetch(PATTERN_URL);
  if (!res.ok) {
    throw new Error(`Pattern fetch failed: ${res.status}`);
  }
  const svgText = await res.text();
  const { width, height, paths } = parseSvgPatternPaths(svgText);
  if (paths.length === 0) {
    throw new Error("No SVG paths parsed");
  }
  const path2Ds = paths.map((d) => new Path2D(d));
  return {
    kind: "paths",
    width,
    height,
    aspectRatio:
      width > 0 && height > 0 ? width / height : PATTERN_ASPECT_RATIO,
    path2Ds,
  };
}

// Prefer fetching the Telegram pattern route as text and building Canvas 2D Path2D vectors
// directly so browsers that disable SVG-as-Image decoding (e.g. Microsoft Edge
// Enhanced Security Mode or Firefox svg.disabled) still render crisp vectors.
function loadPatternSource() {
  if (cachedPatternSourcePromise) return cachedPatternSourcePromise;

  cachedPatternSourcePromise = loadPatternPaths()
    .catch(() => loadPatternSvgImage())
    .catch((err) => {
      cachedPatternSourcePromise = null;
      throw err;
    });

  return cachedPatternSourcePromise;
}

function getLightTileCanvas(patternSource, tileWidth, tileHeight) {
  const key = `${tileWidth}x${tileHeight}`;
  const cached = lightTileCache.get(key);
  if (cached) return cached;

  const tile = document.createElement("canvas");
  tile.width = tileWidth;
  tile.height = tileHeight;
  const tctx = tile.getContext("2d");
  if (!tctx) return null;

  tctx.clearRect(0, 0, tileWidth, tileHeight);
  if (patternSource.kind === "paths") {
    tctx.save();
    tctx.scale(
      tileWidth / patternSource.width,
      tileHeight / patternSource.height
    );
    tctx.fillStyle = "#000000";
    for (let pass = 0; pass < DRAW_PASSES; pass += 1) {
      for (let i = 0; i < patternSource.path2Ds.length; i += 1) {
        tctx.fill(patternSource.path2Ds[i]);
      }
    }
    tctx.restore();
  } else {
    for (let pass = 0; pass < DRAW_PASSES; pass += 1) {
      tctx.drawImage(patternSource.img, 0, 0, tileWidth, tileHeight);
    }
  }

  setBoundedCache(lightTileCache, key, tile);
  return tile;
}

function getDarkSheetTileCanvas(patternSource, tileWidth, tileHeight) {
  const key = `${tileWidth}x${tileHeight}`;
  const cached = darkTileCache.get(key);
  if (cached) return cached;

  const doodleTile = getLightTileCanvas(patternSource, tileWidth, tileHeight);
  if (!doodleTile) return null;

  const sheet = document.createElement("canvas");
  sheet.width = tileWidth;
  sheet.height = tileHeight;
  const sctx = sheet.getContext("2d");
  if (!sctx) return null;

  sctx.globalCompositeOperation = "source-over";
  sctx.fillStyle = "#000000";
  sctx.fillRect(0, 0, tileWidth, tileHeight);
  sctx.globalCompositeOperation = "destination-out";
  sctx.drawImage(doodleTile, 0, 0, tileWidth, tileHeight);
  sctx.globalCompositeOperation = "source-over";

  setBoundedCache(darkTileCache, key, sheet);
  return sheet;
}

export default function TelegramWallpaper() {
  const activeTheme = useActiveTheme();
  const isTelegram =
    activeTheme === "telegram" || activeTheme === "telegram-dark";

  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const [isCanvasReady, setIsCanvasReady] = useState(false);

  useEffect(() => {
    if (!isTelegram) {
      setIsCanvasReady(false);
      return undefined;
    }

    let cancelled = false;
    let rafId = 0;

    const render = async () => {
      const container = containerRef.current;
      const canvas = canvasRef.current;
      if (!container || !canvas) return;

      const rect = container.getBoundingClientRect();
      const cssWidth = rect.width || window.innerWidth;
      const cssHeight = rect.height || window.innerHeight;
      if (cssWidth <= 0 || cssHeight <= 0) return;

      let patternSource;
      try {
        patternSource = await loadPatternSource();
      } catch {
        if (!cancelled) setIsCanvasReady(false);
        return;
      }
      if (cancelled || !canvasRef.current) return;

      const ctx = canvas.getContext("2d");
      if (!ctx) {
        setIsCanvasReady(false);
        return;
      }

      const rootFontPx =
        parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

      const metrics = computeWallpaperMetrics(
        cssWidth,
        cssHeight,
        window.devicePixelRatio || 1,
        rootFontPx,
        patternSource.aspectRatio
      );

      if (canvas.width !== metrics.canvasWidth) {
        canvas.width = metrics.canvasWidth;
      }
      if (canvas.height !== metrics.canvasHeight) {
        canvas.height = metrics.canvasHeight;
      }

      try {
        if (activeTheme === "telegram-dark") {
          const darkSheetTile = getDarkSheetTileCanvas(
            patternSource,
            metrics.tileWidth,
            metrics.tileHeight
          );
          if (!darkSheetTile) {
            setIsCanvasReady(false);
            return;
          }
          paintGradientField(
            ctx,
            metrics.canvasWidth,
            metrics.canvasHeight,
            DARK_WALLPAPER_SPEC
          );
          ctx.globalCompositeOperation = "source-over";
          ctx.globalAlpha = 1;
          ctx.fillStyle = "rgba(0, 0, 0, 0.5)";
          ctx.fillRect(0, 0, metrics.canvasWidth, metrics.canvasHeight);
          tilePatternFromBottomLeft(ctx, darkSheetTile, metrics);
        } else {
          const lightTile = getLightTileCanvas(
            patternSource,
            metrics.tileWidth,
            metrics.tileHeight
          );
          if (!lightTile) {
            setIsCanvasReady(false);
            return;
          }
          paintGradientField(
            ctx,
            metrics.canvasWidth,
            metrics.canvasHeight,
            LIGHT_WALLPAPER_SPEC
          );
          ctx.globalCompositeOperation = "soft-light";
          if (ctx.globalCompositeOperation === "soft-light") {
            ctx.globalAlpha = 0.5;
          } else {
            ctx.globalCompositeOperation = "source-over";
            ctx.globalAlpha = 0.14;
          }
          tilePatternFromBottomLeft(ctx, lightTile, metrics);
          ctx.globalAlpha = 1;
          ctx.globalCompositeOperation = "source-over";
        }

        if (!cancelled) {
          setIsCanvasReady(true);
        }
      } catch {
        if (!cancelled) {
          setIsCanvasReady(false);
        }
      }
    };

    const scheduleRender = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        render();
      });
    };

    scheduleRender();

    const observer =
      typeof ResizeObserver !== "undefined" && containerRef.current
        ? new ResizeObserver(scheduleRender)
        : null;
    if (observer && containerRef.current) {
      observer.observe(containerRef.current);
    } else {
      window.addEventListener("resize", scheduleRender);
    }

    let mediaQuery = null;
    const bindDprListener = () => {
      if (typeof window.matchMedia !== "function") return;
      if (mediaQuery) {
        mediaQuery.removeEventListener?.("change", handleDprChange);
      }
      mediaQuery = window.matchMedia(
        `(resolution: ${window.devicePixelRatio || 1}dppx)`
      );
      mediaQuery.addEventListener?.("change", handleDprChange);
    };
    function handleDprChange() {
      bindDprListener();
      scheduleRender();
    }
    bindDprListener();

    return () => {
      cancelled = true;
      if (rafId) cancelAnimationFrame(rafId);
      if (observer) {
        observer.disconnect();
      } else {
        window.removeEventListener("resize", scheduleRender);
      }
      if (mediaQuery) {
        mediaQuery.removeEventListener?.("change", handleDprChange);
      }
    };
  }, [activeTheme, isTelegram]);

  return (
    <div
      ref={containerRef}
      className="tg-wallpaper"
      data-canvas-ready={isCanvasReady ? "true" : undefined}
      aria-hidden="true"
    >
      <div className="tg-wallpaper-gradient" />
      <div className="tg-wallpaper-pattern" />
      <canvas ref={canvasRef} className="tg-wallpaper-canvas" />
    </div>
  );
}
