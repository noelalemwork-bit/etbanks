"use client";
import { Moon, Sun } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

const LINKS = [
  { href: "/", label: "Analyst" },
  { href: "/dashboard", label: "Dashboard" },
  { href: "/sources", label: "Sources" },
];

export function Nav() {
  const path = usePathname();
  const [dark, setDark] = useState<boolean | null>(null);
  useEffect(() => {
    let forced: string | null = null;
    try { forced = localStorage.getItem("etbanks.theme"); } catch {}
    if (forced) document.documentElement.dataset.theme = forced;
    setDark(forced ? forced === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches);
  }, []);
  const toggle = () => {
    const next = dark ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("etbanks.theme", next); } catch {}
    setDark(!dark);
  };
  return (
    <header className="sticky top-0 z-20 flex h-[57px] items-center gap-6 border-b border-[var(--line)] bg-[var(--surface)]/90 px-5 backdrop-blur">
      <Link href="/" className="flex items-center gap-2">
        <span className="grid h-7 w-7 place-items-center rounded-lg bg-[var(--accent)] text-[13px] font-bold text-white">ብ</span>
        <span className="text-[15px] font-semibold tracking-tight">Bank Report</span>
      </Link>
      <nav className="flex gap-1">
        {LINKS.map((l) => {
          const on = l.href === "/" ? path === "/" : path.startsWith(l.href);
          return (
            <Link key={l.href} href={l.href} className={`rounded-lg px-2.5 py-1 text-[13px] transition ${on ? "bg-[var(--chip)] text-[var(--ink)]" : "text-[var(--ink2)] hover:text-[var(--ink)]"}`}>
              {l.label}
            </Link>
          );
        })}
      </nav>
      <button onClick={toggle} className="ml-auto rounded-lg p-1.5 text-[var(--muted)] hover:bg-[var(--chip)] hover:text-[var(--ink)]" title="Toggle theme">
        {dark ? <Sun size={16} /> : <Moon size={16} />}
      </button>
    </header>
  );
}
