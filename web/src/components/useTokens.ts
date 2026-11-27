"use client";
import { useEffect, useState } from "react";
import { DARK, LIGHT, type Tokens } from "@/lib/chart/theme";

function current(): Tokens {
  if (typeof window === "undefined") return LIGHT;
  const forced = document.documentElement.dataset.theme;
  const dark = forced ? forced === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  const font = getComputedStyle(document.body).fontFamily || LIGHT.font;
  return { ...(dark ? DARK : LIGHT), font };
}

/** Chart tokens following the OS scheme and the in-app theme toggle (html[data-theme]). */
export function useTokens(): Tokens {
  const [t, setT] = useState<Tokens>(LIGHT);
  useEffect(() => {
    const update = () => setT(current());
    update();
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", update);
    const mo = new MutationObserver(update);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      mq.removeEventListener("change", update);
      mo.disconnect();
    };
  }, []);
  return t;
}
