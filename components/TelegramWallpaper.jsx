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
  tilePatternFromBottomLeft,
} from "../lib/telegramWallpaper";

let cachedImagePromise = null;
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
  if (cachedImagePromise) return cachedImagePromise;

  cachedImagePromise = new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = (err) => {
      cachedImagePromise = null;
      reject(err);
    };
    img.src = PATTERN_URL;
  });

  return cachedImagePromise;
}

function getLightTileCanvas(img, tileWidth, tileHeight) {
  const key = `${tileWidth}x${tileHeight}`;
  const cached = lightTileCache.get(key);
  if (cached) return cached;

  const tile = document.createElement("canvas");
  tile.width = tileWidth;
  tile.height = tileHeight;
  const tctx = tile.getContext("2d");
  if (!tctx) return null;

  tctx.clearRect(0, 0, tileWidth, tileHeight);
  for (let pass = 0; pass < DRAW_PASSES; pass += 1) {
    tctx.drawImage(img, 0, 0, tileWidth, tileHeight);
  }

  setBoundedCache(lightTileCache, key, tile);
  return tile;
}

function getDarkSheetTileCanvas(img, tileWidth, tileHeight) {
  const key = `${tileWidth}x${tileHeight}`;
  const cached = darkTileCache.get(key);
  if (cached) return cached;

  const doodleTile = getLightTileCanvas(img, tileWidth, tileHeight);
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

      let img;
      try {
        img = await loadPatternSvgImage();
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
      const aspectRatio =
        img.naturalWidth > 0 && img.naturalHeight > 0
          ? img.naturalWidth / img.naturalHeight
          : PATTERN_ASPECT_RATIO;

      const metrics = computeWallpaperMetrics(
        cssWidth,
        cssHeight,
        window.devicePixelRatio || 1,
        rootFontPx,
        aspectRatio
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
            img,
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
            img,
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
          if (ctx.globalCompositeOperation !== "soft-light") {
            ctx.globalCompositeOperation = "source-over";
            setIsCanvasReady(false);
            return;
          }
          ctx.globalAlpha = 0.5;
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
