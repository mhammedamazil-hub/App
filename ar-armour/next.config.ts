import type { NextConfig } from "next";

const longCache = [{ key: "Cache-Control", value: "public, max-age=604800, stale-while-revalidate=86400" }];

const nextConfig: NextConfig = {
  // Allow the Arena/browser preview host to load dev resources.
  allowedDevOrigins: ["*.e2b.app"],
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
