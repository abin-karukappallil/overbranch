import type { Metadata } from "next";
import { Archivo_Black, Space_Mono, Inter, IBM_Plex_Sans, IBM_Plex_Mono } from "next/font/google";
import "@fontsource-variable/newsreader/index.css";
import "./globals.css";
import { TRPCProvider } from "@/trpc/client";
import { ThemeProvider } from "@/providers/ThemeProvider";
import { Toaster } from "sonner";

const archivoBlack = Archivo_Black({
  weight: "400",
  subsets: ["latin"],
  variable: "--font-archivo",
});

const spaceMono = Space_Mono({
  weight: ["400", "700"],
  subsets: ["latin"],
  variable: "--font-space-mono",
});

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
});

// Signed-in app type ("proof desk"). The variables are wired up by body:has(.ob-app) in globals.css.
// preload is off so the landing and auth pages, which never paint these faces, do not download them.
const plexSans = IBM_Plex_Sans({
  weight: ["400", "500", "600"],
  subsets: ["latin"],
  variable: "--font-plex-sans",
  preload: false,
});

const plexMono = IBM_Plex_Mono({
  weight: ["400", "500"],
  subsets: ["latin"],
  variable: "--font-plex-mono",
  preload: false,
});

export const viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
};

export const metadata: Metadata = {
  metadataBase: new URL(
    process.env.NEXT_PUBLIC_APP_URL && !process.env.NEXT_PUBLIC_APP_URL.includes("localhost")
      ? process.env.NEXT_PUBLIC_APP_URL
      : "https://overbranch.app"
  ),
  title: {
    default: "OverBranch — 100% Free & Open-Source Agentic LaTeX Code Editor",
    template: "OverBranch | %s",
  },
  description: "Write LaTeX together, compile PDFs in your browser, and connect ChatGPT to review code snippets. Import ZIP projects or convert PDFs to LaTeX.",
  keywords: [
    "OverBranch",
    "AI Platform",
    "Open Source",
    "Self-Hostable",
    "AI Workflows",
    "Developer Tools",
    "AI Infrastructure",
    "pdf to latex",
    "Ai latex code editor",
    "pdf to latex code generator",
    "overleaf alternative",
    "best pdf to latex",
    "ai pdf to latex",
    "free pdf to latex",
    "Latex",
    "Prism Ai",
    "Prism Latex",
    "Latex Ai",
    "Latex agent",
    "Overleaf better",
    "latex editor agent",
    "Better prism",
  ],
  authors: [{ name: "OverBranch Team" }],
  alternates: {
    canonical: "/",
  },
  openGraph: {
    title: "OverBranch — 100% Free & Open-Source Agentic LaTeX Code Editor",
    description: "Write LaTeX together, compile PDFs in your browser, and connect ChatGPT to review code snippets. Import ZIP projects or convert PDFs to LaTeX.",
    url: "/",
    siteName: "OverBranch",
    locale: "en_US",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "OverBranch — Agentic LaTeX Code Editor",
    description: "Write LaTeX together, compile PDFs in your browser, and connect ChatGPT to review code snippets. Import ZIP projects or convert PDFs to LaTeX.",
  },
  icons: {
    icon: [
      { url: "/icon.svg", type: "image/svg+xml" },
      { url: "/favicon.ico", sizes: "any" },
      { url: "/icon.png", type: "image/png" },
    ],
    apple: [
      { url: "/apple-icon.png", sizes: "180x180", type: "image/png" },
    ],
  },
  verification: {
    google: process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION || undefined,
  },
};

import { GuestMigrationListener } from "@/components/GuestMigrationListener";
import { GoogleAnalytics } from "@/components/GoogleAnalytics";
import { CookieConsentBanner } from "@/components/CookieConsentBanner";

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const analyticsId = process.env.NEXT_PUBLIC_GA_ID?.trim() ?? "";
  return (
    <html lang="en" suppressHydrationWarning className="scroll-smooth">
      <body
        className={`${archivoBlack.variable} ${spaceMono.variable} ${inter.variable} ${plexSans.variable} ${plexMono.variable} font-sans antialiased min-h-screen bg-background text-foreground`}
      >
        <ThemeProvider
          attribute="class"
          defaultTheme="dark"
          enableSystem={true}
          disableTransitionOnChange
        >
          <TRPCProvider>
            <GuestMigrationListener />
            {children}
            <CookieConsentBanner analyticsAvailable={Boolean(analyticsId)} />
            <Toaster position="top-right" richColors />
          </TRPCProvider>
        </ThemeProvider>
        {analyticsId && <GoogleAnalytics id={analyticsId} />}
      </body>
    </html>
  );
}
