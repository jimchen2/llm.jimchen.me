import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const runtime = "nodejs";

const patternPath = join(process.cwd(), "lib", "tg-pattern.svg");

export async function GET() {
  try {
    const svg = await readFile(patternPath);
    return new Response(svg, {
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    console.error("Failed to read Telegram wallpaper pattern", error);
    return new Response("Wallpaper pattern unavailable", {
      status: 500,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}
