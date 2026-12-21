export const dynamic = "force-dynamic";

// Stateless health check — the app has no database.
export function GET() {
  return Response.json({ ok: true, service: "ironman-ar", time: new Date().toISOString() });
}
