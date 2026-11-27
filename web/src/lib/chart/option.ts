/* eslint-disable @typescript-eslint/no-explicit-any */
// Artifact -> ECharts option. All styling lives here; the agent only chooses
// the chart type and which columns feed which channel.
import type { Artifact, Cell, ChartSpec } from "../artifact";
import { long, short, type Fmt } from "./format";
import { pickColors, type Tokens } from "./theme";

export type BankMeta = { id: string; short_name: string; name: string; brand_color: string | null; logo: string | null; logo_aspect?: number | null };

type Ctx = { t: Tokens; banks: BankMeta[]; compact?: boolean }; // compact = a narrow grid panel
type Opt = Record<string, any>;

const LOGO_H = 18;

class Data {
  constructor(public a: Artifact, private ctx: Ctx) {}
  idx(c: string) {
    return this.a.columns.indexOf(c);
  }
  col(c: string): Cell[] {
    const i = this.idx(c);
    return this.a.rows.map((r) => r[i]);
  }
  distinct(c: string): Cell[] {
    const seen = new Set<string>();
    const out: Cell[] = [];
    for (const v of this.col(c)) {
      const k = String(v);
      if (!seen.has(k)) { seen.add(k); out.push(v); }
    }
    return out;
  }
  bank(v: Cell): BankMeta | undefined {
    if (typeof v !== "string") return undefined;
    return this.ctx.banks.find((b) => b.id === v || b.short_name === v || b.name === v);
  }
  isBankCol(c: string) {
    const vals = this.col(c).filter((v) => v !== null);
    return vals.length > 0 && vals.every((v) => this.bank(v));
  }
}

const richKey = (id: string) => `logo_${id.replace(/[^a-z0-9]/gi, "_")}`;

/** Rich-text styles that draw each bank's logo inline in any label. */
function logoRich(banks: BankMeta[], h = LOGO_H): Opt {
  const rich: Opt = {};
  // An image style needs an explicit width, or it renders zero-wide.
  for (const b of banks)
    if (b.logo) rich[richKey(b.id)] = { height: h, width: Math.min(h * (b.logo_aspect || 1), h * 4.5), backgroundColor: { image: b.logo } };
  return rich;
}

function labelWithLogo(d: Data, v: Cell, withName = true): string {
  const b = d.bank(v);
  if (!b) return String(v ?? "");
  const logo = b.logo ? `{${richKey(b.id)}|}` : "";
  return withName ? `${logo}${logo ? " " : ""}{n|${b.short_name}}` : logo || b.short_name;
}

function base(spec: ChartSpec, t: Tokens): Opt {
  return {
    backgroundColor: t.surface,
    textStyle: { fontFamily: t.font, color: t.ink2 },
    animationDuration: 500,
    animationEasing: "cubicOut",
    tooltip: {
      backgroundColor: t.surface,
      borderColor: t.ring,
      borderWidth: 1,
      padding: [8, 12],
      textStyle: { color: t.ink, fontFamily: t.font, fontSize: 12 },
      extraCssText: "box-shadow: 0 6px 24px rgba(0,0,0,.12); border-radius: 10px;",
      confine: true,
    },
    aria: { enabled: true, decal: { show: false } },
    title: { show: false, text: spec.title },
  };
}

function axisCommon(t: Tokens): Opt {
  return {
    axisLine: { show: true, lineStyle: { color: t.axis } },
    axisTick: { show: false },
    axisLabel: { color: t.muted, fontSize: 11, fontFamily: t.font },
    splitLine: { show: false },
  };
}
function valueAxis(t: Tokens, f: Fmt, extra: Opt = {}): Opt {
  return {
    type: "value",
    ...axisCommon(t),
    axisLine: { show: false },
    splitLine: { show: true, lineStyle: { color: t.grid, width: 1, type: "solid" } },
    axisLabel: { color: t.muted, fontSize: 11, fontFamily: t.font, formatter: (v: number) => short(v, f) },
    ...extra,
  };
}
function categoryAxis(d: Data, t: Tokens, cats: Cell[], banks: BankMeta[], extra: Opt = {}): Opt {
  const bankAxis = cats.every((c) => d.bank(c));
  return {
    type: "category",
    data: cats.map((c) => String(c)),
    ...axisCommon(t),
    axisLabel: bankAxis
      ? {
          color: t.ink2,
          fontSize: 11,
          interval: 0,
          formatter: (v: string) => labelWithLogo(d, v),
          rich: { ...logoRich(banks), n: { color: t.ink2, fontSize: 11, padding: [0, 0, 0, 2] } },
        }
      : { color: t.muted, fontSize: 11, hideOverlap: true },
    ...extra,
  };
}

function legend(d: Data, t: Tokens, names: string[], banks: BankMeta[], show: boolean): Opt {
  return {
    show,
    type: names.length > 8 ? "scroll" : "plain",
    top: 0,
    left: 0,
    icon: "circle",
    itemWidth: 8,
    itemHeight: 8,
    itemGap: 16,
    textStyle: {
      color: t.ink2,
      fontSize: 12,
      rich: { ...logoRich(banks, 14), n: { color: t.ink2, fontSize: 12 } },
    },
    formatter: (name: string) => (d.bank(name) ? labelWithLogo(d, name) : name),
    pageTextStyle: { color: t.muted },
    pageIconColor: t.ink2,
  };
}

function entityColors(d: Data, t: Tokens, keys: Cell[]) {
  return pickColors(
    keys.map((k) => ({ key: String(k), brand: d.bank(k)?.brand_color })),
    t,
  );
}

function axisTooltip(d: Data, f: Fmt): Opt {
  return {
    trigger: "axis",
    axisPointer: { type: "line", lineStyle: { color: "rgba(127,127,127,.5)", width: 1 } },
    formatter: (ps: any[]) => {
      const head = `<div style="font-weight:600;margin-bottom:4px">${ps[0]?.axisValueLabel ?? ""}</div>`;
      const sorted = [...ps].sort((a, b) => (Number(b.value?.[1] ?? b.value) || 0) - (Number(a.value?.[1] ?? a.value) || 0));
      return (
        head +
        sorted
          .filter((p) => !String(p.seriesName).startsWith("__"))
          .map((p) => {
            const v = Array.isArray(p.value) ? p.value[1] : p.value;
            return `<div style="display:flex;gap:12px;justify-content:space-between;align-items:center"><span>${p.marker}${p.seriesName}</span><b style="font-variant-numeric:tabular-nums">${long(v, f)}</b></div>`;
          })
          .join("")
      );
    },
  };
}

/** Group rows into {seriesName -> Map<x, y>} preserving SQL order. */
function pivot(d: Data, x: string, y: string, series?: string) {
  const xs = d.distinct(x);
  const ss = series ? d.distinct(series) : [null];
  const xi = d.idx(x), yi = d.idx(y), si = series ? d.idx(series) : -1;
  const m = new Map<string, Map<string, number | null>>();
  for (const s of ss) m.set(String(s), new Map());
  for (const r of d.a.rows) m.get(si >= 0 ? String(r[si]) : "null")!.set(String(r[xi]), r[yi] as number | null);
  return { xs, ss, m };
}

export function buildOption(a: Artifact, ctx: Ctx): Opt {
  const spec = a.spec;
  const { t, banks } = ctx;
  const d = new Data(a, ctx);
  const o = base(spec, t);

  switch (spec.type) {
    case "line":
    case "bar": {
      const { xs, ss, m } = pivot(d, spec.x, spec.y, spec.series);
      const multi = !!spec.series && ss.length > 1;
      const colors = entityColors(d, t, multi ? ss : [spec.series ? ss[0] : "__single"]);
      const isBar = spec.type === "bar";
      const horizontal = isBar && spec.horizontal;
      let cats = xs;
      if (isBar && !multi && spec.sort && spec.sort !== "none") {
        const s = m.get(String(ss[0]))!;
        cats = [...xs].sort((p, q) => {
          const a1 = s.get(String(p)) ?? -Infinity, b1 = s.get(String(q)) ?? -Infinity;
          return spec.sort === "asc" ? a1 - b1 : b1 - a1;
        });
      }
      // a category y-axis draws its first entry at the bottom: flip so horizontal
      // bars read top-down in row order (largest first when sorted desc)
      if (horizontal) cats = [...cats].reverse();
      const normalize = isBar && spec.stack && spec.normalize;
      const totals = new Map<string, number>();
      if (normalize) for (const x of cats) totals.set(String(x), ss.reduce<number>((acc, s) => acc + Math.abs(m.get(String(s))!.get(String(x)) ?? 0), 0));
      const fmt: Fmt = normalize ? "percent" : spec.format;
      const catAxis = categoryAxis(d, t, cats, banks, isBar ? {} : { boundaryGap: false });
      const valAxis = valueAxis(t, fmt, normalize ? { max: 100 } : a.scale ? { min: a.scale.min, max: a.scale.max } : {});
      const singleBankBars = isBar && !multi && cats.every((c) => d.bank(c));
      const barColors = singleBankBars ? entityColors(d, t, cats) : null;
      const series = ss.map((s, si) => {
        const name = multi ? String(s) : spec.title;
        const color = colors.get(multi ? String(s) : spec.series ? String(ss[0]) : "__single") ?? t.categorical[0];
        const data = cats.map((x) => {
          let v = m.get(String(s))!.get(String(x)) ?? null;
          if (normalize && v !== null) v = (100 * Math.abs(v)) / (totals.get(String(x)) || 1);
          if (barColors) return { value: v, itemStyle: { color: barColors.get(String(x)) } };
          return v;
        });
        const isTop = si === ss.length - 1;
        if (isBar) {
          const r = 4;
          const radius = spec.stack && !isTop ? 0 : horizontal ? [0, r, r, 0] : [r, r, 0, 0];
          return {
            type: "bar", name, data, stack: spec.stack ? "total" : undefined,
            barMaxWidth: 24, barGap: "20%", barCategoryGap: "35%",
            itemStyle: { color, borderRadius: radius, borderColor: spec.stack ? t.surface : undefined, borderWidth: spec.stack ? 1 : 0 },
            emphasis: { focus: "series" },
            label: {
              show: !!spec.labels && (!spec.stack || isTop),
              position: horizontal ? "right" : "top",
              color: t.ink2, fontSize: 11,
              // on a stack, the top segment carries the stack total
              formatter: (p: any) => short(spec.stack && !normalize ? sumAt(m, ss, String(cats[p.dataIndex])) : p.value, fmt),
            },
          };
        }
        const b = d.bank(s);
        return {
          type: "line", name, data, smooth: spec.smooth ? 0.25 : false, connectNulls: false,
          lineStyle: { width: 2, color, cap: "round", join: "round" },
          itemStyle: { color, borderColor: t.surface, borderWidth: 2 },
          symbol: "circle", symbolSize: 8, showSymbol: cats.length <= 24,
          areaStyle: spec.area ? { color, opacity: 0.1 } : undefined,
          emphasis: { focus: "series", lineStyle: { width: 2.5 } },
          endLabel: {
            show: ss.length <= 6 || !!spec.labels,
            color: t.ink2, fontSize: 11, distance: 6,
            formatter: (p: any) => {
              const v = Array.isArray(p.value) ? p.value[1] : p.value;
              const tag = multi && b?.logo ? `{${richKey(b.id)}|} ` : "";
              return `${tag}{v|${short(v, fmt)}}`;
            },
            rich: { ...logoRich(banks, 14), v: { color: t.ink2, fontSize: 11, fontWeight: 600 } },
          },
          labelLayout: { moveOverlap: "shiftY" },
        };
      });
      Object.assign(o, {
        color: [...colors.values()],
        legend: legend(d, t, ss.map(String), banks, multi),
        grid: { top: multi ? 40 : 16, left: 8, right: spec.type === "line" ? 84 : 24, bottom: 8, containLabel: true },
        xAxis: horizontal ? valAxis : catAxis,
        yAxis: horizontal ? { ...catAxis, inverse: false } : valAxis,
        tooltip: { ...o.tooltip, ...axisTooltip(d, fmt) },
        series,
      });
      return o;
    }

    case "pie":
    case "donut": {
      const cats = d.col(spec.category);
      const vals = d.col(spec.value) as (number | null)[];
      const colors = entityColors(d, t, cats);
      const total = vals.reduce<number>((s, v) => s + (v ?? 0), 0);
      Object.assign(o, {
        legend: ((lg) => ({
          ...lg, top: undefined, bottom: 0, left: "center",
          ...(ctx.compact ? { itemGap: 8, textStyle: { ...lg.textStyle, fontSize: 10.5 } } : {}),
        }))(legend(d, t, cats.map(String), banks, cats.length > 1)),
        tooltip: { ...o.tooltip, trigger: "item", formatter: (p: any) => `${p.marker}${p.name}<br/><b>${long(p.value, spec.format)}</b> · ${p.percent}%` },
        series: [
          {
            type: "pie",
            radius: spec.type === "donut" ? ["46%", "70%"] : ["0%", "70%"],
            center: ["50%", "46%"],
            padAngle: 1,
            itemStyle: { borderColor: t.surface, borderWidth: 2, borderRadius: 4 },
            label: {
              color: t.ink2, fontSize: 11,
              formatter: (p: any) => `${d.bank(p.name) ? labelWithLogo(d, p.name) : `{n|${p.name}}`}\n{p|${short(p.value, spec.format)} · ${p.percent}%}`,
              rich: { ...logoRich(banks), n: { color: t.ink2, fontSize: 11 }, p: { color: t.muted, fontSize: 10, padding: [3, 0, 0, 0] } },
            },
            labelLine: { lineStyle: { color: t.axis } },
            // a narrow panel has no room for outside labels: the legend names slices, the tooltip gives values
            ...(ctx.compact ? { label: { show: false }, labelLine: { show: false }, radius: spec.type === "donut" ? ["40%", "62%"] : ["0%", "62%"], center: ["50%", "38%"] } : {}),
            data: cats.map((c, i) => ({ name: String(c), value: vals[i], itemStyle: { color: colors.get(String(c)) } })),
          },
        ],
        graphic:
          spec.type === "donut"
            ? [{ type: "text", left: "center", top: ctx.compact ? "34%" : "42%", style: { text: short(total, spec.format), fill: t.ink, fontSize: ctx.compact ? 16 : 20, fontWeight: 600, fontFamily: t.font } }]
            : undefined,
      });
      return o;
    }

    case "heatmap": {
      const xs = d.distinct(spec.x), ys = d.distinct(spec.y);
      // fiscal-year columns in time order, not first-appearance order (a bank whose
      // history starts earlier would otherwise append its first year at the far right)
      if (xs.every((x) => /^\d{4}(\/\d{2})?$/.test(String(x)))) xs.sort((a, b) => String(a).localeCompare(String(b)));
      const xi = d.idx(spec.x), yi = d.idx(spec.y), vi = d.idx(spec.value);
      const vals = d.a.rows.map((r) => r[vi]).filter((v): v is number => typeof v === "number").sort((a, b) => a - b);
      // colour domain = 5th..95th percentile once there are enough cells: one outlier
      // (a -5,000% growth off a tiny base) must not flatten every other cell to one shade.
      // Cells beyond it take the end colour; labels and tooltips keep the true value.
      const pct = (q: number) => vals[Math.min(vals.length - 1, Math.max(0, Math.round(q * (vals.length - 1))))];
      const robust = vals.length >= 20;
      // a grid's heatmaps share one colour domain, so the same shade means the same value in every panel
      const lo = a.scale ? a.scale.min : robust ? pct(0.05) : vals[0], hi = a.scale ? a.scale.max : robust ? pct(0.95) : vals[vals.length - 1];
      const clamp = (v: number) => Math.min(hi, Math.max(lo, v));
      const diverging = spec.scale === "diverging";
      const ext = Math.max(Math.abs(lo), Math.abs(hi));
      // the dashboard grows heatmaps a row per bank, so cells stay big enough for a value
      const showLabels = xs.length <= 8 && xs.length * ys.length <= 240;
      Object.assign(o, {
        grid: { top: 8, left: 8, right: 16, bottom: 48, containLabel: true },
        xAxis: { ...categoryAxis(d, t, xs, banks), splitArea: { show: false }, axisLine: { show: false } },
        yAxis: { ...categoryAxis(d, t, ys, banks), inverse: true, axisLine: { show: false } },
        visualMap: {
          min: diverging ? -ext : lo, max: diverging ? ext : hi, calculable: true, orient: "horizontal", left: "center", bottom: 0,
          dimension: 2,
          itemWidth: 10, itemHeight: 160, textStyle: { color: t.muted, fontSize: 10 },
          formatter: (v: number) => short(v, spec.format),
          inRange: { color: diverging ? t.diverging : t.seq },
        },
        tooltip: {
          ...o.tooltip, trigger: "item",
          formatter: (p: any) => `${ys[p.value[1]]} · ${xs[p.value[0]]}<br/><b>${long(p.value[3], spec.format)}</b>`,
        },
        series: [
          {
            type: "heatmap",
            data: d.a.rows.map((r) => {
              const v = r[vi] as number | null;
              // position on the colour ramp decides white vs ink text
              const c = v === null ? null : diverging ? Math.min(ext, Math.max(-ext, v)) : clamp(v);
              const tpos = c === null ? 0 : diverging ? Math.abs(c) / (ext || 1) : (c - lo) / (hi - lo || 1);
              const darkCell = t.mode === "dark" ? tpos < 0.55 : tpos > 0.55;
              return {
                value: [xs.findIndex((x) => String(x) === String(r[xi])), ys.findIndex((y) => String(y) === String(r[yi])), c, v],
                label: { color: darkCell ? "#ffffff" : "#0b0b0b" },
              };
            }),
            itemStyle: { borderColor: t.surface, borderWidth: 2, borderRadius: 4 },
            label: {
              show: showLabels, fontSize: 10, fontFamily: t.font,
              formatter: (p: any) => short(p.value[3], spec.format),
              fontWeight: 500,
            },
            emphasis: { itemStyle: { borderColor: t.ink, borderWidth: 1 } },
          },
        ],
      });
      return o;
    }

    case "scatter":
    case "bubble": {
      const groups = spec.series ? d.distinct(spec.series) : [null];
      const xi = d.idx(spec.x), yi = d.idx(spec.y), li = d.idx(spec.label), si = spec.series ? d.idx(spec.series) : -1;
      const zi = spec.size ? d.idx(spec.size) : -1;
      const sizes = zi >= 0 ? (d.col(spec.size!) as number[]).filter((v) => typeof v === "number") : [];
      const zmax = sizes.length ? Math.max(...sizes.map(Math.abs)) : 1;
      const labelsAreBanks = d.isBankCol(spec.label);
      const pointColors = entityColors(d, t, labelsAreBanks && !spec.series ? d.distinct(spec.label) : groups);
      Object.assign(o, {
        legend: legend(d, t, groups.map(String), banks, !!spec.series && groups.length > 1),
        grid: { top: spec.series ? 40 : 20, left: 8, right: 40, bottom: 8, containLabel: true },
        xAxis: valueAxis(t, spec.xFormat, { scale: true, splitLine: { show: true, lineStyle: { color: t.grid } } }),
        yAxis: valueAxis(t, spec.yFormat, { scale: true }),
        tooltip: {
          ...o.tooltip, trigger: "item",
          formatter: (p: any) => {
            const r = p.data.row as Cell[];
            return `<b>${r[li]}</b><br/>${spec.x}: ${long(r[xi], spec.xFormat)}<br/>${spec.y}: ${long(r[yi], spec.yFormat)}${zi >= 0 ? `<br/>${spec.size}: ${long(r[zi], "number")}` : ""}`;
          },
        },
        series: groups.map((g) => ({
          type: "scatter",
          name: String(g),
          data: d.a.rows
            .filter((r) => si < 0 || String(r[si]) === String(g))
            .map((r) => {
              const b = d.bank(r[li]);
              const color = pointColors.get(String(labelsAreBanks && !spec.series ? r[li] : g)) ?? t.categorical[0];
              const size = zi >= 0 ? 14 + 46 * Math.sqrt(Math.abs((r[zi] as number) ?? 0) / zmax) : 10;
              const useLogo = spec.type === "scatter" && b?.logo;
              return {
                value: [r[xi], r[yi]],
                row: r,
                symbol: useLogo ? `image://${b!.logo}` : "circle",
                symbolKeepAspect: true,
                // logos keep their own proportions (wordmarks run 3-4x wider than tall);
                // a square box shrank the wide ones to an unreadable sliver
                symbolSize: useLogo ? [Math.min(18 * (b!.logo_aspect || 1), 18 * 4), 18] : size,
                itemStyle: useLogo ? {} : { color, opacity: spec.type === "bubble" ? 0.78 : 1, borderColor: t.surface, borderWidth: 2 },
                label: {
                  show: true, position: useLogo ? "bottom" : "right", color: t.ink2, fontSize: 10,
                  formatter: () => (b ? b.short_name : String(r[li])),
                },
              };
            }),
          labelLayout: { hideOverlap: true },
          emphasis: { scale: 1.15 },
        })),
      });
      return o;
    }

    case "radar": {
      const inds = d.distinct(spec.indicator);
      const ss = d.distinct(spec.series);
      const { m } = pivot(d, spec.indicator, spec.value, spec.series);
      const colors = entityColors(d, t, ss);
      const max = inds.map((i) => Math.max(...ss.map((s) => Math.abs(m.get(String(s))!.get(String(i)) ?? 0))) * 1.1 || 1);
      Object.assign(o, {
        legend: legend(d, t, ss.map(String), banks, ss.length > 1),
        tooltip: { ...o.tooltip, trigger: "item" },
        radar: {
          center: ["50%", "55%"], radius: "66%",
          indicator: inds.map((i, k) => ({ name: String(i), max: max[k] })),
          axisName: { color: t.ink2, fontSize: 11 },
          splitLine: { lineStyle: { color: t.grid } },
          splitArea: { show: false },
          axisLine: { lineStyle: { color: t.grid } },
        },
        series: [
          {
            type: "radar",
            symbol: "circle", symbolSize: 6,
            data: ss.map((s) => {
              const c = colors.get(String(s));
              return {
                name: String(s),
                value: inds.map((i) => m.get(String(s))!.get(String(i)) ?? 0),
                lineStyle: { color: c, width: 2 }, itemStyle: { color: c, borderColor: t.surface, borderWidth: 1 },
                areaStyle: { color: c, opacity: 0.1 },
              };
            }),
            tooltip: {
              formatter: (p: any) =>
                `<b>${p.name}</b><br/>` + inds.map((i, k) => `${i}: ${long(p.value[k], spec.format)}`).join("<br/>"),
            },
          },
        ],
      });
      return o;
    }

    case "waterfall": {
      const cats = d.col(spec.category).map(String);
      const vals = (d.col(spec.value) as (number | null)[]).map((v) => v ?? 0);
      const helper: number[] = [], up: (number | string)[] = [], down: (number | string)[] = [];
      let run = 0;
      for (const v of vals) {
        const next = run + v;
        helper.push(Math.min(run, next));
        up.push(v >= 0 ? v : "-");
        down.push(v < 0 ? -v : "-");
        run = next;
      }
      const totalLabel = spec.total;
      const allCats = totalLabel ? [...cats, totalLabel] : cats;
      if (totalLabel) { helper.push(Math.min(0, run)); up.push("-"); down.push("-"); }
      const total = totalLabel ? [...cats.map(() => "-"), Math.abs(run)] : null;
      const bar = (name: string, data: any[], color: string, radius = 4) => ({
        type: "bar", name, stack: "w", data, barMaxWidth: 32,
        itemStyle: { color, borderRadius: radius },
        label: { show: true, position: "top", color: t.ink2, fontSize: 11, formatter: (p: any) => (p.value === "-" ? "" : short(name === "Decrease" ? -p.value : p.value, spec.format)) },
      });
      Object.assign(o, {
        grid: { top: 32, left: 8, right: 16, bottom: 8, containLabel: true },
        legend: { ...legend(d, t, ["Increase", "Decrease"], banks, true), data: ["Increase", "Decrease", ...(totalLabel ? [totalLabel] : [])] },
        xAxis: categoryAxis(d, t, allCats, banks, { axisLabel: { color: t.muted, fontSize: 11, interval: 0, width: 84, overflow: "break" } }),
        yAxis: valueAxis(t, spec.format),
        tooltip: {
          ...o.tooltip, trigger: "axis", axisPointer: { type: "shadow" },
          formatter: (ps: any[]) => {
            const k = ps[0].dataIndex;
            const v = k < vals.length ? vals[k] : run;
            return `<b>${allCats[k]}</b><br/>${long(v, spec.format)}`;
          },
        },
        series: [
          { type: "bar", name: "__helper", stack: "w", data: helper, itemStyle: { color: "transparent" }, emphasis: { disabled: true }, tooltip: { show: false } },
          bar("Increase", up, t.categorical[0]),
          bar("Decrease", down, t.categorical[1]),
          ...(total ? [bar(totalLabel!, total, t.ink2)] : []),
        ],
      });
      return o;
    }

    case "treemap": {
      const ci = d.idx(spec.category), vi = d.idx(spec.value), gi = spec.group ? d.idx(spec.group) : -1;
      const leafKeys = d.distinct(spec.category);
      const colors = entityColors(d, t, gi >= 0 ? d.distinct(spec.group!) : leafKeys);
      const leaf = (r: Cell[]) => ({
        name: String(r[ci]), value: r[vi],
        itemStyle: gi < 0 ? { color: colors.get(String(r[ci])) } : undefined,
      });
      const data =
        gi >= 0
          ? d.distinct(spec.group!).map((g) => ({
              name: String(g),
              itemStyle: { color: colors.get(String(g)) },
              children: d.a.rows.filter((r) => String(r[gi]) === String(g)).map(leaf),
            }))
          : d.a.rows.map(leaf);
      Object.assign(o, {
        tooltip: { ...o.tooltip, trigger: "item", formatter: (p: any) => `<b>${p.name}</b><br/>${long(p.value, spec.format)}` },
        series: [
          {
            type: "treemap", data, roam: false, nodeClick: false, breadcrumb: { show: false },
            top: 4, left: 4, right: 4, bottom: 4,
            itemStyle: { borderColor: t.surface, borderWidth: 2, gapWidth: 2, borderRadius: 4 },
            upperLabel: gi >= 0 ? { show: true, height: 22, color: "#fff", fontWeight: 600 } : undefined,
            levels: gi >= 0 ? [{ itemStyle: { gapWidth: 4 } }, { colorSaturation: [0.35, 0.6], itemStyle: { gapWidth: 2, borderColorSaturation: 0.7 } }] : undefined,
            label: {
              color: "#fff", fontSize: 12, fontWeight: 600,
              formatter: (p: any) => `${p.name}\n{v|${short(p.value, spec.format)}}`,
              rich: { v: { fontSize: 11, fontWeight: 400, color: "rgba(255,255,255,.85)", padding: [4, 0, 0, 0] } },
            },
          },
        ],
      });
      return o;
    }

    case "sankey": {
      const si = d.idx(spec.source), ti = d.idx(spec.target), vi = d.idx(spec.value);
      const names = [...new Set(d.a.rows.flatMap((r) => [String(r[si]), String(r[ti])]))];
      const colors = entityColors(d, t, names);
      Object.assign(o, {
        tooltip: {
          ...o.tooltip, trigger: "item",
          formatter: (p: any) => (p.dataType === "edge" ? `${p.data.source} → ${p.data.target}<br/><b>${long(p.data.value, spec.format)}</b>` : `<b>${p.name}</b><br/>${long(p.value, spec.format)}`),
        },
        series: [
          {
            type: "sankey", left: 8, right: 120, top: 12, bottom: 12, nodeWidth: 12, nodeGap: 12, draggable: false,
            emphasis: { focus: "adjacency" },
            data: names.map((n) => ({ name: n, itemStyle: { color: colors.get(n), borderWidth: 0 } })),
            links: d.a.rows.map((r) => ({ source: String(r[si]), target: String(r[ti]), value: r[vi] })),
            lineStyle: { color: "gradient", opacity: 0.25, curveness: 0.5 },
            label: { color: t.ink2, fontSize: 11, formatter: (p: any) => `${p.name}  {v|${short(p.value, spec.format)}}`, rich: { v: { color: t.muted, fontSize: 10 } } },
          },
        ],
      });
      return o;
    }

    default:
      return o; // table / kpi are rendered as HTML
  }
}

function sumAt(m: Map<string, Map<string, number | null>>, ss: Cell[], x: string) {
  return ss.reduce<number>((s, k) => s + (m.get(String(k))!.get(x) ?? 0), 0);
}

/** Columns (in display order) that a CSV copy should contain. */
export function csvColumns(a: Artifact): string[] {
  const s = a.spec;
  const pick = (...c: (string | undefined)[]) => c.filter((x): x is string => !!x && a.columns.includes(x));
  switch (s.type) {
    case "line":
    case "bar":
      return pick(s.series, s.x, s.y);
    case "pie":
    case "donut":
      return pick(s.category, s.value);
    case "heatmap":
      return pick(s.y, s.x, s.value);
    case "scatter":
    case "bubble":
      return pick(s.label, s.series, s.x, s.y, s.size);
    case "radar":
      return pick(s.series, s.indicator, s.value);
    case "waterfall":
      return pick(s.category, s.value);
    case "treemap":
      return pick(s.group, s.category, s.value);
    case "sankey":
      return pick(s.source, s.target, s.value);
    case "kpi":
      return pick(s.label, s.value, s.delta);
    default:
      return a.columns;
  }
}
