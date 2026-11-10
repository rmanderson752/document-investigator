import type { Metadata, Viewport } from "next";
import { Newsreader } from "next/font/google";
import type { ReactNode } from "react";
import "./globals.css";

const documentFace = Newsreader({ subsets: ["latin"], variable: "--font-document" });

export const metadata: Metadata = {
  title: "Document Investigator",
  description: "Ask questions about a technical PDF and check the cited passages.",
};

export const viewport: Viewport = { themeColor: "#f5f5f7", colorScheme: "light" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={documentFace.variable}>
      <body>{children}</body>
    </html>
  );
}
