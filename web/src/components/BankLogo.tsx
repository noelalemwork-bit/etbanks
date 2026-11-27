"use client";
import { useTokens } from "./useTokens";

/** Dark-surface variant lives next to the light one as <id>-dark.png (collect/logos.py). */
export function themedLogo(logo: string | null | undefined, dark: boolean): string | null {
  if (!logo) return null;
  return dark ? logo.replace(/\.png$/, "-dark.png") : logo;
}

export function BankLogo({ logo, className }: { logo: string | null | undefined; className?: string }) {
  const t = useTokens();
  const src = themedLogo(logo, t.mode === "dark");
  // eslint-disable-next-line @next/next/no-img-element
  return src ? <img src={src} alt="" className={className} /> : null;
}
