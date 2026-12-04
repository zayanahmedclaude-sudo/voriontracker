import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "HourKeepr",
  description: "Every hour, in the open. Time tracking and activity monitoring for your team.",
  manifest: "/manifest.json",
  openGraph: {
    title: "HourKeepr",
    description: "Every hour, in the open.",
    images: [{ url: "/brand/hourkeepr-og-1200x630.png", width: 1200, height: 630 }],
  },
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/brand/hourkeepr-favicon.svg", type: "image/svg+xml" },
      { url: "/brand/hourkeepr-app-icon-192.png", type: "image/png", sizes: "192x192" },
      { url: "/brand/hourkeepr-app-icon-512.png", type: "image/png", sizes: "512x512" },
    ],
    shortcut: "/favicon.ico",
    apple: "/brand/hourkeepr-app-icon-180.png",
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
            __html: "try{if((localStorage.getItem('hourkeepr-theme')||localStorage.getItem('shiftora-theme'))==='light')document.documentElement.dataset.theme='light'}catch(e){}",
          }}
        />
      </head>
      <body suppressHydrationWarning>{children}</body>
    </html>
  );
}
