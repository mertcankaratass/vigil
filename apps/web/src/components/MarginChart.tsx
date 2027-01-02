/**
 * Gross margin line chart by quarter (#238): plots 3-month and cumulative gross margin from the metrics API.
 * Readable without colour: 3-month uses a solid line with filled circles; cumulative uses a dashed line with
 * hollow diamonds. Every plotted point links directly to its KAP source (or report), and missing values leave
 * a gap rather than falling back to zero.
 */
import type { MarginPointValue, MarginQuarterPoint } from "../lib/margin-chart.ts";

const WIDTH = 640;
const HEIGHT = 240;
const PAD = { top: 20, right: 24, bottom: 36, left: 56 };
const PLOT_W = WIDTH - PAD.left - PAD.right;
const PLOT_H = HEIGHT - PAD.top - PAD.bottom;

const formatAxisPercent = (pct: number) =>
  `%${new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 1 }).format(pct)}`;

function computeDomain(values: readonly number[]): { min: number; max: number; ticks: number[] } {
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const span = rawMax - rawMin;
  const margin = span === 0 ? Math.max(5, Math.abs(rawMax) * 0.2) : span * 0.15;
  const min = Math.floor((rawMin - margin) / 5) * 5;
  const max = Math.ceil((rawMax + margin) / 5) * 5;
  const safeMax = max === min ? min + 10 : max;
  const steps = 4;
  const ticks = Array.from({ length: steps + 1 }, (_, i) => min + ((safeMax - min) * i) / steps);
  return { min, max: safeMax, ticks };
}

function buildLinePath(coords: readonly ({ x: number; y: number } | null)[]): string {
  let d = "";
  let penDown = false;
  for (const pt of coords) {
    if (pt === null) {
      penDown = false;
      continue;
    }
    d += `${penDown ? " L " : "M "}${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`;
    penDown = true;
  }
  return d.trim();
}

function diamondPoints(x: number, y: number, r: number): string {
  return `${x.toFixed(1)},${(y - r).toFixed(1)} ${(x + r).toFixed(1)},${y.toFixed(1)} ${x.toFixed(1)},${(y + r).toFixed(1)} ${(x - r).toFixed(1)},${y.toFixed(1)}`;
}

function PointLink({
  point,
  quarterLabel,
  seriesLabel,
  x,
  y,
  shape,
}: {
  point: MarginPointValue;
  quarterLabel: string;
  seriesLabel: string;
  x: number;
  y: number;
  shape: "circle" | "diamond";
}) {
  const title = `${quarterLabel} · ${seriesLabel}: ${point.label} (kaynağı aç)`;
  return (
    <a
      href={point.sourceUrl}
      target={point.external ? "_blank" : undefined}
      rel={point.external ? "noreferrer" : undefined}
      aria-label={title}
      className="margin-chart-point"
    >
      <title>{title}</title>
      {shape === "circle" ? (
        <circle cx={x} cy={y} r={5} className="margin-chart-marker-three-month" />
      ) : (
        <polygon points={diamondPoints(x, y, 5.5)} className="margin-chart-marker-cumulative" />
      )}
    </a>
  );
}

export function MarginChart({ series }: { series: readonly MarginQuarterPoint[] }) {
  const allPercents = series.flatMap((p) => [
    ...(p.threeMonth !== null ? [p.threeMonth.percent] : []),
    ...(p.cumulative !== null ? [p.cumulative.percent] : []),
  ]);

  if (series.length === 0 || allPercents.length === 0) {
    return null;
  }

  const { min, max, ticks } = computeDomain(allPercents);
  const xFor = (i: number) =>
    series.length === 1 ? PAD.left + PLOT_W / 2 : PAD.left + (i / (series.length - 1)) * PLOT_W;
  const yFor = (pct: number) => PAD.top + PLOT_H - ((pct - min) / (max - min)) * PLOT_H;

  const threeMonthCoords = series.map((p, i) => (p.threeMonth ? { x: xFor(i), y: yFor(p.threeMonth.percent) } : null));
  const cumulativeCoords = series.map((p, i) => (p.cumulative ? { x: xFor(i), y: yFor(p.cumulative.percent) } : null));
  const threeMonthPath = buildLinePath(threeMonthCoords);
  const cumulativePath = buildLinePath(cumulativeCoords);

  return (
    <figure className="chart margin-chart">
      <div className="margin-chart-legend">
        <span className="margin-chart-legend-item">
          <svg width="28" height="12" aria-hidden="true">
            <line x1="0" y1="6" x2="28" y2="6" className="margin-chart-line-three-month" />
            <circle cx="14" cy="6" r="4" className="margin-chart-marker-three-month" />
          </svg>
          3 aylık brüt marj
        </span>
        <span className="margin-chart-legend-item">
          <svg width="28" height="12" aria-hidden="true">
            <line x1="0" y1="6" x2="28" y2="6" className="margin-chart-line-cumulative" />
            <polygon points={diamondPoints(14, 6, 4.5)} className="margin-chart-marker-cumulative" />
          </svg>
          Kümülatif brüt marj
        </span>
      </div>

      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="margin-chart-svg"
        role="img"
        aria-label="Çeyreklere göre brüt kâr marjı grafiği: 3 aylık (düz çizgi, daire) ve kümülatif (kesikli çizgi, eşkenar dörtgen)"
      >
        {ticks.map((tick) => {
          const y = yFor(tick);
          return (
            <g key={tick}>
              <line x1={PAD.left} y1={y} x2={WIDTH - PAD.right} y2={y} className="margin-chart-grid" />
              <text x={PAD.left - 8} y={y + 4} textAnchor="end" className="margin-chart-axis">
                {formatAxisPercent(tick)}
              </text>
            </g>
          );
        })}

        {series.map((p, i) => (
          <text key={p.quarterKey} x={xFor(i)} y={HEIGHT - 10} textAnchor="middle" className="margin-chart-axis">
            {p.label}
          </text>
        ))}

        {cumulativePath && <path d={cumulativePath} fill="none" className="margin-chart-line-cumulative" />}
        {threeMonthPath && <path d={threeMonthPath} fill="none" className="margin-chart-line-three-month" />}

        {series.map((p, i) => {
          const x = xFor(i);
          return (
            <g key={p.quarterKey}>
              {p.cumulative && (
                <PointLink
                  point={p.cumulative}
                  quarterLabel={p.label}
                  seriesLabel="Yıl başından beri brüt marj"
                  x={x}
                  y={yFor(p.cumulative.percent)}
                  shape="diamond"
                />
              )}
              {p.threeMonth && (
                <PointLink
                  point={p.threeMonth}
                  quarterLabel={p.label}
                  seriesLabel="Çeyreklik brüt marj"
                  x={x}
                  y={yFor(p.threeMonth.percent)}
                  shape="circle"
                />
              )}
            </g>
          );
        })}
      </svg>

      <figcaption className="muted margin-chart-caption">
        Her nokta ilgili dönemin KAP kaynağına bağlanır. Hesaplanamayan dönemler boş bırakılır.
      </figcaption>
    </figure>
  );
}
