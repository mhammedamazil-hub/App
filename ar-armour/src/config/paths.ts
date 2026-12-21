// Base-path handling for static hosting.
//
// Locally (next dev / next start) the app is served from the origin root and
// NEXT_PUBLIC_BASE_PATH is unset. On GitHub Pages the app lives under
// /<repo>/ar-armour/, so the Pages workflow builds with
// NEXT_PUBLIC_BASE_PATH=/<repo>/ar-armour (see scripts/build-pages.sh).
// Next.js prefixes its own _next assets via `basePath` in next.config.ts;
// files under public/ referenced by absolute URL in code need this prefix
// applied manually — always go through assetPath() for those.
export const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

export function assetPath(path: string): string {
  return `${BASE_PATH}${path.startsWith("/") ? path : `/${path}`}`;
}
