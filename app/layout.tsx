import type { Metadata } from "next";
import { Newsreader, Schibsted_Grotesk } from "next/font/google";
import type { ReactNode } from "react";
import "./globals.css";

const ui = Schibsted_Grotesk({ subsets: ["latin"], variable: "--font-ui" });
const documentFace = Newsreader({ subsets: ["latin"], variable: "--font-document" });

export const metadata: Metadata = {
  title: "Document Investigator",
  description: "Ask questions about a technical PDF and check the cited passages.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${ui.variable} ${documentFace.variable}`}>
      <body>{children}</body>
    </html>
  );
}
