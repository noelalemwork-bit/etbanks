"use client";
import { useEffect, useState } from "react";
import type { BankMeta } from "@/lib/chart/option";

export type ReportMeta = {
  id: string; bank_id: string; fiscal_year: number; fy_label: string; period_end: string; currency: string;
  reported_unit: string; scope: string; auditor: string | null; title: string; source_url: string; file_name: string;
  page_count: number; facts: number; verified: number;
};
export type MetricMeta = { key: string; label: string; statement: string; unit: string; description: string };
export type Meta = { banks: (BankMeta & { ownership: string; established: number | null; homepage: string | null })[]; reports: ReportMeta[]; metrics: MetricMeta[] };

let cache: Promise<Meta> | null = null;
export function loadMeta(): Promise<Meta> {
  cache ??= fetch("/api/meta").then((r) => {
    if (!r.ok) throw new Error(`meta ${r.status}`);
    return r.json();
  });
  return cache;
}

export function useMeta(): Meta | null {
  const [m, setM] = useState<Meta | null>(null);
  useEffect(() => {
    loadMeta().then(setM).catch((e) => console.error(e));
  }, []);
  return m;
}
