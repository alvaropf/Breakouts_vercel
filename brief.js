/* CIO Brief — breadth packet + deterministic rules engine (no DOM, no LLM).
 * Same rows + meta always give the same packet and the same text.
 * Browser: window.Brief   ·   Node: require('./brief.js')
 */
(function (root) {

// ── Every threshold lives here ────────────────────────────────────────────────
const CONFIG = {
  rsiLow: 25, rsiHigh: 75,          // RSI extremes
  freshMaxAge: 1,                   // "fresh" = broke <= 1 session ago
  capBuckets: { large: 10e9, mid: 2e9 },   // US$ market cap: large >= 10B, mid >= 2B, else small
  status: { broken: 0.85, weak: 0.65, leading: 0.60, minFlagged: 3 },
  regime: { washoutRsiShare: 0.35, washoutFalling: 3, broadRatio: 3, broadAsym: 30, narrowRatio: 1.5 },
  gauge: { ratio: 1.5, asym: 30, capEarlyLo: 0.10, capEarlyHi: 0.35, capEarlyFresh: 0.50 },
  rules: { brdAbs: 3, brdRel: 1.5, ftAsym: 30, capMult: 5, themeSectors: 3, leaderRevert: 50,
           holdoutN: 10, holdoutTop: 5, evidence: 5 },
  historySessions: 60,
  // ETF universe: no share classes; mcap = AUM from ETF_PreselectedList.csv (see docs/CIO_BRIEF_ETF_ADAPTATION.md)
  dupShareClasses: [],
  // Hand-maintained themes (matched by asset class = sector / sub-group = industry / ticker)
  themes: {
    'Risk assets':     { sectors: ['US', 'Tech', 'DM', 'EM', 'China', 'India'] },
    'Rates & credit':  { sectors: ['Bonds'] },
    'Real assets':     { sectors: ['Commodities'] },
    'Defensives':      { tickers: ['XLP', 'XLU', 'XLV', 'TLT', 'GLD'] },
    'Tech & AI':       { sectors: ['Tech'], tickers: ['XLK', 'QQQ'] },
    'Capital markets': { industries: ['US financials'], tickers: ['XLF'] },
  },
  // Theme pairs for the "splits" panel (R-DIV-08). Sides are matchers like themes.
  pairs: [
    { theme: 'Rates & credit', a: { label: 'Duration', tickers: ['TLT', 'IEF'] },
                               b: { label: 'Credit', tickers: ['HYG', 'LQD', 'EMB'] } },
    { theme: 'Real assets',    a: { label: 'Precious metals', industries: ['Precious metals'] },
                               b: { label: 'Energy', tickers: ['USO', 'UGA', 'UNG', 'XLE', 'XOP'] } },
    { theme: 'Risk assets',    a: { label: 'US', sectors: ['US'] },
                               b: { label: 'Ex-US', sectors: ['DM', 'EM', 'China', 'India'] } },
    { theme: 'Style',          a: { label: 'Growth', tickers: ['IWF', 'MGK', 'VBK', 'QQQ'] },
                               b: { label: 'Value', tickers: ['VTV', 'IWD', 'IWN', 'EFV'] } },
    { theme: 'Defensives',     a: { label: 'Defensives', tickers: ['XLP', 'XLU', 'XLV', 'TLT', 'GLD'] },
                               b: { label: 'Cyclicals', tickers: ['XLY', 'XLI', 'XLB', 'XLF', 'XLE', 'ITB', 'XRT'] } },
  ],
};

const REGIMES = ['Washout', 'Broad bear', 'Narrow bear', 'Rotation', 'Narrow bull', 'Broad bull'];

// ── small helpers ─────────────────────────────────────────────────────────────
const sum = (a, f) => a.reduce((s, x) => s + f(x), 0);
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (n, d) => (d ? (100 * n) / d : 0);
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);
const ratio = (a, b) => (b > 0 ? a / b : a > 0 ? 999 : 1);   // a ÷ b, never Infinity
const fmtUsd = (v) => (v >= 1e12 ? '$' + (v / 1e12).toFixed(2) + 'T' : '$' + (v / 1e9).toFixed(0) + 'B');
const bySize = (meta) => (a, b) => ((meta[b.sym] || {}).mcap || 0) - ((meta[a.sym] || {}).mcap || 0);

function matches(m, name, meta) {   // does a name belong to matcher m ({sectors,industries,tickers})
  const x = meta[name.sym] || {};
  return (m.tickers && m.tickers.includes(name.sym)) ||
         (m.sectors && m.sectors.includes(x.sector)) ||
         (m.industries && m.industries.includes(x.industry)) || false;
}

function statusOf(up, down) {
  const t = up + down, S = CONFIG.status;
  if (t < S.minFlagged) return 'Mixed';
  if (down / t >= S.broken) return 'Broken';
  if (down / t >= S.weak) return 'Weak';
  if (up / t >= S.leading) return 'Leading';
  return 'Mixed';
}

// ── per-row signal flags at any session k, mirroring classify()'s 5-session window ──
function flagsAt(row, k) {
  const c = row.bars, P = row.pUpArr, D = row.pDnArr, rs = row.rs, RU = row.rsDonUp_arr, RD = row.rsDonDn_arr;
  const absS = (j) => (P[j] != null && c[j].close > P[j]) ? 1 : (D[j] != null && c[j].close < D[j]) ? -1 : 0;
  const relS = (j) => (RU[j] != null && rs[j] != null && rs[j] > RU[j]) ? 1 : (RD[j] != null && rs[j] != null && rs[j] < RD[j]) ? -1 : 0;
  const hit = (S, dir) => {
    for (let d = 0; d < 5; d++) {
      const j = k - d; if (j - 1 < 0) break;
      if (S(j) === dir && S(j - 1) !== dir) return { age: d, reverted: S(k) !== dir };
    }
    return null;
  };
  return { absUp: hit(absS, 1), absDn: hit(absS, -1), relUp: hit(relS, 1), relDn: hit(relS, -1) };
}
function todayFlags(r) {   // the scanner's own flags — source of truth for "today"
  return { absUp: r.absUpHit, absDn: r.absDnHit, relUp: r.relUpHit, relDn: r.relDnHit };
}

// ── per-layer stats ───────────────────────────────────────────────────────────
function layerStats(items, key, dir, otherKey, rsiAt, lifeKey) {
  const hits = items.filter((x) => x.f[key]);
  const rsis = hits.map((x) => rsiAt(x)).filter((v) => v != null);
  const rev = hits.filter((x) => x.f[key].reverted).length;
  const extreme = dir === 'dn' ? rsis.filter((v) => v < CONFIG.rsiLow).length : rsis.filter((v) => v > CONFIG.rsiHigh).length;
  return {
    n: hits.length,
    confluence: hits.filter((x) => x.f[otherKey]).length,
    life: lifeKey ? hits.filter((x) => x.row[lifeKey]).length : null,
    reverted: rev, revertedPct: r1(pct(rev, hits.length)),
    medianRsi: r1(median(rsis)), extremeRsi: extreme,
    fresh: hits.filter((x) => x.f[key].age <= CONFIG.freshMaxAge).length,
  };
}

// Light metrics for one session (used for history + today's headline numbers)
function sessionMetrics(items, rsiAt) {
  const up = items.filter((x) => x.f.absUp), dn = items.filter((x) => x.f.absDn);
  const rU = up.filter((x) => x.f.absUp.reverted).length, rD = dn.filter((x) => x.f.absDn.reverted).length;
  const dnRsi = dn.map(rsiAt).filter((v) => v != null);
  const m = {
    absUp: up.length, absDn: dn.length,
    relUp: items.filter((x) => x.f.relUp).length, relDn: items.filter((x) => x.f.relDn).length,
    newHi: up.filter((x) => x.f.absUp.age === 0).length, newLo: dn.filter((x) => x.f.absDn.age === 0).length,
    revUpPct: pct(rU, up.length), revDnPct: pct(rD, dn.length),
    rsiShare: dn.length ? dnRsi.filter((v) => v < CONFIG.rsiLow).length / dn.length : 0,
    freshShare: dn.length ? dn.filter((x) => x.f.absDn.age <= CONFIG.freshMaxAge).length / dn.length : 0,
  };
  m.ratio = ratio(m.absDn, m.absUp);
  m.asym = m.revUpPct - m.revDnPct;
  return m;
}

function classifyRegime(m, priorNewLo) {   // priorNewLo: new-low counts, oldest→newest, ending at the session before m
  const R = CONFIG.regime, bull = ratio(m.absUp, m.absDn);
  const seq = [...priorNewLo.slice(-R.washoutFalling), m.newLo];
  const falling = seq.length === R.washoutFalling + 1 && seq.every((v, i) => i === 0 || v < seq[i - 1]);
  const match = {
    'Washout': m.rsiShare > R.washoutRsiShare && falling,
    'Broad bear': m.ratio >= R.broadRatio && m.asym >= R.broadAsym,
    'Narrow bear': m.ratio >= R.narrowRatio,
    'Rotation': m.ratio < R.narrowRatio && bull < R.narrowRatio,
    'Broad bull': bull >= R.broadRatio && m.asym <= -R.broadAsym,
    'Narrow bull': bull >= R.narrowRatio,
  };
  const CHECK = ['Washout', 'Broad bear', 'Narrow bear', 'Rotation', 'Broad bull', 'Narrow bull'];  // Broad bull before Narrow bull, else it could never win
  const all = CHECK.filter((l) => match[l]);
  const label = all[0];
  const NEIGHBOUR = { 'Broad bear': 'Narrow bear', 'Broad bull': 'Narrow bull',
    'Narrow bear': m.ratio >= 2.25 ? 'Broad bear' : 'Rotation', 'Narrow bull': bull >= 2.25 ? 'Broad bull' : 'Rotation',
    'Rotation': m.ratio >= 1 ? 'Narrow bear' : 'Narrow bull', 'Washout': 'Broad bear' };
  return { label, runnerUp: all[1] || NEIGHBOUR[label], matches: all, washoutFalling: falling };
}

// ── packet ────────────────────────────────────────────────────────────────────
function buildBreadthPacket(rowsIn, lookback, meta, opts) {
  opts = opts || {};
  const bench = new Set(opts.benchSyms || []);
  const seen = new Set(), rows = [];
  rowsIn.forEach((r) => { if (!bench.has(r.sym) && !seen.has(r.sym)) { seen.add(r.sym); rows.push(r); } });
  const rsiOf = (row) => { if (!row._rsi) row._rsi = opts.rsi(row.bars.map((b) => b.close)); return row._rsi; };
  const ref = rows.reduce((a, r) => (r.bars.length > a.bars.length ? r : a), rows[0]);   // longest series; all are end-aligned
  const N = ref.bars.length;
  const ix = (row, s) => row.bars.length - 2 - s;                       // T-1 (same as classify) minus s sessions, per row
  const mcap = (r) => CONFIG.dupShareClasses.includes(r.sym) ? 0 : (meta[r.sym] || {}).mcap || 0;
  const items = rows.map((row) => ({ row, sym: row.sym, f: todayFlags(row) }));
  const rsiNow = (x) => x.row.rsi14;

  const counts = {
    absUp: layerStats(items, 'absUp', 'up', 'relUp', rsiNow, 'absLifeHigh'),
    absDn: layerStats(items, 'absDn', 'dn', 'relDn', rsiNow, 'absLifeLow'),
    relUp: layerStats(items, 'relUp', 'up', 'absUp', rsiNow, 'relLifeHigh'),
    relDn: layerStats(items, 'relDn', 'dn', 'absDn', rsiNow, 'relLifeLow'),
  };
  const ratios = {
    absDnOverUp: r2(ratio(counts.absDn.n, counts.absUp.n)), relDnOverUp: r2(ratio(counts.relDn.n, counts.relUp.n)),
    absUpOverDn: r2(ratio(counts.absUp.n, counts.absDn.n)), relUpOverDn: r2(ratio(counts.relUp.n, counts.relDn.n)),
    reversionAsymmetry: r1(counts.absUp.revertedPct - counts.absDn.revertedPct),
  };

  // cap-weighted breadth
  const uMcap = sum(rows, mcap), B = CONFIG.capBuckets;
  const capOf = (list) => {
    const t = sum(list, mcap), b = (lo, hi) => sum(list.filter((r) => mcap(r) >= lo && mcap(r) < hi), mcap);
    return { total: t, pct: r2(pct(t, uMcap)), large: b(B.large, Infinity), mid: b(B.mid, B.large), small: b(0, B.mid) };
  };
  const hiRows = items.filter((x) => x.f.absUp).map((x) => x.row), loRows = items.filter((x) => x.f.absDn).map((x) => x.row);
  const capWeighted = { universeMcap: uMcap, atHighs: capOf(hiRows), atLows: capOf(loRows) };
  capWeighted.lowsToHighs = r2(ratio(capWeighted.atLows.total, capWeighted.atHighs.total));

  // sector board (Yahoo industry), names count if abs OR rel
  const groups = {};
  items.forEach((x) => {
    const g = (meta[x.sym] || {}).industry || 'Unclassified';
    (groups[g] = groups[g] || []).push(x);
  });
  const sz = bySize(meta);
  const sectors = Object.keys(groups).map((name) => {
    const g = groups[name];
    const upN = g.filter((x) => x.f.absUp || x.f.relUp), dnN = g.filter((x) => x.f.absDn || x.f.relDn);
    const t = upN.length + dnN.length;
    return {
      name, names: g.length, up: upN.length, down: dnN.length, net: upN.length - dnN.length,
      downShare: t ? r2(dnN.length / t) : null, upShare: t ? r2(upN.length / t) : null,
      status: statusOf(upN.length, dnN.length),
      capAtLows: sum(dnN, (x) => mcap(x.row)),
      upNames: upN.map((x) => x.sym).sort((a, b) => sz({ sym: a }, { sym: b })),
      downNames: dnN.map((x) => x.sym).sort((a, b) => sz({ sym: a }, { sym: b })),
      revertedUpPct: r1(pct(upN.filter((x) => (x.f.absUp || x.f.relUp).reverted).length, upN.length)),
    };
  }).filter((s) => s.up + s.down > 0).sort((a, b) => a.net - b.net);

  // themes (aggregate over names) + which sector rows belong to each
  const agg = (m) => {
    const g = items.filter((x) => matches(m, x, meta));
    const up = g.filter((x) => x.f.absUp || x.f.relUp), dn = g.filter((x) => x.f.absDn || x.f.relDn);
    const upRev = up.filter((x) => (x.f.absUp || x.f.relUp).reverted).length;
    return { up: up.length, down: dn.length, names: g.length, status: statusOf(up.length, dn.length),
             upSyms: up.map((x) => x.sym), downSyms: dn.map((x) => x.sym), upRevertedPct: r1(pct(upRev, up.length)) };
  };
  const themes = {};
  Object.keys(CONFIG.themes).forEach((t) => {
    const m = CONFIG.themes[t], a = agg(m);
    a.sectors = sectors.filter((s) => {
      const g = groups[s.name]; return g.filter((x) => matches(m, x, meta)).length * 2 >= g.length;
    }).map((s) => ({ name: s.name, status: s.status }));
    themes[t] = a;
  });
  const pairs = CONFIG.pairs.map((p) => ({ theme: p.theme, a: Object.assign({ label: p.a.label }, agg(p.a)), b: Object.assign({ label: p.b.label }, agg(p.b)) }));

  // holdouts — largest names on none of the four lists; position inside the lookback band
  // in-band: close at session s (0 = today) sits between the band low and high
  const inBand = (x, k) => { const hi = x.row.pUpArr[k], lo = x.row.pDnArr[k], c = x.row.bars[k].close; return hi != null && lo != null && c >= lo && c <= hi; };
  const holdoutsAt = (list, s = 0) => list.filter((x) => !x.f.absUp && !x.f.absDn && !x.f.relUp && !x.f.relDn && mcap(x.row) > 0 && inBand(x, ix(x.row, s)))
    .sort((a, b) => mcap(b.row) - mcap(a.row)).slice(0, CONFIG.rules.holdoutN);
  const bandPos = (row, k) => { const hi = row.pUpArr[k], lo = row.pDnArr[k]; if (hi == null || lo == null || hi === lo) return null; return r2(Math.max(0, Math.min(1, (row.bars[k].close - lo) / (hi - lo)))); };
  const holdouts = holdoutsAt(items).map((x) => ({ sym: x.sym, name: x.row.name, mcap: mcap(x.row), bandPos: bandPos(x.row, ix(x.row, 0)) }));

  // history: re-derive prior sessions from the same arrays (no storage needed)
  const H = CONFIG.historySessions, history = [];
  const lastN = Math.min(H + 21, N - 2 - 500);
  let prevHoldouts = [];
  for (let s = lastN; s >= 0; s--) {
    const its = rows.filter((row) => ix(row, s) >= 1).map((row) => ({ row, sym: row.sym, f: s === 0 ? todayFlags(row) : flagsAt(row, ix(row, s)) }));
    const m = sessionMetrics(its, (x) => rsiOf(x.row)[ix(x.row, s)]);
    const prior = history.map((h) => h.newLo);
    const reg = classifyRegime(m, prior);
    history.push(Object.assign({ date: ref.bars[ix(ref, s)].date, regime: reg.label }, m));
    if (s === 1) prevHoldouts = holdoutsAt(its, s).slice(0, CONFIG.rules.holdoutTop).map((x) => x.sym);
  }
  const keep = history.slice(-(H + 1));
  const cur = keep[keep.length - 1];
  const chg = (key) => { const o = {}; [1, 5, 20].forEach((d) => { const p = keep[keep.length - 1 - d]; o['d' + d] = p ? r2(cur[key] - p[key]) : null; }); return o; };
  const changes = { absUp: chg('absUp'), absDn: chg('absDn'), ratio: chg('ratio'), asym: chg('asym'), newHi: chg('newHi'), newLo: chg('newLo') };

  return {
    asOf: opts.asOf || null, lookback,
    universe: { n: rows.length, excludedBenchmarks: [...bench], withMarketCap: rows.filter((r) => ((meta[r.sym] || {}).mcap || 0) > 0).length, mcapEstimated: opts.mcapEstimated !== false },
    counts, ratios, capWeighted, sectors, themes, pairs, holdouts, prevTop5: prevHoldouts,
    sessionNow: { rsiShare: r2(cur.rsiShare), freshShare: r2(cur.freshShare), newLo: cur.newLo, newHi: cur.newHi, washoutFalling: classifyRegime(cur, keep.slice(0, -1).map((h) => h.newLo)).washoutFalling },
    history: keep, changes,
    _items: items,   // not serialised — used by evaluate for evidence/chips
  };
}

// ── evaluate: regime, gauges, insights, splits, triggers ─────────────────────
function evaluate(P, meta) {
  const C = P.counts, R = P.ratios, W = P.capWeighted, cfg = CONFIG, rl = cfg.rules;
  const sz = bySize(meta), items = P._items;
  const byConf = (key) => (x) => ({ sym: x.sym, conf: !!(x.f[key] && (key.startsWith('abs') ? x.f[key.replace('abs', 'rel')] : x.f[key.replace('rel', 'abs')])) });
  const topOf = (list, keyConf) => list.sort((a, b) => sz(a, b)).slice(0, rl.evidence).map(byConf(keyConf));
  const symsToItems = (syms) => items.filter((x) => syms.includes(x.sym));
  const hist = P.history, now = hist[hist.length - 1];
  const reg = classifyRegime(now, hist.slice(0, -1).map((h) => h.newLo));
  const bearish = ['Washout', 'Broad bear', 'Narrow bear'].includes(reg.label), bullish = reg.label.endsWith('bull');

  // gauges
  const g = cfg.gauge;
  const upDn = ratio(C.absUp.n, C.absDn.n), dnUp = R.absDnOverUp;
  const breadthState = dnUp >= g.ratio ? 'BEAR' : upDn >= g.ratio ? 'BULL' : 'NEUTRAL';
  const asym = R.reversionAsymmetry;
  const ftState = asym >= g.asym ? 'BEAR' : asym <= -g.asym ? 'BULL' : 'NEUTRAL';
  const rsiShare = P.sessionNow.rsiShare, freshShare = P.sessionNow.freshShare;
  const capState = (rsiShare >= g.capEarlyLo && rsiShare <= g.capEarlyHi && freshShare > g.capEarlyFresh) ? 'EARLY'
                 : rsiShare > g.capEarlyHi ? 'BULL' : (C.absDn.n > C.absUp.n && rsiShare < g.capEarlyLo) ? 'BEAR' : 'NEUTRAL';
  const cw = W.lowsToHighs, cwState = cw >= g.ratio ? 'BEAR' : cw <= 1 / g.ratio ? 'BULL' : 'NEUTRAL';
  const gauges = {
    breadth: { value: `${C.absUp.n} : ${C.absDn.n}`, state: breadthState, caption: `new highs vs new lows (abs, ${P.lookback}D)`, pct: Math.min(100, 100 * C.absDn.n / Math.max(1, C.absUp.n + C.absDn.n)) },
    followThrough: { value: (asym >= 0 ? '+' : '') + asym + ' pts', state: ftState, caption: `upside reverted ${C.absUp.revertedPct}% vs downside ${C.absDn.revertedPct}%`, pct: Math.max(0, Math.min(100, 50 + asym / 2)) },
    capitulation: { value: r1(100 * rsiShare) + '%', state: capState, caption: `breakdowns with RSI<${cfg.rsiLow} · ${r1(100 * freshShare)}% fresh`, pct: Math.min(100, 100 * rsiShare / cfg.regime.washoutRsiShare) },
    capWeighted: { value: fmtUsd(W.atLows.total) + ' / ' + fmtUsd(W.atHighs.total), state: cwState, caption: `market cap at lows vs highs (${W.atLows.pct}% vs ${W.atHighs.pct}% of universe)`, pct: Math.min(100, 100 * cw / (cw + 1)) },
  };

  // insights
  const ins = [];
  const add = (o) => ins.push(o);
  const brdBear = R.absDnOverUp >= rl.brdAbs && R.relDnOverUp >= rl.brdRel;
  const brdBull = R.absUpOverDn >= rl.brdAbs && R.relUpOverDn >= rl.brdRel;
  if (brdBear) add({ id: 'R-BRD-01', sev: 'hi', cat: 'Breadth', cond: `abs-dn÷abs-up ≥ ${rl.brdAbs} and rel-dn÷rel-up ≥ ${rl.brdRel}`,
    headline: `Breakdowns outnumber breakouts ${R.absDnOverUp} to 1`,
    body: `${C.absDn.n} names broke down on price against ${C.absUp.n} that broke out; on relative strength it is ${C.relDn.n} against ${C.relUp.n}. ${C.absDn.confluence} broke down on both price and relative strength.`,
    evidence: topOf(items.filter((x) => x.f.absDn), 'absDn') });
  else if (brdBull) add({ id: 'R-BRD-01', sev: 'pos', cat: 'Breadth', cond: `abs-up÷abs-dn ≥ ${rl.brdAbs} and rel-up÷rel-dn ≥ ${rl.brdRel}`,
    headline: `Breakouts outnumber breakdowns ${R.absUpOverDn} to 1`,
    body: `${C.absUp.n} names broke out on price against ${C.absDn.n} that broke down; on relative strength it is ${C.relUp.n} against ${C.relDn.n}. ${C.absUp.confluence} broke out on both price and relative strength.`,
    evidence: topOf(items.filter((x) => x.f.absUp), 'absUp') });

  if (Math.abs(asym) >= rl.ftAsym) {
    const bear = asym > 0;
    add({ id: 'R-FT-02', sev: bear ? 'hi' : 'pos', cat: 'Follow-through', cond: `|upside reverted % − downside reverted %| ≥ ${rl.ftAsym} pts`,
      headline: bear ? 'Rallies fail within days, breakdowns stick' : 'Dips get bought within days, breakouts stick',
      body: `${C.absUp.revertedPct}% of upside breaks slipped back inside the band, against ${C.absDn.revertedPct}% of downside breaks. A gap of ${Math.abs(asym)} points says ${bear ? 'sellers are in control after every bounce' : 'buyers are in control after every dip'}.`,
      evidence: topOf(items.filter((x) => bear ? (x.f.absUp && x.f.absUp.reverted) : (x.f.absDn && x.f.absDn.reverted)), bear ? 'absUp' : 'absDn') });
  }

  if (W.atLows.total > 0 && W.atLows.total >= rl.capMult * W.atHighs.total) add({ id: 'R-CAP-03', sev: 'hi', cat: 'Heavyweights', cond: `market cap at abs lows ≥ ${rl.capMult}× at abs highs`,
    headline: 'The index heavyweights are breaking, not the fringe',
    body: `${fmtUsd(W.atLows.total)} of market cap (${W.atLows.pct}% of the universe) sits at breakdowns, against ${fmtUsd(W.atHighs.total)} at breakouts. ${fmtUsd(W.atLows.large)} of that is large-cap.`,
    evidence: topOf(items.filter((x) => x.f.absDn), 'absDn') });

  Object.keys(P.themes).forEach((t) => {
    const th = P.themes[t], bad = th.sectors.filter((s) => s.status === 'Weak' || s.status === 'Broken');
    if (bad.length >= rl.themeSectors) add({ id: 'R-SEC-04', sev: 'hi', cat: 'Theme', cond: `≥ ${rl.themeSectors} ${t} sectors Weak or Broken`,
      headline: `The whole ${t} complex is breaking down`,
      body: `${bad.length} of ${th.sectors.length} ${t} industries are Weak or Broken (${bad.slice(0, 4).map((s) => s.name).join(', ')}). ${th.down} names in the theme are breaking down against ${th.up} breaking out.`,
      evidence: topOf(symsToItems(th.downSyms), 'absDn') });
  });

  const cm = P.themes['Capital markets'];
  if (cm && (cm.status === 'Weak' || cm.status === 'Broken')) add({ id: 'R-THM-05', sev: 'md', cat: 'Participation', cond: 'capital-markets theme is Weak or Broken',
    headline: 'Market plumbing names are rolling over',
    body: `Exchanges, brokers and asset managers: ${cm.down} breaking down against ${cm.up} breaking out (${cm.status}). When the businesses that earn on activity weaken, participation is fading.`,
    evidence: topOf(symsToItems(cm.downSyms), 'absDn') });

  if (reg.label === 'Washout') add({ id: 'R-CAP-06', sev: 'md', cat: 'Capitulation', cond: 'regime is Washout',
    headline: 'Washout signs', body: `${r1(100 * rsiShare)}% of breakdowns have RSI under ${cfg.rsiLow} and new lows have fallen ${cfg.regime.washoutFalling} sessions in a row. Selling pressure is exhausting.`,
    evidence: topOf(items.filter((x) => x.f.absDn && x.row.rsi14 < cfg.rsiLow), 'absDn') });
  else if (capState === 'EARLY') add({ id: 'R-CAP-06', sev: 'md', cat: 'Capitulation', cond: `capitulation gauge EARLY (RSI<${cfg.rsiLow} share ${g.capEarlyLo * 100}–${g.capEarlyHi * 100}% and fresh > ${g.capEarlyFresh * 100}%)`,
    headline: 'Oversold, but not washed out yet', body: `${r1(100 * rsiShare)}% of breakdowns have RSI under ${cfg.rsiLow} and ${r1(100 * freshShare)}% broke in the last ${cfg.freshMaxAge + 1} sessions. That is stretched, but below the ${cfg.regime.washoutRsiShare * 100}% washout level.`,
    evidence: topOf(items.filter((x) => x.f.absDn && x.row.rsi14 < cfg.rsiLow), 'absDn') });

  const leaders = P.sectors.filter((s) => s.status === 'Leading').sort((a, b) => b.net - a.net);
  if (leaders.length) {
    const rev = r1(pct(sum(leaders, (s) => s.revertedUpPct * s.up / 100), sum(leaders, (s) => s.up)));
    add({ id: 'R-LDR-07', sev: 'pos', cat: 'Leadership', cond: 'any industry is Leading',
      headline: `Leadership is narrow: ${leaders.slice(0, 3).map((s) => s.name).join(', ')}`,
      body: `${leaders.length} industries show ${Math.round(100 * Math.min(...leaders.map((s) => s.upShare)))}%+ of their flagged names breaking out. ${rev > rl.leaderRevert ? `${rev}% of the leaders' upside breaks have already reverted, so treat the rotation as tentative.` : `${rev}% of their upside breaks have reverted.`}`,
      evidence: topOf(symsToItems([].concat(...leaders.slice(0, 3).map((s) => s.upNames))), 'absUp'), wide: true });
  }

  const prev = P.prevTop5 || [];
  const joined = items.filter((x) => prev.includes(x.sym) && x.f.absDn).sort((a, b) => sz(a, b));
  if (joined.length) add({ id: 'R-HLD-09', sev: 'hi', cat: 'Holdout', cond: 'a top-5 holdout from the prior session joined the abs-low list',
    headline: `${joined[0].row.name} has joined the breakdown`,
    body: `${joined.map((x) => x.sym).join(', ')} ${joined.length > 1 ? 'were' : 'was'} standing yesterday and ${joined.length > 1 ? 'are' : 'is'} now breaking down on price.`,
    evidence: joined.map(byConf('absDn')) });

  const order = { hi: 0, md: 1, pos: 2 };
  ins.sort((a, b) => order[a.sev] - order[b.sev]);

  // splits: R-DIV-08
  const splits = P.pairs.filter((p) => {
    const lead = (s) => s.status === 'Leading', bad = (s) => s.status === 'Weak' || s.status === 'Broken';
    return (lead(p.a) && bad(p.b)) || (lead(p.b) && bad(p.a));
  }).map((p) => ({ id: 'R-DIV-08', theme: p.theme, up: lead2(p), down: lead2(p, true) }));
  function lead2(p, down) { const l = p.a.status === 'Leading' ? p.a : p.b, b = l === p.a ? p.b : p.a, s = down ? b : l; return { label: s.label, status: s.status, up: s.up, down: s.down }; }

  // triggers
  const prog = (cur, target, higherIsBetter) => Math.round(Math.max(0, Math.min(100, higherIsBetter ? 100 * cur / target : 100 * target / Math.max(cur, 1e-9))));
  const top5 = P.holdouts.slice(0, rl.holdoutTop).map((h) => h.sym);
  const brokeTop5 = (key) => items.filter((x) => top5.includes(x.sym) && x.f[key]).length;
  const trig = [];
  const pharma = P.pairs.find((p) => p.theme === 'Defensives');   // ETF adaptation: was 'Healthcare' (§8.3)
  if (bearish) {
    const streak = (() => { let s = 0; const nl = hist.map((h) => h.newLo); for (let j = nl.length - 1; j > 0 && nl[j] < nl[j - 1]; j--) s++; return s; })();
    if (reg.label !== 'Washout') trig.push({ label: 'Washout', cond: `RSI<${cfg.rsiLow} share > ${cfg.regime.washoutRsiShare * 100}% and new lows falling ${cfg.regime.washoutFalling} sessions`, current: `${r1(100 * rsiShare)}% · ${Math.min(streak, 3)}/${cfg.regime.washoutFalling} falling`, distance: Math.min(prog(rsiShare, cfg.regime.washoutRsiShare, true), prog(streak, cfg.regime.washoutFalling, true)) });
    trig.push({ label: 'Rotation', cond: `abs-dn÷abs-up below 2.0 and upside reversion below 50%`, current: `${R.absDnOverUp} · ${C.absUp.revertedPct}% reverted`, distance: Math.min(prog(R.absDnOverUp, 2, false), prog(C.absUp.revertedPct, 50, false)) });
    trig.push({ label: 'Deepen the bear', cond: `2 of the top-${rl.holdoutTop} holdouts break down`, current: `${brokeTop5('absDn')} of ${rl.holdoutTop}`, distance: prog(brokeTop5('absDn'), 2, true) });
    if (pharma) trig.push({ label: 'Defensive leadership confirms', cond: `${pharma.a.label} upside reversion below 40%`, current: `${pharma.a.upRevertedPct}% reverted`, distance: pharma.a.up ? prog(pharma.a.upRevertedPct, 40, false) : 0 });
  } else if (bullish) {
    trig.push({ label: 'Rotation', cond: `abs-up÷abs-dn below 2.0`, current: `${R.absUpOverDn}`, distance: prog(R.absUpOverDn, 2, false) });
    trig.push({ label: 'Broaden the bull', cond: `abs-up÷abs-dn ≥ ${cfg.regime.broadRatio} and asymmetry ≤ −${cfg.regime.broadAsym} pts`, current: `${R.absUpOverDn} · ${asym} pts`, distance: Math.min(prog(R.absUpOverDn, cfg.regime.broadRatio, true), prog(-asym, cfg.regime.broadAsym, true)) });
    trig.push({ label: 'Turn bearish', cond: `2 of the top-${rl.holdoutTop} holdouts break down`, current: `${brokeTop5('absDn')} of ${rl.holdoutTop}`, distance: prog(brokeTop5('absDn'), 2, true) });
  } else {
    trig.push({ label: 'Narrow bear', cond: `abs-dn÷abs-up ≥ ${cfg.regime.narrowRatio}`, current: `${R.absDnOverUp}`, distance: prog(R.absDnOverUp, cfg.regime.narrowRatio, true) });
    trig.push({ label: 'Narrow bull', cond: `abs-up÷abs-dn ≥ ${cfg.regime.narrowRatio}`, current: `${R.absUpOverDn}`, distance: prog(R.absUpOverDn, cfg.regime.narrowRatio, true) });
    trig.push({ label: 'Deepen the bear', cond: `2 of the top-${rl.holdoutTop} holdouts break down`, current: `${brokeTop5('absDn')} of ${rl.holdoutTop}`, distance: prog(brokeTop5('absDn'), 2, true) });
  }

  // verdict (templated; every number from the packet)
  const VERDICT = {
    'Washout': 'Selling looks exhausted: breakdowns are stretched and new lows are fading.',
    'Broad bear': 'The tape is broadly bearish: breakdowns dominate and bounces keep failing.',
    'Narrow bear': 'The tape leans bearish: breakdowns outnumber breakouts, though bounces are not all failing.',
    'Rotation': 'No clear direction: breakouts and breakdowns are roughly balanced.',
    'Narrow bull': 'The tape leans bullish: breakouts outnumber breakdowns.',
    'Broad bull': 'The tape is broadly bullish: breakouts dominate and dips are being bought.',
  };
  const verdict = { sentence: VERDICT[reg.label], summary: [
    `${C.absUp.n} price breakouts vs ${C.absDn.n} breakdowns (${R.absDnOverUp}:1 down-to-up) across ${P.universe.n} names, ${P.lookback}D lookback.`,
    `Reversion: ${C.absUp.revertedPct}% of upside breaks vs ${C.absDn.revertedPct}% of downside breaks have slipped back inside the band.`,
    `Market cap at lows ${fmtUsd(W.atLows.total)} (${W.atLows.pct}%) vs at highs ${fmtUsd(W.atHighs.total)} (${W.atHighs.pct}%).` ] };

  return { regime: reg, gauges, insights: ins, splits, triggers: trig, verdict };
}

const api = { CONFIG, REGIMES, buildBreadthPacket, evaluate, classifyRegime, flagsAt, statusOf };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Brief = api;
})(typeof window !== 'undefined' ? window : globalThis);
