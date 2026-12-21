import type { NextConfig } from "next";

const longCache = [{ key: "Cache-Control", value: "public, max-age=604800, stale-while-revalidate=86400" }];

// Static-export mode for GitHub Pages: NEXT_STATIC_EXPORT=1 (set by
// scripts/build-pages.sh and the Pages workflow). Local dev/server builds are
// unaffected and keep the live /api/* routes.
// NEXT_PUBLIC_BASE_PATH carries the Pages subpath (e.g. /App/ar-armour) so
// _next assets resolve there; public/ files referenced from code go through
// assetPath() in src/config/paths.ts.
const isStaticExport = process.env.NEXT_STATIC_EXPORT === "1";
const basePath = process.env.NEXT_PUBLIC_BASE_PATH || "";

const nextConfig: NextConfig = {
  // Allow the Arena/browser preview host to load dev resources.
  allowedDevOrigins: ["*.e2b.app"],
  ...(isStaticExport ? { output: "export" as const } : {}),
  ...(basePath ? { basePath } : {}),
  async headers() {
    return [
      { source: "/:path*", headers: [{ key: "Permissions-Policy", value: "camera=(self)" }] },
      { source: "/models/:path*", headers: longCache },
      { source: "/mediapipe/:path*", headers: longCache },
      { source: "/armour/:path*", headers: longCache },
    ];
  },
};

export default nextConfig;
