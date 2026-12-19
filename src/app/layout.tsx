import type { ReactNode } from "react";

export const metadata = { title: "HiveNest Analyzer API", robots: { index: false } };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", margin: "3rem auto", maxWidth: 640, padding: "0 1rem", lineHeight: 1.6 }}>{children}</body>
    </html>
  );
}
