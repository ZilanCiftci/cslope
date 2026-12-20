/**
 * The section drawing: the template's section in SVG, drawn by hand (not
 * the app's canvas): the layers in their colors (see LAYER_FILL_OPACITY in colors.ts), the fill (the
 * road, the embankment), the water level, the load, and after a run the critical surface
 * (red, the thickest line) with its slices (the thinnest), and the model's
 * firm base (the last layer's bottom) as a thick dashed line. Axes in meters.
 * It is drawn at the width it has, so that its text stays readable on a
 * phone; as a thumbnail (the phone's result bar), the same drawing scaled
 * down, without the axes and the text.
 */
import { useEffect, useId, useRef, useState } from "react";
import type { SliceData } from "@cslope/engine";
import type { Layer } from "@/templates/common";
import { defaultLayerColor } from "@/templates/colors";
import { fitView, lineAt, sliceSides, surfaceLine, ticks, viewOf, type Point, type SectionShapes } from "./section-geometry";

/** A layer's fill: its color at LAYER_FILL_OPACITY (colors.ts) in each theme; colors.test.ts checks that these are its values. */
const LAYER_FILL = "[fill-opacity:0.6] dark:[fill-opacity:0.4]";

const MARGIN = { left: 40, right: 10, top: 34, bottom: 24 };
/** A thumbnail's margins (no axes, no text), and the width it is drawn at before it is scaled down. */
const THUMB_MARGIN = { left: 4, right: 4, top: 4, bottom: 6 };
const THUMB_WIDTH = 320;
/** The drawing is at most this many times as high as it is wide (a deep model shows more ground across instead). */
const MAX_ASPECT = 0.45;

function useWidth<T extends HTMLElement>(fallback: number) {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(240, Math.round(entry.contentRect.width))));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

const fmt = (v: number) => String(Math.round(v * 10) / 10);

export interface SectionProps {
  /** The shapes of a parameter set whose geometry is valid. */
  shapes: SectionShapes;
  /** Its layers, for their names and colors. */
  layers: Layer[];
  /** The critical surface's slices, after a run of these parameters. */
  slices: SliceData[] | null;
  /** A short sentence for screen readers: what the drawing shows. */
  label: string;
  /** Only the outline, greyed: the layers cannot be built (the last section's layers would be stale). */
  outlineOnly?: boolean;
  /** A small picture of the drawing (hidden from screen readers: the control around it names it). */
  thumbnail?: boolean;
}

export function Section({ shapes: s, layers, slices, label, outlineOnly = false, thumbnail = false }: SectionProps) {
  const [ref, measured] = useWidth<HTMLDivElement>(720);
  const width = thumbnail ? THUMB_WIDTH : measured;
  const M = thumbnail ? THUMB_MARGIN : MARGIN;
  const surface = !outlineOnly && slices?.length ? surfaceLine(slices) : null;
  const { view, scale } = fitView(viewOf(s, surface), s.extent, width - M.left - M.right, MAX_ASPECT * width - M.top - M.bottom);
  const top = view.y1;
  const height = Math.round((top - view.y0) * scale + M.top + M.bottom);
  const X = (x: number) => M.left + (x - view.x0) * scale;
  const Y = (y: number) => M.top + (top - y) * scale;
  const clip = useId();
  const path = (pts: Point[], close = true) => pts.map(([x, y], i) => `${i ? "L" : "M"}${X(x).toFixed(1)},${Y(y).toFixed(1)}`).join("") + (close ? "Z" : "");
  const xTicks = ticks(view.x0, view.x1, Math.max(3, Math.floor(width / 90)));
  const yTicks = ticks(view.y0, top, Math.max(3, Math.floor(height / 50)));
  const labelX = view.x0 + 8 / scale;

  // The firm base, along the bottom of the part shown; its label at the right, over the last layer.
  const base = Y(view.y0);
  const firmBase = (
    <g aria-hidden="true">
      <line x1={X(view.x0)} x2={X(view.x1)} y1={base} y2={base} className="stroke-foreground" strokeWidth={thumbnail ? 4 : 2.5} strokeDasharray={thumbnail ? "10 6" : "8 5"} />
      {!thumbnail && (
        <text x={X(view.x1) - 4} y={base - 6} textAnchor="end" className="fill-foreground stroke-card text-[11px] [paint-order:stroke]" strokeWidth={3} strokeLinejoin="round">
          Firm base
        </text>
      )}
    </g>
  );

  if (thumbnail)
    return (
      <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false" className="block h-full w-full" preserveAspectRatio="xMidYMid meet">
        <defs>
          <clipPath id={clip}>
            <rect x={X(view.x0)} y={0} width={X(view.x1) - X(view.x0)} height={base} />
          </clipPath>
        </defs>
        <g clipPath={`url(#${clip})`}>
          {s.layers.map((poly, i) => (
            <path key={i} d={path(poly)} fill={layers[i].color ?? defaultLayerColor(i)} className={LAYER_FILL} />
          ))}
          {s.fill && <path d={path(s.fill)} className="fill-muted-foreground/20" />}
          <path d={path(s.exterior)} className="fill-none stroke-foreground" strokeWidth={2.5} strokeLinejoin="round" />
          {s.water.length > 0 && <path d={path(s.water, false)} className="fill-none stroke-blue-800 dark:stroke-blue-400" strokeWidth={3} strokeDasharray="10 6" />}
          {surface && <path d={path(surface, false)} className="fill-none stroke-signal" strokeWidth={6} strokeLinejoin="round" />}
        </g>
        {firmBase}
      </svg>
    );

  return (
    <div ref={ref} className="w-full">
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label} className="block max-w-full">
        <defs>
          <clipPath id={clip}>
            <rect x={X(view.x0)} y={0} width={X(view.x1) - X(view.x0)} height={Y(view.y0)} />
          </clipPath>
        </defs>
        <g clipPath={`url(#${clip})`}>
        {outlineOnly && <path d={path(s.exterior)} className="fill-muted stroke-muted-foreground" strokeWidth={1.25} strokeLinejoin="round" strokeDasharray="4 3" />}
        {!outlineOnly && (
        <>
        {s.layers.map((poly, i) => (
          <path key={i} d={path(poly)} fill={layers[i].color ?? defaultLayerColor(i)} className={LAYER_FILL} />
        ))}
        {s.fill && <path d={path(s.fill)} className="fill-muted-foreground/20" />}
        {/* The boundaries between materials and the outline, in the theme's ink. */}
        {s.boundaries.map(([a, b], i) => (
          <line key={i} x1={X(a[0])} x2={X(b[0])} y1={Y(a[1])} y2={Y(b[1])} className="stroke-foreground/50" strokeWidth={0.75} />
        ))}
        <path d={path(s.exterior)} className="fill-none stroke-foreground" strokeWidth={1.25} strokeLinejoin="round" />
        {s.layers.map((poly, i) => {
          const ys = poly.map((p) => Math.min(top, Math.max(view.y0, p[1])));
          const mid = (Math.max(...ys) + Math.min(...ys)) / 2;
          if (!poly.length || (Math.max(...ys) - Math.min(...ys)) * scale < 13) return null;
          const name = layers[i].name?.trim() || `Layer ${i + 1}`;
          return (
            <text key={i} x={X(labelX)} y={Y(mid)} dominantBaseline="middle" className="fill-foreground text-[11px]">
              {name}
            </text>
          );
        })}
        {s.pond && <path d={path(s.pond)} className="fill-blue-700/20 dark:fill-blue-400/25" />}
        {s.water.length > 0 && <path d={path(s.water, false)} className="fill-none stroke-blue-800 dark:stroke-blue-400" strokeWidth={1.5} strokeDasharray="5 3" />}
        {s.water.length > 0 &&
          (() => {
            const x = Math.max(view.x0, s.extent.left) + 60 / scale;
            const y = lineAt(s.water, x) ?? s.water[0][1];
            return <path d={`M${X(x)},${Y(y) - 8}h10l-5,7z`} className="fill-none stroke-blue-800 dark:stroke-blue-400" strokeWidth={1.5} aria-hidden="true" />;
          })()}
        {s.loads.map((load) => (
          <g key={`${load.x1} ${load.x2}`} className="stroke-foreground fill-foreground" strokeWidth={1}>
            <line x1={X(load.x1)} x2={X(load.x2)} y1={Y(load.y) - 18} y2={Y(load.y) - 18} />
            {ticks(load.x1, load.x2, Math.max(2, Math.round(((load.x2 - load.x1) * scale) / 14))).map((x) => (
              <path key={x} d={`M${X(x)},${Y(load.y) - 18}V${Y(load.y) - 2}M${X(x) - 2.5},${Y(load.y) - 6}L${X(x)},${Y(load.y) - 2}L${X(x) + 2.5},${Y(load.y) - 6}`} fill="none" />
            ))}
            <text x={X(load.x1)} y={Y(load.y) - 21} className="stroke-none text-[11px]">
              q {fmt(load.q)} kPa
            </text>
          </g>
        ))}
        {slices &&
          sliceSides(slices, s.exterior).map(([a, b], i) => (
            <line key={i} x1={X(a[0])} x2={X(b[0])} y1={Y(a[1])} y2={Y(b[1])} className="stroke-foreground/45" strokeWidth={0.5} />
          ))}
        {surface && <path d={path(surface, false)} className="fill-none stroke-signal" strokeWidth={2} strokeLinejoin="round" />}
        </>
        )}
        </g>
        {firmBase}
        {/* Axes: elevations at the left, distances from the crest below. */}
        <g className="fill-muted-foreground text-[10px] tabular">
          {yTicks.map((y) => (
            <g key={y}>
              <line x1={M.left - 4} x2={M.left} y1={Y(y)} y2={Y(y)} className="stroke-muted-foreground" />
              <text x={M.left - 6} y={Y(y)} textAnchor="end" dominantBaseline="middle">
                {fmt(y)}
              </text>
            </g>
          ))}
          {xTicks.map((x) => (
            <g key={x}>
              <line x1={X(x)} x2={X(x)} y1={Y(view.y0)} y2={Y(view.y0) + 4} className="stroke-muted-foreground" />
              <text x={X(x)} y={Y(view.y0) + 15} textAnchor="middle">
                {fmt(x)}
              </text>
            </g>
          ))}
          <text x={M.left - 6} y={10} textAnchor="end">
            m
          </text>
        </g>
      </svg>
    </div>
  );
}
