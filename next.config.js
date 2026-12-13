/** @type {import('next').NextConfig} */
const nextConfig = {
  // Arena's dev preview is served from https://{port}-{sandboxId}.e2b.app.
  // Permit that preview origin to load Next's HMR/dev assets.
  allowedDevOrigins: ["*.e2b.app"],
  // The pattern is read at runtime by its route handler, so include it in
  // standalone/serverless deployment output tracing.
  outputFileTracingIncludes: {
    "/api/telegram-pattern": ["./lib/tg-pattern.svg"],
  },
  async rewrites() {
    return [{ source: '/radio', destination: '/radio.html' }];
  },
};

module.exports = nextConfig;
