import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Iron Man Mark 85 AR — Body-tracked Armour",
  description:
    "Real-time Iron Man-inspired AR: on-device MediaPipe body + hand tracking and a genuine 3D GLB armour that assembles around you.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  themeColor: "#000000",
  viewportFit: "cover",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="overflow-hidden bg-black text-white antialiased">{children}</body>
    </html>
  );
}
