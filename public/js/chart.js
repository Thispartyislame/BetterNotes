// A small line chart as an inline SVG string: one series over time, a few labelled ticks,
// record points marked and the latest value labelled. No DOM access; colours come from CSS
// (classes below, styled with the theme tokens in styles.css).

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const r1 = (n) => Math.round(n * 10) / 10;

/** About `count` round tick values covering [min, max]: steps of 1, 2, 2.5 or 5 × 10^n. */
export function niceTicks(min, max, count = 4) {
  if (!(max > min)) {
    const pad = Math.abs(min) * 0.1 || 1;
    min -= pad;
    max += pad;
  }
  const rough = (max - min) / Math.max(1, count - 1);
  const mag = 10 ** Math.floor(Math.log10(rough));
  const n = rough / mag;
  const step = (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * mag;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const out = [];
  for (let v = lo; v <= hi + step / 2; v += step) out.push(Math.round(v * 1e6) / 1e6);
  return out;
}

/** Month-start ticks between t0 and t1, at most `max` of them. */
export function timeTicks(t0, t1, max = 4) {
  const months = (t1 - t0) / (30.44 * 864e5);
  const step = [1, 2, 3, 6, 12, 24, 36].find((s) => months / s <= max) || 60;
  const d = new Date(t0);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  if (d.getTime() < t0) d.setMonth(d.getMonth() + 1);
  // Line up on calendar quarters / years so labels read naturally.
  if (step >= 12) { while (d.getMonth() !== 0) d.setMonth(d.getMonth() + 1); } else while (d.getMonth() % step) d.setMonth(d.getMonth() + 1);
  const out = [];
  while (d.getTime() <= t1) {
    out.push({ t: d.getTime(), label: step >= 12 ? String(d.getFullYear()) : d.toLocaleDateString(undefined, { month: 'short' }) + (d.getMonth() === 0 || !out.length ? ` ’${String(d.getFullYear()).slice(2)}` : '') });
    d.setMonth(d.getMonth() + step);
  }
  return out;
}

/**
 * @param {object} o
 * @param {{t:number, v:number, pr?:boolean}[]} o.points  oldest first, at least one
 * @param {number} o.width   pixels; the SVG is drawn 1:1 so text stays at its real size
 * @param {number} [o.height]
 * @param {number} o.t0      left edge of the time axis
 * @param {number} o.t1      right edge
 * @param {(v:number)=>string} o.fmtTick   y-axis labels
 * @param {(v:number)=>string} o.fmtLatest label for the latest point
 * @param {string} o.label   accessible summary
 */
export function lineChart({ points, width, height = 190, t0, t1, fmtTick, fmtLatest, label }) {
  const W = Math.max(240, Math.round(width));
  const H = height;
  const vals = points.map((p) => p.v);
  const ticks = niceTicks(Math.min(...vals), Math.max(...vals), H < 200 ? 4 : 5);
  const y0 = ticks[0];
  const y1 = ticks.at(-1);
  const tickText = ticks.map(fmtTick);
  const padL = Math.max(...tickText.map((s) => s.length)) * 7.2 + 12;
  const padR = 14;
  const padT = 26; // room for the latest value above its point
  const padB = 26; // date labels
  const pw = W - padL - padR;
  const ph = H - padT - padB;
  if (!(t1 > t0)) { t0 -= 864e5 * 7; t1 += 864e5 * 7; }
  const x = (t) => r1(padL + ((t - t0) / (t1 - t0)) * pw);
  const y = (v) => r1(padT + (1 - (v - y0) / (y1 - y0 || 1)) * ph);

  const grid = ticks.map((v, i) => `<line class="ch-grid" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/>
    <text class="ch-tick" x="${padL - 8}" y="${y(v)}" dy="0.35em" text-anchor="end">${esc(tickText[i])}</text>`).join('');
  const xt = timeTicks(t0, t1, W < 420 ? 4 : 6);
  const xLabels = xt.map((k) => `<line class="ch-xtick" x1="${x(k.t)}" x2="${x(k.t)}" y1="${padT + ph}" y2="${padT + ph + 4}"/>
    <text class="ch-tick" x="${x(k.t)}" y="${H - 6}" text-anchor="middle">${esc(k.label)}</text>`).join('');
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(p.t)} ${y(p.v)}`).join('');
  const many = points.length > 40;
  // Record points get a ringed marker; when they crowd (more than one per ~14px), a small dot each.
  const crowded = points.filter((p) => p.pr).length > pw / 14;
  const dots = points.map((p, i) => {
    const last = i === points.length - 1;
    if (p.pr) return `<circle class="ch-pr${crowded && !last ? ' small' : ''}" cx="${x(p.t)}" cy="${y(p.v)}" r="${last ? 5.5 : crowded ? 2.25 : 4.5}"/>`;
    if (last) return `<circle class="ch-last" cx="${x(p.t)}" cy="${y(p.v)}" r="5"/>`;
    return many ? '' : `<circle class="ch-dot" cx="${x(p.t)}" cy="${y(p.v)}" r="3"/>`;
  }).join('');
  const last = points.at(-1);
  const lx = x(last.t);
  const anchor = lx > W - padR - 40 ? 'end' : lx < padL + 40 ? 'start' : 'middle';
  const ly = Math.max(14, y(last.v) - 11);
  const latest = `<text class="ch-latest" x="${anchor === 'end' ? Math.min(lx + 4, W - 2) : lx}" y="${ly}" text-anchor="${anchor}">${esc(fmtLatest(last.v))}</text>`;
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(label)}" focusable="false">
    <g aria-hidden="true">${grid}<line class="ch-axis" x1="${padL}" x2="${W - padR}" y1="${padT + ph}" y2="${padT + ph}"/>${xLabels}
    <path class="ch-line" d="${path}"/>${dots}${latest}</g></svg>`;
}
