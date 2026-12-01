export interface Series {
  label: string;
  color: string;
  values: Array<number | null>;
}

interface Props {
  title: string;
  /** One x label per value; only the first and last are drawn. */
  labels: string[];
  series: Series[];
  unit: string;
  /** Fixed y range (e.g. 100 for percentages); otherwise 0..max. */
  yMax?: number;
}

const W = 560;
const H = 170;
const PAD = { l: 48, r: 12, t: 10, b: 24 };

/** Dependency-free SVG line chart. Gaps (null) break the line instead of being drawn as zero. */
export function LineChart({ title, labels, series, unit, yMax }: Props) {
  const all = series.flatMap((s) => s.values).filter((v): v is number => v !== null);
  const top = yMax ?? Math.max(1, ...all) * 1.1;
  const n = Math.max(1, labels.length - 1);
  const x = (i: number): number => PAD.l + ((W - PAD.l - PAD.r) * i) / n;
  const y = (v: number): number => PAD.t + (H - PAD.t - PAD.b) * (1 - Math.min(v, top) / top);

  const paths = series.map((s) => {
    let d = '';
    let pen = false;
    s.values.forEach((v, i) => {
      if (v === null) {
        pen = false;
        return;
      }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)} `;
      pen = true;
    });
    return { ...s, d };
  });
  const dots = series.flatMap((s) =>
    s.values.flatMap((v, i) => (v === null ? [] : [{ color: s.color, cx: x(i), cy: y(v) }])),
  );
  const ticks = [0, 0.5, 1].map((f) => ({ v: top * f, y: y(top * f) }));

  return (
    <div className="card chart">
      <h2>{title}</h2>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title}>
        {ticks.map((t) => (
          <g key={t.v}>
            <line x1={PAD.l} x2={W - PAD.r} y1={t.y} y2={t.y} stroke="var(--border)" />
            <text x={PAD.l - 6} y={t.y + 4} textAnchor="end" fontSize="11" fill="var(--muted)">
              {Math.round(t.v)}
              {unit}
            </text>
          </g>
        ))}
        {paths.map((p) => (
          <path key={p.label} d={p.d} fill="none" stroke={p.color} strokeWidth="2" />
        ))}
        {dots.map((d, i) => (
          <circle key={i} cx={d.cx} cy={d.cy} r="2.5" fill={d.color} />
        ))}
        <text x={PAD.l} y={H - 6} fontSize="11" fill="var(--muted)">
          {labels[0]}
        </text>
        <text x={W - PAD.r} y={H - 6} fontSize="11" textAnchor="end" fill="var(--muted)">
          {labels[labels.length - 1]}
        </text>
      </svg>
      <div className="legend">
        {series.map((s) => (
          <span key={s.label}>
            <span className="swatch" style={{ background: s.color }} />
            {s.label}
          </span>
        ))}
      </div>
    </div>
  );
}
