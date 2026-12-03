import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Shiftora",
  description: "Every shift, in the open. Time tracking and activity monitoring for your team.",
  manifest: "/manifest.json",
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/brand/shiftora-favicon.svg", type: "image/svg+xml" },
      { url: "/brand/shiftora-app-icon-192.png", type: "image/png", sizes: "192x192" },
      { url: "/brand/shiftora-app-icon-512.png", type: "image/png", sizes: "512x512" },
    ],
    shortcut: "/favicon.ico",
    apple: "/brand/shiftora-app-icon-180.png",
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <head>
        {/* Apply the saved Day/Night choice before first paint (see lib/theme.ts). */}
        <script
          dangerouslySetInnerHTML={{
            __html: "try{if(localStorage.getItem('shiftora-theme')==='light')document.documentElement.dataset.theme='light'}catch(e){}",
          }}
        />
      </head>
      <body suppressHydrationWarning>{children}</body>
    </html>
  );
}
