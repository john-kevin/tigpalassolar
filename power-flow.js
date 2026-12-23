(() => {
  'use strict';

  const KEY = 'solar_flow_v1';
  const EPS = 0.0005;
  const TICKS = 60;
  const NS = 'http://www.w3.org/2000/svg';
  const READINGS = ['pv', 'load', 'loadMode', 'soc', 'grid', 'gridDir', 'bat', 'batMode'];
  const LIMITS = {
    pv: [0, 100], load: [0, 100], soc: [0, 100], grid: [0, 100], bat: [0, 100],
    target: [0, 100], capKwh: [0.1, 1000], reserve: [0, 99], kwp: [0.1, 100],
  };
  // System defaults from the Info tab of solar-roi-tracker.xlsm (10 x 620 Wp, 16.8 kWh LiFePO4).
  const DEFAULTS = {
    pv: 1.72, load: 0.45, loadMode: 'manual', soc: 50, grid: 0, gridDir: 'import', bat: 0, batMode: 'auto',
    target: 100, capKwh: 16.8, reserve: 20, kwp: 6.2, tab: 'readings', view: 'home', edited: Date.now(),
  };

  // Typical running watts by horsepower at REF_C. Inverter = steady state after cool-down.
  const REF_C = 24;
  const HP = [0.5, 0.75, 1, 1.5, 2, 2.5];
  const AC_W = {
    inv:    { 0.5: 300, 0.75: 450, 1: 600, 1.5: 900, 2: 1200, 2.5: 1500 },
    split:  { 0.5: 450, 0.75: 640, 1: 820, 1.5: 1140, 2: 1640, 2.5: 2000 },
    window: { 0.5: 480, 0.75: 680, 1: 880, 1.5: 1200, 2: 1800, 2.5: 2200 },
  };
  const APPLIANCES = [
    { id: 'acInv', group: 'Cooling', name: 'Aircon, inverter split', ac: 'inv', hp: 1, note: 'Steady after cool-down (first 30 min can draw ~1.5x). About 7% less per \u00B0C warmer.' },
    { id: 'acSplit', group: 'Cooling', name: 'Aircon, split (non-inverter)', ac: 'split', hp: 1, note: 'Compressor running; it cycles off once cold. About 7% less per \u00B0C warmer.' },
    { id: 'acWin', group: 'Cooling', name: 'Aircon, window type', ac: 'window', hp: 1, note: 'Compressor running; it cycles off once cold. About 7% less per \u00B0C warmer.' },
    { id: 'fanStand', group: 'Cooling', name: 'Stand fan', w: 50 },
    { id: 'fanWall', group: 'Cooling', name: 'Wall fan', w: 45 },
    { id: 'fanClip', group: 'Cooling', name: 'Clip fan', w: 20 },
    { id: 'fanExh', group: 'Cooling', name: 'Exhaust fan', w: 30 },
    { id: 'fridge', group: 'Kitchen & bath', name: 'Inverter refrigerator', w: 45, n: 1, note: 'Average. The compressor swings 30-120 W.' },
    { id: 'rice', group: 'Kitchen & bath', name: 'Rice cooker', w: 650, note: 'Cooking. Keep-warm is ~50 W.' },
    { id: 'induction', group: 'Kitchen & bath', name: 'Induction cooker', w: 2000, note: 'High setting. Medium is ~1,200 W.' },
    { id: 'heater', group: 'Kitchen & bath', name: 'Water heater', w: 3500, note: 'Instant shower type.' },
    { id: 'led', group: 'Lights & electronics', name: 'LED light', w: 9, note: 'Per bulb.' },
    { id: 'tv', group: 'Lights & electronics', name: 'LED TV, 54-inch', w: 100 },
    { id: 'laptop', group: 'Lights & electronics', name: 'Laptop', w: 45 },
    { id: 'monitor', group: 'Lights & electronics', name: 'Monitor', w: 25 },
    { id: 'phone', group: 'Lights & electronics', name: 'Phone charger', w: 67, note: 'Fast charging. Drops near full.' },
  ];
  const BY_ID = Object.fromEntries(APPLIANCES.map((a) => [a.id, a]));
  const acFactor = (c) => 1 - 0.07 * (c - REF_C);

  const $ = (id) => document.getElementById(id);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const r2 = (v) => Math.round(v * 100) / 100;
  const kw = (v) => `${v.toFixed(2)} kW`;
  const pct = (v) => `${+v.toFixed(1)}%`;

  const s = loadState();
  ensureAppliances();
  const ticks = buildGauge();

  function loadState() {
    try {
      return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
    } catch {
      return { ...DEFAULTS };
    }
  }

  // Per appliance: n = units on, w = watts each, h = run hours from the reading (null = stays on), hp/c = aircon HP and setpoint.
  function ensureAppliances() {
    s.appl = s.appl || {};
    for (const a of APPLIANCES) {
      const base = { n: a.n || 0, w: a.ac ? AC_W[a.ac][a.hp] : a.w, h: null };
      if (a.ac) Object.assign(base, { hp: a.hp, c: REF_C });
      s.appl[a.id] = { ...base, ...s.appl[a.id] };
    }
  }

  const useCalc = () => s.loadMode === 'calc';

  // House load in kW, t hours after the reading.
  function loadAt(t, calc = useCalc()) {
    if (!calc) return s.load;
    let w = 0;
    for (const a of APPLIANCES) {
      const x = s.appl[a.id];
      if (x.h == null || t < x.h) w += x.n * x.w;
    }
    return w / 1000;
  }

  function switchOffs(calc = useCalc()) {
    if (!calc) return [];
    const hours = APPLIANCES.map((a) => s.appl[a.id]).filter((x) => x.n > 0 && x.h > 0).map((x) => x.h);
    return [...new Set(hours)].sort((a, b) => a - b);
  }

  // Battery kW at hour t (+ = charging) with PV/grid as read: only the load changes over time.
  const batNow = (f) => (t) => f.bat + f.load - loadAt(t);
  const batNoSun = (calc = useCalc()) => (t) => -loadAt(t, calc);

  // Steps SOC through the switch-off schedule under battery power p(t).
  // Returns the hour SOC hits `goal`, else h = Infinity and the SOC at `until`.
  function simulate(p, goal, until = Infinity, calc = useCalc()) {
    const floor = Math.min(s.soc, s.reserve);
    let t = 0, soc = s.soc;
    for (const end of [...switchOffs(calc).filter((x) => x < until), until]) {
      const rate = p(t);
      if (goal != null) {
        const kwh = ((goal - soc) / 100) * s.capKwh;
        if (rate * kwh > 0 && t + kwh / rate <= end) return { h: t + kwh / rate, soc: goal };
      }
      if (end === Infinity) break;
      soc = clamp(soc + (rate * (end - t) * 100) / s.capKwh, floor, 100);
      t = end;
    }
    return { h: Infinity, soc };
  }

  function buildGauge() {
    const svg = $('gauge');
    return Array.from({ length: TICKS }, (_, i) => {
      const a = ((i + 0.5) / TICKS) * 2 * Math.PI;
      const sin = Math.sin(a), cos = Math.cos(a);
      const line = document.createElementNS(NS, 'line');
      line.setAttribute('x1', (100 + 74 * sin).toFixed(2));
      line.setAttribute('y1', (100 - 74 * cos).toFixed(2));
      line.setAttribute('x2', (100 + 94 * sin).toFixed(2));
      line.setAttribute('y2', (100 - 94 * cos).toFixed(2));
      line.style.setProperty('--d', `${i * 12}ms`);
      svg.appendChild(line);
      return line;
    });
  }

  // Same simple balance the Solis app shows: battery = PV + grid - load (gridIn > 0 = importing, bat > 0 = charging).
  function flows() {
    const load = r2(loadAt(0));
    const gridIn = r2(s.gridDir === 'import' ? s.grid : -s.grid);
    const auto = r2(s.pv) + gridIn - load;
    const bat = s.batMode === 'auto' ? auto : s.batMode === 'charge' ? s.bat : -s.bat;
    return { load, gridIn, auto, bat };
  }

  function dur(h) {
    if (!Number.isFinite(h)) return '\u221E';
    const m = Math.round(h * 60);
    if (m < 1) return 'under 1 min';
    if (m < 60) return `${m} min`;
    const d = Math.floor(m / 1440), hh = Math.floor((m % 1440) / 60), mm = m % 60;
    if (d) return hh ? `${d}d ${hh}h` : `${d}d`;
    return mm ? `${hh}h ${mm}m` : `${hh}h`;
  }

  const durHtml = (h) => dur(h).replace(/(\d+)(\D*)/g, '<b>$1</b><small>$2</small>');

  function numHtml(v, dec, unit) {
    const [i, d] = v.toFixed(dec).split('.');
    return `<span class="i">${i}</span><span class="d">${d ? '.' + d : ''}${unit}</span>`;
  }

  function clock(h, from = s.edited) {
    const t = new Date(from + h * 3600e3);
    const time = t.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' });
    const days = Math.round((new Date(t).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 864e5);
    if (days === 0) return `${time} today`;
    if (days === 1) return `${time} tomorrow`;
    if (days === -1) return `${time} yesterday`;
    return `${t.toLocaleDateString('en-PH', { weekday: 'short', month: 'short', day: 'numeric' })}, ${time}`;
  }

  function ago() {
    const m = Math.floor((Date.now() - s.edited) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m} min${m > 1 ? 's' : ''} ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} hr${h > 1 ? 's' : ''} ago`;
    return new Date(s.edited).toLocaleString('en-PH', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function timeToTarget(f) {
    const target = clamp(s.target, 0, 100);
    const rate = Math.abs(f.bat);
    const state = f.bat > EPS ? `charging at ${kw(rate)}` : f.bat < -EPS ? `draining at ${kw(rate)}` : 'idle';
    const sched = switchOffs().length ? ' Counts appliances switching off on schedule.' : '';

    if (Math.abs(target - s.soc) < 0.05) return { big: 'Now', sub: `The battery is already at ${pct(s.soc)}.` };
    if (target < s.soc && s.soc <= s.reserve) {
      return { big: '\u2014', sub: `Already at the ${pct(s.reserve)} reserve, the grid runs the house from here.` };
    }

    const up = target > s.soc;
    const goal = up ? target : Math.max(target, s.reserve);
    const { h } = simulate(batNow(f), goal);
    if (!Number.isFinite(h)) {
      return { big: '\u2014', sub: `The battery is ${state}, so it won't ${up ? 'climb' : 'drop'} to ${pct(target)}.` };
    }
    const kwh = (Math.abs(goal - s.soc) * s.capKwh) / 100;
    const extra = up
      ? (target > 95 ? ' The last few % charge slower, so give it a bit more.' : '')
      : (target < s.reserve ? ` It stops at ${pct(s.reserve)} (reserve), then the grid takes over.` : '');
    return { h, sub: `${kwh.toFixed(2)} kWh to ${up ? 'go' : 'use'}, ${state} now.${extra}${sched}` };
  }

  function batteryLasts(f) {
    if (s.soc <= s.reserve) {
      return { big: '<b>0</b><small> min</small>', sub: `At or below ${pct(s.reserve)}: the grid supplies the house now.`, draining: true };
    }
    const ends = switchOffs();
    const planEnd = ends[ends.length - 1];
    const sched = ends.length ? ' Counts appliances switching off on schedule.' : '';
    const leftAfterPlan = (p) => `the scheduled appliances finish with about ${pct(simulate(p, null, planEnd).soc)} left`;
    const night = simulate(batNoSun(), s.reserve).h;
    const nightTxt = Number.isFinite(night)
      ? `${dur(night)}, until about ${clock(night)}`
      : ends.length ? leftAfterPlan(batNoSun()) : 'it holds (no load)';

    if (f.bat < -EPS) {
      const { h } = simulate(batNow(f), s.reserve);
      return {
        h,
        draining: true,
        sub: Number.isFinite(h) ? `Draining at ${kw(-f.bat)} now.${sched}` : `Draining at ${kw(-f.bat)} now, but ${leftAfterPlan(batNow(f))}.`,
        alt: Math.abs(night - h) > 1 / 60 ? `If the sun is gone (house load only): ${nightTxt}.` : '',
      };
    }
    return {
      h: night,
      sub: Number.isFinite(night)
        ? `Once PV drops to 0 and the battery alone runs the house (${kw(f.load)} now).${sched}`
        : `With no sun, ${nightTxt}.`,
      alt: f.bat > EPS ? `Right now it is charging at ${kw(f.bat)}, so it isn't draining yet.` : 'Right now the battery is idle.',
    };
  }

  // Moving flow markers: each one is randomly an arrow or a dot, re-rolled every time it loops back in.
  const ARROW = 'M-6,-5.5 L6,0 L-6,5.5 Z';
  const DOT = 'M-4,0 a4,4 0 1,0 8,0 a4,4 0 1,0 -8,0';
  const SPACING = 36;
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const links = Object.fromEntries(['lPv', 'lGrid', 'lBat', 'lLoad'].map((id) => [id, {
    g: $(id), path: $(id).querySelector('.base'), len: 0, gap: 0, marks: [], offset: 0, speed: 0, on: false, out: false,
  }]));

  const reshape = (m) => m.setAttribute('d', Math.random() < 0.5 ? ARROW : DOT);

  function layoutLink(L) {
    L.len = L.path.getTotalLength();
    const count = Math.max(2, Math.round(L.len / SPACING));
    L.gap = L.len / count;
    L.marks = Array.from({ length: count }, () => {
      const m = document.createElementNS(NS, 'path');
      m.setAttribute('class', 'mark');
      reshape(m);
      L.g.appendChild(m);
      return m;
    });
  }

  function setLink(id, v, inward) {
    const L = links[id];
    L.on = v > EPS;
    L.out = !inward;
    L.speed = still ? 0 : 40 + 35 * Math.log2(1 + 2 * v);
    L.g.classList.toggle('off', !L.on);
  }

  let lastFrame = 0;
  function tick(now) {
    const dt = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;
    if ($('flow').getClientRects().length) {
      for (const L of Object.values(links)) {
        if (!L.on) continue;
        if (!L.len) layoutLink(L);
        L.offset += L.speed * dt;
        while (L.offset >= L.gap) {
          L.offset -= L.gap;
          L.marks.unshift(L.marks.pop());
          reshape(L.marks[0]);
        }
        L.marks.forEach((m, i) => {
          const along = L.offset + i * L.gap;
          const d = L.out ? L.len - along : along;
          const p = L.path.getPointAtLength(d);
          const a = L.path.getPointAtLength(Math.max(0, d - 0.5));
          const b = L.path.getPointAtLength(Math.min(L.len, d + 0.5));
          const deg = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI + (L.out ? 180 : 0);
          m.setAttribute('transform', `translate(${p.x.toFixed(1)},${p.y.toFixed(1)}) rotate(${deg.toFixed(1)})`);
          m.style.opacity = clamp(Math.min(along, L.len - along) / 14, 0, 1);
        });
      }
    }
    requestAnimationFrame(tick);
  }

  function setNode(id, v, arcPct, sub) {
    const n = $(id);
    n.classList.toggle('idle', v <= EPS);
    n.querySelector('.arc').style.strokeDasharray = `${clamp(arcPct, 0, 100)} 100`;
    n.querySelector('.val').textContent = v.toFixed(2);
    const t = n.querySelector('.sub');
    if (t) t.textContent = v > EPS ? sub : '';
  }

  function showForecast(id, r, etaPrefix) {
    $(id).innerHTML = r.h !== undefined ? durHtml(r.h) : r.big;
    $(id + 'Eta').textContent = r.h > 0 && Number.isFinite(r.h) ? `${etaPrefix} ${clock(r.h)}` : '';
    $(id + 'Sub').textContent = r.sub;
    if ($(id + 'Alt')) $(id + 'Alt').textContent = r.alt || '';
  }

  function render() {
    const f = flows();
    const pvPct = s.kwp > 0 ? (s.pv / s.kwp) * 100 : 0;
    const lit = Math.round((clamp(pvPct, 0, 100) / 100) * TICKS);
    const usable = (Math.max(0, s.soc - s.reserve) * s.capKwh) / 100;

    $('gPct').textContent = `${pvPct.toFixed(2)}%`;
    ticks.forEach((t, i) => t.classList.toggle('on', i < lit));
    $('gPower').innerHTML = numHtml(s.pv, 2, 'kW');
    $('gCap').innerHTML = numHtml(s.kwp, 2, 'kWp');

    setLink('lPv', s.pv, true);
    setLink('lGrid', Math.abs(f.gridIn), f.gridIn > 0);
    setLink('lBat', Math.abs(f.bat), f.bat < 0);
    setLink('lLoad', f.load, false);

    setNode('nPv', s.pv, pvPct, '');
    setNode('nGrid', Math.abs(f.gridIn), Math.abs(f.gridIn) > EPS ? 100 : 0, f.gridIn > 0 ? 'importing' : 'exporting');
    setNode('nBat', Math.abs(f.bat), s.soc, f.bat > 0 ? 'charging' : 'discharging');
    setNode('nLoad', f.load, f.load > EPS ? 100 : 0, '');
    $('nBat').classList.remove('idle');
    $('nInv').classList.toggle('busy', s.pv > EPS || f.load > EPS || Math.abs(f.gridIn) > EPS);

    const fill = $('batFill');
    fill.setAttribute('width', ((38 * clamp(s.soc, 0, 100)) / 100).toFixed(1));
    fill.classList.toggle('low', s.soc <= s.reserve);
    $('batPct').textContent = `${Math.round(s.soc)}%`;
    $('batBolt').classList.toggle('hide', !(f.bat > EPS));

    const t = timeToTarget(f);
    const l = batteryLasts(f);
    showForecast('fT', t, 'around');
    showForecast('fL', l, 'until about');
    $('fResLbl').textContent = pct(s.reserve);

    $('sLastLbl').textContent = l.draining ? 'Battery lasts' : 'Night backup';
    $('sLast').innerHTML = l.h !== undefined ? durHtml(l.h) : l.big;
    $('sTargetLbl').textContent = `To ${pct(clamp(s.target, 0, 100))}`;
    $('sTarget').innerHTML = t.h !== undefined ? durHtml(t.h) : t.big;
    $('sUsable').innerHTML = numHtml(usable, 2, 'kWh');

    const batIn = $('in-bat');
    batIn.disabled = s.batMode === 'auto';
    if (batIn.disabled) batIn.value = Math.abs(f.auto).toFixed(2);
    let hint = s.batMode === 'auto' ? 'Auto = PV + grid \u2212 load. Pick Charging or Discharging to type the value from the app.' : '';
    if (f.bat > EPS && s.soc >= 100) hint = 'Battery is full, so this surplus is really curtailed or exported.';
    else if (f.bat < -EPS && s.soc <= s.reserve) hint = `Battery is at the ${pct(s.reserve)} reserve, so the grid would supply this instead.`;
    $('batHint').textContent = hint;

    const units = renderAppliances();
    const calc = useCalc();
    const loadIn = $('in-load'), loadRg = $('rg-load');
    loadIn.disabled = loadRg.disabled = calc;
    if (calc) {
      loadIn.value = f.load.toFixed(2);
      loadRg.value = f.load;
    }
    $('loadHint').textContent = calc ? `From the Appliances tab (${units ? `${units} on` : 'nothing on'}).` : '';
    document.querySelectorAll('[data-badge]').forEach((b) => { b.textContent = units || ''; });
    document.querySelectorAll('[data-tab]').forEach((p) => { p.hidden = p.dataset.tab !== s.tab; });
    document.body.dataset.view = s.view;
    document.querySelectorAll('#nav button').forEach((b) => {
      const cur = b.dataset.nav === 'home' ? s.view === 'home' : s.view === 'panel' && s.tab === b.dataset.nav;
      b.setAttribute('aria-current', cur ? 'page' : 'false');
    });

    $('rg-pv').max = s.kwp;
    $('rg-pv').value = s.pv;
    document.querySelectorAll('input[type=range]').forEach((r) => {
      r.style.setProperty('--p', `${((r.value - r.min) / (r.max - r.min)) * 100}%`);
    });
    document.querySelectorAll('.seg').forEach((seg) => {
      seg.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.v === s[seg.dataset.seg]));
    });

    const status = $('status');
    status.textContent = `Updated ${ago()}`;
    status.classList.toggle('stale', Date.now() - s.edited > 15 * 60000);
    $('clock').textContent = new Date().toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' });
  }

  function changed(k) {
    if (READINGS.includes(k) || (k === 'appl' && useCalc())) s.edited = Date.now();
    localStorage.setItem(KEY, JSON.stringify(s));
    render();
  }

  function syncInputs(k) {
    document.querySelectorAll(`[data-k="${k}"]`).forEach((o) => { o.value = s[k]; });
  }

  function buildAppliances() {
    let html = '', group = '';
    for (const a of APPLIANCES) {
      if (a.group !== group) {
        group = a.group;
        html += `<h3 class="ap-group">${group}</h3>`;
      }
      const ac = a.ac
        ? `<select class="ap-hp" aria-label="${a.name} horsepower">${HP.map((h) => `<option value="${h}">${h} HP</option>`).join('')}</select>
           <span class="box"><input class="ap-c" type="number" min="16" max="30" step="1" inputmode="numeric" aria-label="${a.name} setpoint"><span class="unit">\u00B0C</span></span>`
        : '';
      html += `<div class="ap-row" data-id="${a.id}">
        <span class="ap-name">${a.name}</span>
        <span class="box"><input class="ap-w" type="number" min="0" max="10000" step="1" inputmode="numeric" aria-label="${a.name} watts"><span class="unit">W</span></span>
        <span class="ap-step"><button type="button" data-step="-1" aria-label="One less ${a.name}">\u2212</button><output></output><button type="button" data-step="1" aria-label="One more ${a.name}">+</button></span>
        <div class="ap-cfg">${ac}
          <span class="box"><span class="unit">Runs</span><input class="ap-h" type="number" min="0" max="168" step="0.5" inputmode="decimal" placeholder="\u221E" title="Hours from now. Leave blank to keep it on." aria-label="${a.name} run hours"><span class="unit">h</span></span>
          <span class="ap-end"></span>
        </div>
        <span class="ap-sub"></span>
        ${a.note ? `<span class="ap-note">${a.note}</span>` : ''}
      </div>`;
    }
    $('lcList').innerHTML = html;
    fillAppliances();
  }

  function fillAppliances() {
    document.querySelectorAll('.ap-row').forEach((row) => {
      const x = s.appl[row.dataset.id];
      row.querySelector('.ap-w').value = x.w;
      row.querySelector('.ap-h').value = x.h ?? '';
      if (x.hp != null) {
        row.querySelector('.ap-hp').value = x.hp;
        row.querySelector('.ap-c').value = x.c;
      }
    });
  }

  function renderAppliances() {
    const from = useCalc() ? s.edited : Date.now();
    let units = 0;
    document.querySelectorAll('.ap-row').forEach((row) => {
      const x = s.appl[row.dataset.id];
      units += x.n;
      row.classList.toggle('on', x.n > 0);
      row.querySelector('output').textContent = x.n;
      row.querySelector('.ap-sub').textContent = x.n > 0 ? `${(x.n * x.w).toLocaleString('en-PH')} W` : '';
      row.querySelector('.ap-end').textContent = x.n > 0 && x.h != null
        ? `off ${clock(x.h, from)} \u00B7 ${((x.n * x.w * x.h) / 1000).toFixed(2)} kWh`
        : '';
    });

    const ends = switchOffs(true);
    const planEnd = ends[ends.length - 1];
    $('lcTotal').innerHTML = numHtml(loadAt(0, true), 2, 'kW');
    $('lcCount').textContent = units ? `${units} on now` : 'Nothing on';

    let plan = '';
    if (planEnd) {
      const kwh = APPLIANCES.reduce((sum, a) => {
        const x = s.appl[a.id];
        return sum + (x.n * x.w * Math.min(x.h ?? planEnd, planEnd)) / 1000;
      }, 0);
      const rest = loadAt(planEnd, true);
      plan = `Next ${dur(planEnd)}: ${kwh.toFixed(2)} kWh, then ${rest > EPS ? `${Math.round(rest * 1000).toLocaleString('en-PH')} W stays on` : 'everything is off'}.`;
    }
    $('lcPlan').textContent = plan;

    let last = '';
    if (s.soc <= s.reserve) {
      last = `The battery is at the ${pct(s.reserve)} reserve, so this runs on the grid.`;
    } else if (units) {
      const { h } = simulate(batNoSun(true), s.reserve, Infinity, true);
      last = Number.isFinite(h)
        ? `On battery alone (no sun) it lasts ${dur(h)}, until about ${clock(h, from)}.`
        : `On battery alone (no sun) it covers the plan, about ${pct(simulate(batNoSun(true), null, planEnd, true).soc)} left at the end.`;
    }
    $('lcLast').textContent = last;
    return units;
  }

  buildAppliances();

  $('lcList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-step]');
    if (!b) return;
    const a = s.appl[b.closest('.ap-row').dataset.id];
    a.n = clamp(a.n + Number(b.dataset.step), 0, 50);
    changed('appl');
  });

  $('lcList').addEventListener('input', (e) => {
    const el = e.target;
    const row = el.closest('.ap-row');
    if (!row || el.tagName !== 'INPUT') return;
    const x = s.appl[row.dataset.id];
    const v = parseFloat(el.value);
    if (el.matches('.ap-h') && el.value === '') x.h = null;
    else if (!Number.isFinite(v)) return;
    else if (el.matches('.ap-w')) x.w = clamp(v, 0, 10000);
    else if (el.matches('.ap-h')) x.h = clamp(v, 0, 168);
    else if (el.matches('.ap-c')) {
      const c = clamp(v, 16, 30);
      x.w = Math.round((x.w * acFactor(c)) / acFactor(x.c));
      x.c = c;
      row.querySelector('.ap-w').value = x.w;
    }
    changed('appl');
  });

  $('lcList').addEventListener('change', (e) => {
    const el = e.target;
    const row = el.closest('.ap-row');
    if (!row) return;
    const x = s.appl[row.dataset.id];
    if (el.matches('.ap-hp')) {
      x.hp = Number(el.value);
      x.w = Math.round(AC_W[BY_ID[row.dataset.id].ac][x.hp] * acFactor(x.c));
      changed('appl');
    }
    fillAppliances();
  });

  $('lcReset').addEventListener('click', () => {
    if (!confirm('Reset every appliance to its typical watts and turn them all off?')) return;
    s.appl = {};
    ensureAppliances();
    fillAppliances();
    changed('appl');
  });

  document.querySelectorAll('[data-k]').forEach((el) => {
    const k = el.dataset.k;
    el.value = s[k];
    el.addEventListener('input', () => {
      const v = parseFloat(el.value);
      if (!Number.isFinite(v)) return;
      s[k] = clamp(v, LIMITS[k][0], LIMITS[k][1]);
      document.querySelectorAll(`[data-k="${k}"]`).forEach((o) => { if (o !== el) o.value = s[k]; });
      changed(k);
    });
    el.addEventListener('change', () => { el.value = s[k]; });
  });

  document.querySelectorAll('.seg').forEach((seg) => {
    const k = seg.dataset.seg;
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b || s[k] === b.dataset.v) return;
      // Leaving a computed mode: start from the computed value so the flow doesn't jump.
      if (k === 'batMode' && s.batMode === 'auto') {
        s.bat = r2(Math.abs(flows().auto));
        syncInputs('bat');
      }
      if (k === 'loadMode' && s.loadMode === 'calc') {
        s.load = flows().load;
        syncInputs('load');
      }
      s[k] = b.dataset.v;
      changed(k);
    });
  });

  $('nav').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    s.view = b.dataset.nav === 'home' ? 'home' : 'panel';
    if (s.view === 'panel') s.tab = b.dataset.nav;
    changed('view');
    window.scrollTo(0, 0);
  });

  render();
  requestAnimationFrame(tick);
  setInterval(render, 30000);
})();
