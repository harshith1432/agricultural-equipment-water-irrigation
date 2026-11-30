/**
 * Instrument-grade SVG Visualizations (zero external CDN dependencies).
 * Includes interactive crosshair/hover readouts, accessible captions, and
 * clean empty states when collections contain zero records.
 */
import { el, clear, fmtNum, fmtInt, fmtLiters, emptyBox } from './dom.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = String(text);
  return node;
}

/**
 * Primary asymmetric Time-Series Chart on Command Overview.
 * Combines Water Delivery (L) + Spectral Scans across time buckets.
 */
export function renderOverviewTimeSeries(
  container,
  {
    waterSeries = [],
    scansSeries = [],
    eventsSeries = [],
    showScans = true,
    showEvents = true,
    waterLabel = 'Water delivered',
    scansLabel = 'Spectral scans',
    eventsLabel = 'App events',
    waterTooltipLabel = 'Water',
    scansTooltipLabel = 'Scans',
    eventsTooltipLabel = 'Events'
  } = {}
) {
  clear(container);

  const hasWater = waterSeries.some(d => Number(d.liters) > 0);
  const hasScans = showScans && scansSeries.some(d => Number(d.count) > 0);
  const hasEvents = showEvents && eventsSeries.some(d => Number(d.count) > 0);
  const bucketCount = Math.max(waterSeries.length, showScans ? scansSeries.length : 0, showEvents ? eventsSeries.length : 0);

  if (bucketCount === 0 || (!hasWater && !hasScans && !hasEvents)) {
    container.appendChild(
      emptyBox(
        'No activity recorded in this window',
        'Time-series bars and lines populate automatically as valve sessions, leaf scans, and app events arrive.'
      )
    );
    return;
  }

  const width = 760;
  const height = 280;
  const pad = { top: 20, right: 44, bottom: 34, left: 48 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const points = Array.from({ length: bucketCount }, (_, i) => ({
    label: waterSeries[i]?.label || scansSeries[i]?.label || eventsSeries[i]?.label || String(i + 1),
    liters: Number(waterSeries[i]?.liters) || 0,
    scans: Number(scansSeries[i]?.count) || 0,
    critical: Number(scansSeries[i]?.criticalCount) || 0,
    events: Number(eventsSeries[i]?.count) || 0
  }));

  const maxLiters = Math.max(10, ...points.map(p => p.liters));
  const maxCount = Math.max(4, ...points.map(p => Math.max(p.scans, p.events)));

  const figure = el('figure', { className: 'chart-figure' });
  const tooltip = el('div', { className: 'chart-tooltip mono', hidden: true });
  const svg = svgEl('svg', {
    className: 'chart-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': 'Water delivered in liters and spectral scan volume across the selected time window'
  });

  // Grid lines & left/right Y ticks
  for (let step = 0; step <= 4; step++) {
    const ratio = step / 4;
    const y = pad.top + plotH * (1 - ratio);
    svg.appendChild(svgEl('line', {
      class: 'chart-grid-line',
      x1: pad.left,
      y1: y,
      x2: pad.left + plotW,
      y2: y
    }));
    svg.appendChild(svgEl('text', {
      class: 'chart-axis-text',
      x: pad.left - 8,
      y: y + 4,
      'text-anchor': 'end'
    }, fmtInt(maxLiters * ratio)));

    svg.appendChild(svgEl('text', {
      class: 'chart-axis-text',
      x: pad.left + plotW + 8,
      y: y + 4,
      'text-anchor': 'start'
    }, fmtInt(maxCount * ratio)));
  }

  const stepX = points.length > 1 ? plotW / (points.length - 1) : plotW / 2;
  const barW = Math.max(6, Math.min(22, (plotW / Math.max(points.length, 1)) * 0.45));

  // Bars for Water Delivery (Liters)
  points.forEach((pt, idx) => {
    const cx = points.length === 1 ? pad.left + plotW / 2 : pad.left + idx * stepX;
    const barH = (pt.liters / maxLiters) * plotH;
    svg.appendChild(svgEl('rect', {
      x: cx - barW / 2,
      y: pad.top + plotH - barH,
      width: barW,
      height: Math.max(0, barH),
      rx: 2,
      fill: 'var(--accent-fill)',
      opacity: '0.28'
    }));
  });

  // Smooth polyline for Spectral Scans
  if (showScans) {
    const scanPathD = points.map((pt, idx) => {
      const cx = points.length === 1 ? pad.left + plotW / 2 : pad.left + idx * stepX;
      const cy = pad.top + plotH - (pt.scans / maxCount) * plotH;
      return `${idx === 0 ? 'M' : 'L'} ${cx.toFixed(1)} ${cy.toFixed(1)}`;
    }).join(' ');

    svg.appendChild(svgEl('path', {
      d: scanPathD,
      fill: 'none',
      stroke: 'var(--accent-ink)',
      'stroke-width': '2'
    }));
  }

  // Subtle dashed line for Events / Sessions
  if (showEvents) {
    const eventPathD = points.map((pt, idx) => {
      const cx = points.length === 1 ? pad.left + plotW / 2 : pad.left + idx * stepX;
      const cy = pad.top + plotH - (pt.events / maxCount) * plotH;
      return `${idx === 0 ? 'M' : 'L'} ${cx.toFixed(1)} ${cy.toFixed(1)}`;
    }).join(' ');

    svg.appendChild(svgEl('path', {
      d: eventPathD,
      fill: 'none',
      stroke: showScans ? 'var(--text-muted)' : 'var(--accent-ink)',
      'stroke-width': showScans ? '1.5' : '2',
      'stroke-dasharray': showScans ? '4 3' : undefined
    }));
  }

  // X-axis labels (throttled to <= 8 ticks)
  const labelStep = Math.max(1, Math.ceil(points.length / 8));
  points.forEach((pt, idx) => {
    if (idx % labelStep !== 0 && idx !== points.length - 1) return;
    const cx = points.length === 1 ? pad.left + plotW / 2 : pad.left + idx * stepX;
    svg.appendChild(svgEl('text', {
      class: 'chart-axis-text',
      x: cx,
      y: height - 8,
      'text-anchor': 'middle'
    }, pt.label));
  });

  // Hover crosshair + markers
  const crosshair = svgEl('line', {
    x1: 0,
    y1: pad.top,
    x2: 0,
    y2: pad.top + plotH,
    stroke: 'var(--text-muted)',
    'stroke-width': '1',
    'stroke-dasharray': '3 3',
    visibility: 'hidden'
  });
  const marker = svgEl('circle', {
    r: 4,
    fill: 'var(--accent-ink)',
    stroke: 'var(--bg-surface)',
    'stroke-width': '2',
    visibility: 'hidden'
  });
  svg.appendChild(crosshair);
  svg.appendChild(marker);

  const hitArea = svgEl('rect', {
    x: pad.left,
    y: pad.top,
    width: plotW,
    height: plotH,
    fill: 'transparent',
    style: 'cursor:crosshair;'
  });

  hitArea.addEventListener('pointermove', (ev) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const relX = ((ev.clientX - rect.left) / rect.width) * width;
    const rawIdx = points.length === 1 ? 0 : Math.round((relX - pad.left) / stepX);
    const idx = Math.max(0, Math.min(points.length - 1, rawIdx));
    const pt = points[idx];
    const cx = points.length === 1 ? pad.left + plotW / 2 : pad.left + idx * stepX;
    const activeVal = showScans ? pt.scans : pt.events;
    const cy = pad.top + plotH - (activeVal / maxCount) * plotH;

    crosshair.setAttribute('x1', cx);
    crosshair.setAttribute('x2', cx);
    crosshair.setAttribute('visibility', 'visible');
    marker.setAttribute('cx', cx);
    marker.setAttribute('cy', cy);
    marker.setAttribute('visibility', 'visible');

    const tipNodes = [
      el('div', { style: 'font-weight:600;margin-bottom:2px;' }, pt.label),
      el('div', null, `${waterTooltipLabel}: ${fmtLiters(pt.liters)}`)
    ];
    if (showScans) {
      tipNodes.push(el('div', null, `${scansTooltipLabel}: ${fmtInt(pt.scans)}${pt.critical ? ` (${pt.critical} critical)` : ''}`));
    }
    if (showEvents) {
      tipNodes.push(el('div', null, `${eventsTooltipLabel}: ${fmtInt(pt.events)}`));
    }
    tooltip.replaceChildren(...tipNodes);
    tooltip.hidden = false;
    const leftPct = Math.min(72, Math.max(6, (cx / width) * 100));
    tooltip.style.left = `${leftPct}%`;
    tooltip.style.top = '12px';
  });

  hitArea.addEventListener('pointerleave', () => {
    crosshair.setAttribute('visibility', 'hidden');
    marker.setAttribute('visibility', 'hidden');
    tooltip.hidden = true;
  });

  svg.appendChild(hitArea);
  figure.appendChild(svg);
  figure.appendChild(tooltip);

  const totalWater = points.reduce((acc, p) => acc + p.liters, 0);
  const totalScans = points.reduce((acc, p) => acc + p.scans, 0);
  const totalEvents = points.reduce((acc, p) => acc + p.events, 0);
  const legendItems = [
    el('span', { className: 'legend-item' },
      el('span', { className: 'legend-swatch', style: 'background:var(--accent-fill);height:8px;opacity:0.45;' }),
      `${waterLabel} (${fmtLiters(totalWater)})`
    )
  ];
  if (showScans) {
    legendItems.push(el('span', { className: 'legend-item' },
      el('span', { className: 'legend-swatch', style: 'background:var(--accent-ink);' }),
      `${scansLabel} (${fmtInt(totalScans)})`
    ));
  }
  if (showEvents) {
    legendItems.push(el('span', { className: 'legend-item' },
      el('span', { className: 'legend-swatch', style: `background:${showScans ? 'var(--text-muted)' : 'var(--accent-ink)'};` }),
      `${eventsLabel} (${fmtInt(totalEvents)})`
    ));
  }
  figure.appendChild(el('figcaption', { className: 'chart-legend' }, ...legendItems));

  container.appendChild(figure);
}

/**
 * 76-band VIS-NIR reflectance SVG curve (350-1100nm) + 18-channel AS7265x breakdown.
 */
export function renderSpectrumVisualizer(container, { reflectance76 = [], raw18Ch = [] } = {}) {
  clear(container);

  if (!Array.isArray(reflectance76) || reflectance76.length === 0) {
    container.appendChild(emptyBox('No 76-band reflectance array stored', 'This scan only recorded summary indices without raw curve points.'));
  } else {
    const width = 520;
    const height = 220;
    const pad = { top: 18, right: 16, bottom: 32, left: 42 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;

    const bands = reflectance76.map((val, idx) => ({
      nm: 350 + idx * 10,
      r: Math.max(0, Math.min(1, Number(val) || 0))
    }));

    const figure = el('figure', { className: 'chart-figure' });
    const tooltip = el('div', { className: 'chart-tooltip mono', hidden: true });
    const svg = svgEl('svg', {
      className: 'chart-svg',
      viewBox: `0 0 ${width} ${height}`,
      role: 'img',
      'aria-label': '76-band VIS-NIR leaf reflectance spectrum from 350nm to 1100nm'
    });

    // Red-edge & Water absorption subtle reference markers
    const markers = [
      { nm: 680, label: '680nm Chl-a' },
      { nm: 730, label: '730nm Edge' },
      { nm: 970, label: '970nm H2O' }
    ];
    for (const m of markers) {
      const mx = pad.left + ((m.nm - 350) / 750) * plotW;
      svg.appendChild(svgEl('line', {
        x1: mx, y1: pad.top, x2: mx, y2: pad.top + plotH,
        stroke: 'var(--hairline-strong)', 'stroke-dasharray': '3 3'
      }));
      svg.appendChild(svgEl('text', {
        class: 'chart-axis-text', x: mx + 3, y: pad.top + 10, 'font-size': '9'
      }, m.label));
    }

    for (let s = 0; s <= 4; s++) {
      const rVal = s * 0.25;
      const y = pad.top + plotH * (1 - rVal);
      svg.appendChild(svgEl('line', { class: 'chart-grid-line', x1: pad.left, y1: y, x2: pad.left + plotW, y2: y }));
      svg.appendChild(svgEl('text', { class: 'chart-axis-text', x: pad.left - 6, y: y + 4, 'text-anchor': 'end' }, `${Math.round(rVal * 100)}%`));
    }

    const pts = bands.map((b, i) => {
      const x = pad.left + (i / Math.max(1, bands.length - 1)) * plotW;
      const y = pad.top + plotH * (1 - b.r);
      return [x, y];
    });
    const dLine = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
    const dArea = `${dLine} L ${pts[pts.length - 1][0].toFixed(1)} ${pad.top + plotH} L ${pts[0][0].toFixed(1)} ${pad.top + plotH} Z`;

    svg.appendChild(svgEl('path', { d: dArea, fill: 'var(--accent-fill)', opacity: '0.16' }));
    svg.appendChild(svgEl('path', { d: dLine, fill: 'none', stroke: 'var(--accent-ink)', 'stroke-width': '2' }));

    [350, 500, 680, 800, 970, 1100].forEach((nm) => {
      const x = pad.left + ((nm - 350) / 750) * plotW;
      svg.appendChild(svgEl('text', { class: 'chart-axis-text', x, y: height - 8, 'text-anchor': 'middle' }, `${nm}nm`));
    });

    const dot = svgEl('circle', { r: 4, fill: 'var(--accent-ink)', stroke: 'var(--bg-surface)', 'stroke-width': '2', visibility: 'hidden' });
    svg.appendChild(dot);

    const hit = svgEl('rect', { x: pad.left, y: pad.top, width: plotW, height: plotH, fill: 'transparent', style: 'cursor:crosshair;' });
    hit.addEventListener('pointermove', (ev) => {
      const rect = svg.getBoundingClientRect();
      if (!rect.width) return;
      const relX = ((ev.clientX - rect.left) / rect.width) * width;
      const ratio = Math.max(0, Math.min(1, (relX - pad.left) / plotW));
      const idx = Math.round(ratio * (bands.length - 1));
      const b = bands[idx];
      const [px, py] = pts[idx];
      dot.setAttribute('cx', px);
      dot.setAttribute('cy', py);
      dot.setAttribute('visibility', 'visible');
      tooltip.textContent = `${b.nm} nm — ${(b.r * 100).toFixed(1)}% reflectance`;
      tooltip.hidden = false;
      tooltip.style.left = `${Math.min(62, Math.max(8, (px / width) * 100))}%`;
      tooltip.style.top = '8px';
    });
    hit.addEventListener('pointerleave', () => {
      dot.setAttribute('visibility', 'hidden');
      tooltip.hidden = true;
    });
    svg.appendChild(hit);

    figure.appendChild(svg);
    figure.appendChild(tooltip);
    figure.appendChild(el('figcaption', { className: 'mono-meta' }, `76 interpolated optical bands (${bands[0].nm}–${bands[bands.length - 1].nm} nm)`));
    container.appendChild(figure);
  }

  if (Array.isArray(raw18Ch) && raw18Ch.length > 0) {
    const chLabels = [
      '610', '680', '730', '760', '810', '860',
      '560', '585', '645', '705', '900', '940',
      '410', '435', '460', '485', '510', '535'
    ];
    const maxCh = Math.max(1, ...raw18Ch.map(n => Number(n) || 0));
    const width = 520;
    const height = 130;
    const pad = { top: 14, right: 12, bottom: 26, left: 12 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;
    const slotW = plotW / raw18Ch.length;

    const svg18 = svgEl('svg', {
      className: 'chart-svg',
      viewBox: `0 0 ${width} ${height}`,
      role: 'img',
      'aria-label': '18-channel AS7265x raw optical detector counts'
    });

    raw18Ch.forEach((val, idx) => {
      const v = Math.max(0, Number(val) || 0);
      const h = (v / maxCh) * plotH;
      const x = pad.left + idx * slotW + 2;
      const w = Math.max(4, slotW - 4);
      svg18.appendChild(svgEl('rect', {
        x, y: pad.top + plotH - h, width: w, height: h, rx: 2,
        fill: idx < 6 ? 'var(--accent-fill)' : 'var(--text-secondary)',
        opacity: idx < 6 ? '0.85' : '0.45'
      }));
      if (idx % 2 === 0) {
        svg18.appendChild(svgEl('text', {
          class: 'chart-axis-text', x: x + w / 2, y: height - 6, 'text-anchor': 'middle', 'font-size': '9'
        }, chLabels[idx] || String(idx)));
      }
    });

    container.appendChild(el('figure', { className: 'chart-figure', style: 'margin-top:16px;' },
      svg18,
      el('figcaption', { className: 'mono-meta' }, '18-channel AS7265x Triad raw detector counts (410–940 nm)')
    ));
  }
}

/**
 * Device telemetry RSSI & Battery mV chart inside the Device Inspector Drawer.
 */
export function renderDeviceTelemetryChart(container, telemetry = []) {
  clear(container);
  if (!telemetry.length) {
    container.appendChild(emptyBox('No telemetry history yet', 'Heartbeats appear here as the ESP32 controller polls and acknowledges commands.'));
    return;
  }

  const ordered = [...telemetry].reverse();
  const width = 500;
  const height = 180;
  const pad = { top: 16, right: 44, bottom: 26, left: 42 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const rssiValues = ordered.map(t => (t.rssiDbm !== null && t.rssiDbm !== undefined ? Number(t.rssiDbm) : null)).filter(v => Number.isFinite(v));
  const minRssi = rssiValues.length ? Math.min(-110, ...rssiValues) : -110;
  const maxRssi = rssiValues.length ? Math.max(-40, ...rssiValues) : -40;
  const battValues = ordered.map(t => (t.batteryMv !== null && t.batteryMv !== undefined ? Number(t.batteryMv) : null)).filter(v => Number.isFinite(v) && v > 0);
  const maxBatt = battValues.length ? Math.max(4200, ...battValues) : 4200;
  const minBatt = battValues.length ? Math.min(3000, ...battValues) : 3000;

  if (!rssiValues.length && !battValues.length) {
    container.appendChild(emptyBox('No RSSI or battery readings recorded', 'Heartbeats appeared without signal strength or battery voltage fields.'));
    return;
  }

  const svg = svgEl('svg', {
    className: 'chart-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': 'Device Wi-Fi RSSI in dBm and battery voltage in millivolts'
  });

  for (let s = 0; s <= 3; s++) {
    const y = pad.top + (plotH * s) / 3;
    svg.appendChild(svgEl('line', { class: 'chart-grid-line', x1: pad.left, y1: y, x2: pad.left + plotW, y2: y }));
  }

  const stepX = ordered.length > 1 ? plotW / (ordered.length - 1) : plotW / 2;

  if (rssiValues.length) {
    let rssiPath = '';
    ordered.forEach((t, i) => {
      if (t.rssiDbm === null || t.rssiDbm === undefined || !Number.isFinite(Number(t.rssiDbm))) return;
      const x = ordered.length === 1 ? pad.left + plotW / 2 : pad.left + i * stepX;
      const norm = (Number(t.rssiDbm) - minRssi) / Math.max(1, maxRssi - minRssi);
      const y = pad.top + plotH * (1 - Math.max(0, Math.min(1, norm)));
      rssiPath += `${rssiPath ? ' L' : 'M'} ${x.toFixed(1)} ${y.toFixed(1)}`;
    });
    if (rssiPath) {
      svg.appendChild(svgEl('path', { d: rssiPath, fill: 'none', stroke: 'var(--accent-ink)', 'stroke-width': '2' }));
    }
  }

  if (battValues.length) {
    let battPath = '';
    ordered.forEach((t, i) => {
      if (t.batteryMv === null || t.batteryMv === undefined || !Number.isFinite(Number(t.batteryMv)) || Number(t.batteryMv) <= 0) return;
      const x = ordered.length === 1 ? pad.left + plotW / 2 : pad.left + i * stepX;
      const norm = (Number(t.batteryMv) - minBatt) / Math.max(1, maxBatt - minBatt);
      const y = pad.top + plotH * (1 - Math.max(0, Math.min(1, norm)));
      battPath += `${battPath ? ' L' : 'M'} ${x.toFixed(1)} ${y.toFixed(1)}`;
    });
    if (battPath) {
      svg.appendChild(svgEl('path', { d: battPath, fill: 'none', stroke: 'var(--warn)', 'stroke-width': '1.5', 'stroke-dasharray': '4 3' }));
    }
  }

  svg.appendChild(svgEl('text', { class: 'chart-axis-text', x: pad.left - 6, y: pad.top + 8, 'text-anchor': 'end' }, `${maxRssi} dBm`));
  svg.appendChild(svgEl('text', { class: 'chart-axis-text', x: pad.left - 6, y: pad.top + plotH, 'text-anchor': 'end' }, `${minRssi} dBm`));
  svg.appendChild(svgEl('text', { className: 'chart-axis-text', x: pad.left + plotW + 6, y: pad.top + 8 }, `${maxBatt} mV`));
  svg.appendChild(svgEl('text', { className: 'chart-axis-text', x: pad.left + plotW + 6, y: pad.top + plotH }, `${minBatt} mV`));

  container.appendChild(el('figure', { className: 'chart-figure' },
    svg,
    el('figcaption', { className: 'chart-legend' },
      el('span', { className: 'legend-item' },
        el('span', { className: 'legend-swatch', style: 'background:var(--accent-ink);' }),
        'RSSI (dBm)'
      ),
      el('span', { className: 'legend-item' },
        el('span', { className: 'legend-swatch', style: 'background:var(--warn);' }),
        'Battery (mV)'
      )
    )
  ));
}

/**
 * Ranked horizontal bar distribution (for Water by Farm, Firmware Versions, App Events).
 */
export function renderHorizontalBars(container, items = [], { emptyTitle = 'No data', emptyDesc = '', formatValue = fmtInt } = {}) {
  clear(container);
  if (!items || items.length === 0) {
    container.appendChild(emptyBox(emptyTitle, emptyDesc));
    return;
  }

  const maxVal = Math.max(1, ...items.map(i => Number(i.value) || 0));
  const list = el('div', { className: 'bar-dist-list' });
  items.forEach((item, idx) => {
    const pct = Math.max(0, Math.min(100, ((Number(item.value) || 0) / maxVal) * 100));
    list.appendChild(el('div', { className: 'bar-dist-row' },
      el('div', { className: 'bar-dist-meta' },
        el('span', null, item.label),
        el('span', { className: 'mono' }, formatValue(item.value))
      ),
      el('div', { className: 'meter-track' },
        el('div', {
          className: 'meter-fill',
          style: `width:${pct.toFixed(1)}%;background:${idx === 0 ? 'var(--accent-fill)' : 'var(--text-muted)'};`
        })
      )
    ));
  });
  container.appendChild(list);
}
