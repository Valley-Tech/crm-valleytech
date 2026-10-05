import React, { useState } from 'react';

/**
 * Gráficas en SVG puro, sin librerías. Una sola escala, etiquetas que siempre
 * corresponden a valores reales, colores desde los tokens del tema.
 */

export function GroupedBars({ data, keys, colors, height = 200, labelEvery = null }) {
  const width = 720;
  const pad = { top: 12, right: 8, bottom: 26, left: 34 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const max = Math.max(1, ...data.flatMap((d) => keys.map((k) => Number(d[k]) || 0)));
  const nice = niceMax(max);
  const groupW = innerW / Math.max(data.length, 1);
  const barW = Math.max(2, (groupW * 0.7) / keys.length);
  const every = labelEvery ?? Math.max(1, Math.ceil(data.length / 8));
  const ticks = [0, 0.5, 1].map((f) => Math.round(nice * f));

  return (
    <svg className="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Mensajes por día">
      {ticks.map((t) => {
        const y = pad.top + innerH - (t / nice) * innerH;
        return (
          <g key={t}>
            <line x1={pad.left} x2={width - pad.right} y1={y} y2={y} stroke="var(--rule)" strokeWidth="1" />
            <text x={pad.left - 6} y={y + 3} textAnchor="end">{t}</text>
          </g>
        );
      })}
      {data.map((d, i) => {
        const gx = pad.left + i * groupW + (groupW - barW * keys.length) / 2;
        return (
          <g key={d.day ?? i}>
            {keys.map((k, j) => {
              const v = Number(d[k]) || 0;
              const h = (v / nice) * innerH;
              return <rect key={k} x={gx + j * barW} y={pad.top + innerH - h} width={barW - 1} height={h} fill={colors[j]} rx="1"><title>{`${d.day}: ${k} ${v}`}</title></rect>;
            })}
            {i % every === 0 ? (
              <text x={gx + (barW * keys.length) / 2} y={height - 8} textAnchor="middle">{String(d.day ?? '').slice(5)}</text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

export function HBars({ rows, valueKey = 'count', labelKey = 'label', color = 'var(--accent)' }) {
  const max = Math.max(1, ...rows.map((r) => Number(r[valueKey]) || 0));
  return (
    <div className="col" style={{ gap: 8 }}>
      {rows.map((r) => (
        <div key={r[labelKey]} className="bar-row">
          <span className="truncate">{r[labelKey]}</span>
          <div className="track"><div className="fill" style={{ width: `${((Number(r[valueKey]) || 0) / max) * 100}%`, background: color }} /></div>
          <span className="tabular" style={{ textAlign: 'right' }}>{r[valueKey]}</span>
        </div>
      ))}
      {rows.length === 0 ? <span className="small faint">Sin datos en este periodo</span> : null}
    </div>
  );
}

function niceMax(v) {
  if (v <= 5) return 5;
  const p = 10 ** Math.floor(Math.log10(v));
  const f = v / p;
  const n = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return n * p;
}

/* ------------------------------------------------------------------ v3.1 */

/**
 * Serie temporal con área suave, línea de 2px, puntos y tooltip con guía vertical.
 * Una sola escala; etiquetas en el color de texto, nunca en el de la serie.
 */
export function LineArea({ data, valueKey = 'value', labelKey = 'day', color = 'var(--viz-1)', height = 180, format = (v) => v, ariaLabel = 'Serie' }) {
  const [hover, setHover] = useState(null);
  const width = 720;
  const pad = { top: 14, right: 12, bottom: 24, left: 74 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;
  const values = data.map((d) => Number(d[valueKey]) || 0);
  const max = niceMax(Math.max(1, ...values));
  const x = (i) => pad.left + (data.length > 1 ? (i / (data.length - 1)) * innerW : innerW / 2);
  const y = (v) => pad.top + innerH - (v / max) * innerH;
  const path = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const area = `${path} L${x(values.length - 1).toFixed(1)},${(pad.top + innerH).toFixed(1)} L${x(0).toFixed(1)},${(pad.top + innerH).toFixed(1)} Z`;
  const every = Math.max(1, Math.ceil(data.length / 8));
  const onMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - rect.left) / rect.width) * width;
    const i = Math.max(0, Math.min(data.length - 1, Math.round(((px - pad.left) / innerW) * (data.length - 1))));
    setHover(i);
  };
  if (!data.length) return <span className="small faint">Sin datos en este periodo</span>;
  return (
    <svg className="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={ariaLabel} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
      {[0, 0.5, 1].map((f) => { const v = Math.round(max * f); return <g key={f}><line x1={pad.left} x2={width - pad.right} y1={y(v)} y2={y(v)} stroke="var(--rule)" /><text x={pad.left - 6} y={y(v) + 3} textAnchor="end">{format(v)}</text></g>; })}
      <path d={area} fill={color} opacity="0.12" />
      <path d={path} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" />
      {data.map((d, i) => (i % every === 0 ? <text key={i} x={x(i)} y={height - 6} textAnchor="middle">{String(d[labelKey] ?? '').slice(5)}</text> : null))}
      {hover != null ? (
        <g>
          <line x1={x(hover)} x2={x(hover)} y1={pad.top} y2={pad.top + innerH} stroke="var(--ink-faint)" strokeDasharray="3 3" />
          <circle cx={x(hover)} cy={y(values[hover])} r="5" fill={color} stroke="var(--surface)" strokeWidth="2" />
          <g transform={`translate(${Math.min(width - 150, Math.max(pad.left, x(hover) - 70))}, ${pad.top})`}>
            <rect width="140" height="34" rx="6" fill="var(--surface)" stroke="var(--rule-strong)" />
            <text x="8" y="14" style={{ fontWeight: 600 }}>{data[hover][labelKey]}</text>
            <text x="8" y="28">{format(values[hover])}</text>
          </g>
        </g>
      ) : null}
    </svg>
  );
}

/** Mapa de calor día de la semana × hora (un solo tono, claro→oscuro). */
export function Heatmap({ cells, ariaLabel = 'Mapa de calor' }) {
  const DOW = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
  const grid = new Map(cells.map((c) => [`${c.dow}-${c.hour}`, c.n]));
  const max = Math.max(1, ...cells.map((c) => c.n));
  const [hover, setHover] = useState(null);
  const cw = 26; const ch = 18; const left = 34; const top = 18;
  const width = left + 24 * cw + 4; const height = top + 7 * ch + 4;
  return (
    <svg className="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={ariaLabel} onMouseLeave={() => setHover(null)}>
      {[0, 6, 12, 18, 23].map((h) => <text key={h} x={left + h * cw + cw / 2} y={12} textAnchor="middle">{h}h</text>)}
      {DOW.map((d, r) => (
        <g key={d}>
          <text x={left - 6} y={top + r * ch + ch - 5} textAnchor="end">{d}</text>
          {Array.from({ length: 24 }, (_, h) => {
            const n = grid.get(`${r}-${h}`) ?? 0;
            const t = n / max;
            return <rect key={h} x={left + h * cw} y={top + r * ch} width={cw - 2} height={ch - 2} rx="3" fill="var(--viz-1)" opacity={n ? 0.15 + 0.85 * t : 0.06} onMouseEnter={() => setHover({ d, h, n })}><title>{`${d} ${h}:00 · ${n} mensajes`}</title></rect>;
          })}
        </g>
      ))}
      {hover ? <text x={width - 4} y={12} textAnchor="end" style={{ fontWeight: 600 }}>{`${hover.d} ${hover.h}:00 · ${hover.n}`}</text> : null}
    </svg>
  );
}

/** Barras apiladas horizontales (p. ej. bot vs persona), con leyenda y etiquetas. */
export function StackedBar({ parts, colors, format = (v) => v }) {
  const total = parts.reduce((s, p) => s + (Number(p.value) || 0), 0) || 1;
  return (
    <div className="col" style={{ gap: 6 }}>
      <div className="stack" role="img" aria-label={parts.map((p) => `${p.label} ${p.value}`).join(', ')}>
        {parts.map((p, i) => <span key={p.label} style={{ width: `${((Number(p.value) || 0) / total) * 100}%`, background: colors[i] }} title={`${p.label}: ${format(p.value)}`} />)}
      </div>
      <div className="row wrap" style={{ gap: 12 }}>
        {parts.map((p, i) => <span key={p.label} className="small"><i className="swatch" style={{ background: colors[i] }} /> {p.label} <strong>{format(p.value)}</strong> <span className="faint">({Math.round(((Number(p.value) || 0) / total) * 100)}%)</span></span>)}
      </div>
    </div>
  );
}
