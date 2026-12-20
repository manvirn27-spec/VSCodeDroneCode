'use strict';

const BAUD_RATE = 115200;
// One packet line from printTelemetry() in LoRaLink.h plus the receiver's link stats:
// "seq=12 uptime=3.4s armed=1 throttle=1500us roll=1.2 ... alt=1.23m | RSSI=-50.0dBm SNR=9.5dB lost=0"
// Names are read from the line, so new TELEMETRY_FIELDS are listed, recorded and
// charted without changes here. Missing values are printed as "nan" with no unit.
const FIELD_PATTERN = /([A-Za-z]\w*)=(-?\d+(?:\.\d+)?|nan|inf|ovf)([^\s|]*)/g;
// Roll and pitch are printed without a unit.
const UNIT_OVERRIDES = { roll: '°', pitch: '°' };
// Fields shown elsewhere that would make poor charts.
const AUTO_CHART_EXCLUDE = new Set(['seq', 'uptime', 'armed', 'lost']);
const AUTO_CHART_COLORS = ['#4cc9f0', '#f72585', '#b5e48c', '#f8961e', '#90e0ef', '#c77dff', '#ffd166'];

const STALE_MS = 1000;
// Packets arrive every few tens of ms; a longer silence breaks the chart line.
const GAP_MS = 500;
const HISTORY_MS = 125_000;
const RATE_WINDOW_MS = 3000;
const LOSS_WINDOW_MS = 10_000;
const LOG_LIMIT = 200;
const THROTTLE_MIN_US = 1000;
const THROTTLE_MAX_US = 2000;

const COLORS = {
  roll: '#4cc9f0',
  pitch: '#f72585',
  yaw: '#b5e48c',
  setpoint: '#f8961e',
  alt: '#90e0ef',
  rssi: '#80ed99',
  snr: '#ffd166',
};

const CHARTS = {
  angles: {
    series: [
      { key: 'roll', label: 'Roll', color: COLORS.roll, decimals: 1 },
      { key: 'pitch', label: 'Pitch', color: COLORS.pitch, decimals: 1 },
    ],
    minSpan: 20,
    includeZero: true,
  },
  altitude: {
    series: [{ key: 'alt', label: 'Altitude', color: COLORS.alt, decimals: 2, fill: true }],
    minSpan: 1,
  },
  rollRate: {
    series: [
      { key: 'rollRate', label: 'Actual', color: COLORS.roll, decimals: 1 },
      { key: 'rollSet', label: 'Setpoint', color: COLORS.setpoint, decimals: 1, dashed: true },
    ],
    minSpan: 40,
    includeZero: true,
  },
  pitchRate: {
    series: [
      { key: 'pitchRate', label: 'Actual', color: COLORS.pitch, decimals: 1 },
      { key: 'pitchSet', label: 'Setpoint', color: COLORS.setpoint, decimals: 1, dashed: true },
    ],
    minSpan: 40,
    includeZero: true,
  },
  yawRate: {
    series: [
      { key: 'yawRate', label: 'Actual', color: COLORS.yaw, decimals: 1 },
      { key: 'yawSet', label: 'Setpoint', color: COLORS.setpoint, decimals: 1, dashed: true },
    ],
    minSpan: 40,
    includeZero: true,
  },
  pid: {
    series: [
      { key: 'rollOut', label: 'Roll', color: COLORS.roll, decimals: 0 },
      { key: 'pitchOut', label: 'Pitch', color: COLORS.pitch, decimals: 0 },
      { key: 'yawOut', label: 'Yaw', color: COLORS.yaw, decimals: 0 },
    ],
    minSpan: 20,
    includeZero: true,
  },
  rssi: {
    series: [{ key: 'RSSI', label: 'RSSI', color: COLORS.rssi, decimals: 1, fill: true }],
    minSpan: 10,
  },
  snr: {
    series: [{ key: 'SNR', label: 'SNR', color: COLORS.snr, decimals: 1, fill: true }],
    minSpan: 5,
  },
};

const state = {
  source: 'none', // 'none' | 'serial' | 'demo'
  history: [], // { time, fields } in arrival order
  latest: null, // newest sample plus the raw strings and line it came from
  fieldOrder: [],
  units: {},
  lastPacketAt: 0,
  crcErrors: 0,
  altMin: Infinity,
  altMax: -Infinity,
  signalLost: false,
  paused: false,
  pausedAt: 0,
  windowMs: 30000,
  recording: null,
};

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Parsing

function parseTelemetryLine(line) {
  if (!line.startsWith('seq=')) {
    return null;
  }
  const fields = {};
  const raw = {};
  const units = {};
  for (const [, key, value, unit] of line.matchAll(FIELD_PATTERN)) {
    fields[key] = Number.parseFloat(value);
    raw[key] = value;
    units[key] = unit;
  }
  return { fields, raw, units };
}

function handleLine(line) {
  const packet = parseTelemetryLine(line);
  if (!packet) {
    if (line.trim()) {
      logReceiverMessage(line.trim());
    }
    return;
  }

  const time = performance.now();
  for (const [key, value] of Object.entries(packet.fields)) {
    if (!(key in state.units)) {
      state.fieldOrder.push(key);
    }
    if (!state.units[key]) {
      state.units[key] = UNIT_OVERRIDES[key] ?? packet.units[key];
    }
    // Waits for a real value, which carries the unit and decimals.
    if (!chartedKeys.has(key) && !AUTO_CHART_EXCLUDE.has(key) && Number.isFinite(value)) {
      addAutoChart(key, packet.raw[key]);
    }
  }

  const sample = { time, fields: packet.fields };
  state.history.push(sample);
  trimHistory();
  state.latest = { ...sample, raw: packet.raw, line };
  state.lastPacketAt = time;

  const alt = packet.fields.alt;
  if (Number.isFinite(alt)) {
    state.altMin = Math.min(state.altMin, alt);
    state.altMax = Math.max(state.altMax, alt);
  }
  if (state.signalLost) {
    state.signalLost = false;
    log('ok', 'Packets resumed');
  }
  if (state.recording) {
    state.recording.push({ wallTime: new Date(), raw: packet.raw });
  }
}

function trimHistory() {
  const now = state.paused ? state.pausedAt : performance.now();
  const cutoff = now - HISTORY_MS;
  let drop = 0;
  while (drop < state.history.length && state.history[drop].time < cutoff) {
    drop++;
  }
  if (drop > 0) {
    state.history.splice(0, drop);
  }
}

function logReceiverMessage(text) {
  if (/CRC/i.test(text)) {
    state.crcErrors++;
  }
  let level = 'info';
  if (/^Dropped/i.test(text)) {
    level = 'warn';
  } else if (/fail|error/i.test(text)) {
    level = 'error';
  } else if (/ready/i.test(text)) {
    level = 'ok';
  }
  log(level, text);
}

// ---------------------------------------------------------------------------
// Serial

const serial = {
  port: null,
  reader: null,
  readDone: null,
};

async function connectSerial() {
  if (!('serial' in navigator)) {
    showBanner('This browser has no Web Serial support. Use Chrome, Edge or Helium.');
    return;
  }
  let port;
  try {
    port = await navigator.serial.requestPort();
  } catch {
    return; // chooser dismissed
  }
  try {
    await port.open({ baudRate: BAUD_RATE, bufferSize: 16384 });
  } catch (error) {
    showBanner(`Could not open the serial port (${error.message}). Close anything else using it, such as the PlatformIO serial monitor, then try again.`);
    return;
  }
  // Matches monitor_dtr = 0 and monitor_rts = 0 in platformio.ini: the DX-LR30's
  // CH340C drives NRST and BOOT0 from these lines.
  try {
    await port.setSignals({ dataTerminalReady: false, requestToSend: false });
  } catch {
    // Not every adapter supports control lines.
  }

  stopDemo();
  hideBanner();
  resetData();
  serial.port = port;
  state.source = 'serial';
  log('ok', `Connected at ${BAUD_RATE} baud`);
  updateControls();
  serial.readDone = readSerial(port);
}

async function readSerial(port) {
  const decoder = new TextDecoderStream();
  const pipeDone = port.readable.pipeTo(decoder.writable).catch(() => {});
  const reader = decoder.readable.getReader();
  serial.reader = reader;

  let buffer = '';
  // The first line is usually cut off, because we joined the stream mid-line.
  let discardLine = true;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += value;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (!discardLine) {
          handleLine(line);
        }
        discardLine = false;
      }
      if (buffer.length > 4096) {
        buffer = '';
        discardLine = true;
      }
    }
  } catch (error) {
    log('error', `Serial read failed: ${error.message}`);
  } finally {
    reader.releaseLock();
    await pipeDone;
    await port.close().catch(() => {});
    if (serial.port === port) {
      serial.port = null;
      serial.reader = null;
      state.source = 'none';
      log('info', 'Disconnected');
      updateControls();
    }
  }
}

async function disconnectSerial() {
  if (!serial.reader) {
    return;
  }
  await serial.reader.cancel().catch(() => {});
  await serial.readDone;
}

// ---------------------------------------------------------------------------
// Demo data, generated in the receiver's exact output format

const demo = { timer: null };

function startDemo() {
  resetData();
  state.source = 'demo';
  log('info', 'Demo started: generated data, not from the receiver');
  updateControls();

  const startedAt = performance.now();
  const dt = 0.04;
  const noise = (amplitude) => (Math.random() * 2 - 1) * amplitude;
  const sim = { seq: 0, lost: 0, roll: 0, pitch: 0, rollRate: 0, pitchRate: 0, yawRate: 0, alt: 0 };

  handleLine('LoRa receiver ready');
  demo.timer = setInterval(() => {
    const t = (performance.now() - startedAt) / 1000;
    const armed = t % 45 > 4 ? 1 : 0;

    const rollSet = armed ? 45 * Math.sin(t * 0.9) * (Math.sin(t * 0.13) > 0 ? 1 : 0.25) : 0;
    const pitchSet = armed ? 30 * Math.sin(t * 0.55 + 1) : 0;
    const yawSet = armed ? 60 * Math.sign(Math.sin(t * 0.3)) : 0;
    sim.rollRate += (rollSet - sim.rollRate) * 0.3 + noise(3);
    sim.pitchRate += (pitchSet - sim.pitchRate) * 0.3 + noise(3);
    sim.yawRate += (yawSet - sim.yawRate) * 0.2 + noise(2);
    sim.roll = sim.roll * 0.99 + sim.rollRate * dt;
    sim.pitch = sim.pitch * 0.99 + sim.pitchRate * dt;
    const altTarget = armed ? 2 + 1.2 * Math.sin(t * 0.2) : 0;
    sim.alt += (altTarget - sim.alt) * 0.05;

    const clampOut = (v) => Math.round(Math.max(-400, Math.min(400, v)));
    const throttle = armed ? 1380 + 160 * Math.sin(t * 0.2 + 0.4) + noise(8) : 1000;
    const rssi = -78 + 14 * Math.sin(t * 0.07) + noise(2);
    const snr = Math.min(12, 8 + 4 * Math.sin(t * 0.07) + noise(1));

    sim.seq = (sim.seq + 1) & 0xffff;
    const lossChance = rssi < -88 ? 0.12 : 0.02;
    if (Math.random() < lossChance) {
      sim.lost++;
      return;
    }
    if (Math.random() < 0.003) {
      handleLine('Dropped packet: CRC error');
      return;
    }

    handleLine([
      `seq=${sim.seq}`,
      `uptime=${t.toFixed(1)}s`,
      `armed=${armed}`,
      `throttle=${Math.round(throttle)}us`,
      `roll=${sim.roll.toFixed(1)}`,
      `pitch=${sim.pitch.toFixed(1)}`,
      `rollRate=${sim.rollRate.toFixed(1)}dps`,
      `pitchRate=${sim.pitchRate.toFixed(1)}dps`,
      `yawRate=${sim.yawRate.toFixed(1)}dps`,
      `rollSet=${rollSet.toFixed(1)}dps`,
      `pitchSet=${pitchSet.toFixed(1)}dps`,
      `yawSet=${yawSet.toFixed(1)}dps`,
      `rollOut=${clampOut((rollSet - sim.rollRate) * 4 + noise(5))}`,
      `pitchOut=${clampOut((pitchSet - sim.pitchRate) * 4 + noise(5))}`,
      `yawOut=${clampOut((yawSet - sim.yawRate) * 3 + noise(5))}`,
      `alt=${(sim.alt + noise(0.04)).toFixed(2)}m`,
      '|',
      `RSSI=${rssi.toFixed(1)}dBm`,
      `SNR=${snr.toFixed(1)}dB`,
      `lost=${sim.lost}`,
    ].join(' '));
  }, dt * 1000);
}

function stopDemo() {
  if (!demo.timer) {
    return;
  }
  clearInterval(demo.timer);
  demo.timer = null;
  state.source = 'none';
  log('info', 'Demo stopped');
  updateControls();
}

// ---------------------------------------------------------------------------
// Charts

function fitCanvas(canvas) {
  const ratio = window.devicePixelRatio || 1;
  const { width, height } = canvas.getBoundingClientRect();
  const pixelWidth = Math.round(width * ratio);
  const pixelHeight = Math.round(height * ratio);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  return { ctx, width, height };
}

function niceTicks(lo, hi, count) {
  const raw = (hi - lo) / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const normalized = raw / magnitude;
  const step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10) * magnitude;
  const min = Math.floor(lo / step) * step;
  const max = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let v = min; v <= max + step / 2; v += step) {
    ticks.push(Math.abs(v) < step / 1e6 ? 0 : v);
  }
  return { min, max, step, ticks };
}

function decimalsFor(step) {
  return Math.max(0, Math.min(3, -Math.floor(Math.log10(step) + 1e-9)));
}

// Index of the first sample at or after `time`.
function lowerBound(samples, time) {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].time < time) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function formatValue(value, decimals) {
  return Number.isFinite(value) ? value.toFixed(decimals) : '—';
}

class TimeChart {
  constructor(card, config) {
    this.card = card;
    this.canvas = card.querySelector('canvas');
    this.config = config;
    this.hoverX = null;
    this.legendValues = [];

    const legend = card.querySelector('.legend');
    for (const series of config.series) {
      const item = document.createElement('span');
      item.className = 'legend-item';
      const swatch = document.createElement('span');
      swatch.className = series.dashed ? 'swatch dashed' : 'swatch';
      swatch.style.background = series.color;
      swatch.style.setProperty('--swatch-color', series.color);
      const value = document.createElement('b');
      value.className = 'num';
      value.textContent = '—';
      item.append(swatch, series.label, value);
      legend.append(item);
      this.legendValues.push(value);
    }

    this.canvas.addEventListener('mousemove', (event) => {
      this.hoverX = event.offsetX;
    });
    this.canvas.addEventListener('mouseleave', () => {
      this.hoverX = null;
    });
  }

  updateLegend(fields) {
    this.config.series.forEach((series, i) => {
      this.legendValues[i].textContent = formatValue(fields?.[series.key], series.decimals);
    });
  }

  draw(samples, now, windowMs) {
    const { ctx, width, height } = fitCanvas(this.canvas);
    ctx.clearRect(0, 0, width, height);
    if (width === 0 || height === 0) {
      return;
    }

    const pad = { left: 46, right: 10, top: 8, bottom: 20 };
    const plotWidth = width - pad.left - pad.right;
    const plotHeight = height - pad.top - pad.bottom;
    const start = now - windowMs;
    // One sample before the window, so lines run into the left edge.
    const first = Math.max(0, lowerBound(samples, start) - 1);
    const last = lowerBound(samples, now + 1);
    const { series, minSpan = 1, includeZero = false } = this.config;

    let lo = Infinity;
    let hi = -Infinity;
    for (let i = first; i < last; i++) {
      for (const s of series) {
        const v = samples[i].fields[s.key];
        if (Number.isFinite(v)) {
          lo = Math.min(lo, v);
          hi = Math.max(hi, v);
        }
      }
    }
    if (!Number.isFinite(lo)) {
      lo = -minSpan / 2;
      hi = minSpan / 2;
    }
    if (includeZero) {
      lo = Math.min(lo, 0);
      hi = Math.max(hi, 0);
    }
    if (hi - lo < minSpan) {
      const mid = (hi + lo) / 2;
      lo = mid - minSpan / 2;
      hi = mid + minSpan / 2;
    }
    const axis = niceTicks(lo, hi, Math.max(2, Math.floor(plotHeight / 34)));
    const toX = (time) => pad.left + ((time - start) / windowMs) * plotWidth;
    const toY = (v) => pad.top + (1 - (v - axis.min) / (axis.max - axis.min)) * plotHeight;

    // Grid and axis labels
    ctx.font = '11px ui-monospace, "SF Mono", Menlo, monospace';
    ctx.lineWidth = 1;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    const tickDecimals = decimalsFor(axis.step);
    for (const v of axis.ticks) {
      const y = Math.round(toY(v)) + 0.5;
      ctx.strokeStyle = v === 0 ? '#2c3750' : '#1a2233';
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(width - pad.right, y);
      ctx.stroke();
      ctx.fillStyle = '#5f6b85';
      ctx.fillText(v.toFixed(tickDecimals), pad.left - 6, y);
    }
    const secondSteps = [1, 2, 5, 10, 15, 30, 60];
    const windowSeconds = windowMs / 1000;
    const secondStep = secondSteps.find((s) => windowSeconds / s <= Math.max(2, plotWidth / 70)) ?? 60;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let s = 0; s <= windowSeconds; s += secondStep) {
      const x = Math.round(toX(now - s * 1000)) + 0.5;
      ctx.strokeStyle = '#161d2d';
      ctx.beginPath();
      ctx.moveTo(x, pad.top);
      ctx.lineTo(x, pad.top + plotHeight);
      ctx.stroke();
      ctx.fillStyle = '#5f6b85';
      ctx.fillText(s === 0 ? 'now' : `-${s}s`, Math.min(x, width - pad.right - 12), pad.top + plotHeight + 5);
    }

    // Series
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, pad.top, plotWidth, plotHeight);
    ctx.clip();
    ctx.lineJoin = 'round';
    for (const s of series) {
      const segments = [];
      let segment = null;
      let previousTime = -Infinity;
      for (let i = first; i < last; i++) {
        const sample = samples[i];
        const v = sample.fields[s.key];
        if (!Number.isFinite(v) || sample.time - previousTime > GAP_MS) {
          segment = null;
        }
        if (Number.isFinite(v)) {
          if (!segment) {
            segment = [];
            segments.push(segment);
          }
          segment.push([toX(sample.time), toY(v)]);
        }
        previousTime = sample.time;
      }

      if (s.fill) {
        const baseline = pad.top + plotHeight;
        const gradient = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotHeight);
        gradient.addColorStop(0, `${s.color}40`);
        gradient.addColorStop(1, `${s.color}00`);
        ctx.fillStyle = gradient;
        for (const points of segments) {
          ctx.beginPath();
          ctx.moveTo(points[0][0], baseline);
          for (const [x, y] of points) {
            ctx.lineTo(x, y);
          }
          ctx.lineTo(points[points.length - 1][0], baseline);
          ctx.closePath();
          ctx.fill();
        }
      }

      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.dashed ? 1.5 : 1.75;
      ctx.setLineDash(s.dashed ? [5, 4] : []);
      for (const points of segments) {
        ctx.beginPath();
        points.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
        ctx.stroke();
      }
    }
    ctx.setLineDash([]);
    ctx.restore();

    this.drawHover(ctx, samples, first, last, { start, now, windowMs, pad, plotWidth, plotHeight, width, toX, toY });
  }

  drawHover(ctx, samples, first, last, view) {
    const { pad, plotWidth, plotHeight, width, toX, toY } = view;
    if (this.hoverX === null || this.hoverX < pad.left || this.hoverX > pad.left + plotWidth || last <= first) {
      return;
    }
    const time = view.start + ((this.hoverX - pad.left) / plotWidth) * view.windowMs;
    let index = lowerBound(samples, time);
    if (index >= last || (index > first && time - samples[index - 1].time < samples[index].time - time)) {
      index--;
    }
    index = Math.max(first, Math.min(last - 1, index));
    const sample = samples[index];
    const x = toX(sample.time);
    if (x < pad.left || x > pad.left + plotWidth) {
      return;
    }

    ctx.strokeStyle = '#3a4766';
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, pad.top);
    ctx.lineTo(Math.round(x) + 0.5, pad.top + plotHeight);
    ctx.stroke();

    const rows = [`${((sample.time - view.now) / 1000).toFixed(2)} s`];
    for (const s of this.config.series) {
      const v = sample.fields[s.key];
      if (Number.isFinite(v)) {
        ctx.fillStyle = s.color;
        ctx.beginPath();
        ctx.arc(x, toY(v), 3, 0, Math.PI * 2);
        ctx.fill();
      }
      rows.push(`${s.label}: ${formatValue(v, s.decimals)}`);
    }

    ctx.font = '11px ui-monospace, "SF Mono", Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const boxWidth = Math.max(...rows.map((row) => ctx.measureText(row).width)) + 16;
    const boxHeight = rows.length * 15 + 8;
    const boxX = x + 10 + boxWidth > width - pad.right ? x - 10 - boxWidth : x + 10;
    ctx.fillStyle = 'rgba(8, 12, 20, 0.92)';
    ctx.strokeStyle = '#2a3550';
    ctx.beginPath();
    ctx.roundRect(boxX, pad.top + 4, boxWidth, boxHeight, 6);
    ctx.fill();
    ctx.stroke();
    rows.forEach((row, i) => {
      ctx.fillStyle = i === 0 ? '#7f8aa3' : this.config.series[i - 1].color;
      ctx.fillText(row, boxX + 8, pad.top + 9 + i * 15);
    });
  }
}

// ---------------------------------------------------------------------------
// Attitude indicator

function drawAttitude(canvas, roll, pitch, message) {
  const { ctx, width, height } = fitCanvas(canvas);
  ctx.clearRect(0, 0, width, height);
  const radius = Math.min(width, height) / 2 - 8;
  if (radius <= 0) {
    return;
  }
  const cx = width / 2;
  const cy = height / 2;
  const deg = Math.PI / 180;
  const pixelsPerDegree = radius / 40;
  const hasData = Number.isFinite(roll) && Number.isFinite(pitch);
  roll = hasData ? roll : 0;
  pitch = hasData ? pitch : 0;

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.clip();
  ctx.translate(cx, cy);
  ctx.rotate(-roll * deg);

  // Sky, ground and pitch ladder move with pitch
  ctx.save();
  ctx.translate(0, pitch * pixelsPerDegree);
  const size = radius * 4;
  const sky = ctx.createLinearGradient(0, -size / 2, 0, 0);
  sky.addColorStop(0, '#0b3d6b');
  sky.addColorStop(1, '#2a7fc0');
  ctx.fillStyle = sky;
  ctx.fillRect(-size, -size, size * 2, size);
  const ground = ctx.createLinearGradient(0, 0, 0, size / 2);
  ground.addColorStop(0, '#7a4a22');
  ground.addColorStop(1, '#3b230f');
  ctx.fillStyle = ground;
  ctx.fillRect(-size, 0, size * 2, size);

  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(-size, 0);
  ctx.lineTo(size, 0);
  ctx.stroke();

  ctx.lineWidth = 1.5;
  ctx.fillStyle = '#ffffff';
  ctx.font = `${Math.max(10, radius / 14)}px ui-monospace, Menlo, monospace`;
  ctx.textBaseline = 'middle';
  for (let d = -80; d <= 80; d += 5) {
    if (d === 0) {
      continue;
    }
    const y = -d * pixelsPerDegree;
    const half = d % 10 === 0 ? radius * 0.28 : radius * 0.12;
    ctx.beginPath();
    ctx.moveTo(-half, y);
    ctx.lineTo(half, y);
    ctx.stroke();
    if (d % 10 === 0) {
      ctx.textAlign = 'right';
      ctx.fillText(String(Math.abs(d)), -half - 6, y);
      ctx.textAlign = 'left';
      ctx.fillText(String(Math.abs(d)), half + 6, y);
    }
  }
  ctx.restore();

  // Roll scale turns with the horizon; the pointer at the top stays fixed
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2;
  for (const d of [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60]) {
    const angle = (d - 90) * deg;
    const inner = radius * (d % 30 === 0 ? 0.84 : 0.89);
    ctx.beginPath();
    ctx.moveTo(Math.cos(angle) * inner, Math.sin(angle) * inner);
    ctx.lineTo(Math.cos(angle) * radius * 0.96, Math.sin(angle) * radius * 0.96);
    ctx.stroke();
  }
  ctx.restore();

  ctx.save();
  ctx.translate(cx, cy);
  ctx.fillStyle = '#ffb703';
  ctx.beginPath();
  ctx.moveTo(0, -radius * 0.82);
  ctx.lineTo(-radius * 0.05, -radius * 0.72);
  ctx.lineTo(radius * 0.05, -radius * 0.72);
  ctx.closePath();
  ctx.fill();

  // Aircraft symbol
  ctx.strokeStyle = '#ffb703';
  ctx.lineWidth = 4;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(-radius * 0.45, 0);
  ctx.lineTo(-radius * 0.15, 0);
  ctx.lineTo(-radius * 0.07, radius * 0.07);
  ctx.moveTo(radius * 0.45, 0);
  ctx.lineTo(radius * 0.15, 0);
  ctx.lineTo(radius * 0.07, radius * 0.07);
  ctx.stroke();
  ctx.fillStyle = '#ffb703';
  ctx.beginPath();
  ctx.arc(0, 0, 4, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Bezel
  ctx.strokeStyle = '#2a3550';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.arc(cx, cy, radius + 2, 0, Math.PI * 2);
  ctx.stroke();

  if (message) {
    ctx.fillStyle = 'rgba(10, 14, 22, 0.6)';
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#e6ebf5';
    ctx.font = `600 ${Math.max(14, radius / 8)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(message, cx, cy);
  }
}

// ---------------------------------------------------------------------------
// Page updates

const charts = Object.entries(CHARTS).map(
  ([name, config]) => new TimeChart(document.querySelector(`[data-chart="${name}"]`), config),
);
const chartedKeys = new Set(Object.values(CHARTS).flatMap((config) => config.series.map((series) => series.key)));
const fieldRows = new Map();

// Charts a field that no chart in CHARTS shows, in a card before the fields table.
function addAutoChart(key, rawValue) {
  const decimals = rawValue.split('.')[1]?.length ?? 0;
  const color = AUTO_CHART_COLORS[(charts.length - Object.keys(CHARTS).length) % AUTO_CHART_COLORS.length];

  const card = document.createElement('div');
  card.className = 'card chart span-4';
  const head = document.createElement('div');
  head.className = 'card-head';
  const title = document.createElement('h2');
  title.textContent = key;
  head.append(title);
  if (state.units[key]) {
    const unit = document.createElement('span');
    unit.className = 'unit';
    unit.textContent = state.units[key];
    head.append(unit);
  }
  const legend = document.createElement('div');
  legend.className = 'legend';
  head.append(legend);
  card.append(head, document.createElement('canvas'));
  $('fieldsCard').before(card);

  chartedKeys.add(key);
  charts.push(new TimeChart(card, {
    series: [{ key, label: key, color, decimals }],
    minSpan: 10 ** -decimals * 10,
  }));
}

function setText(id, text) {
  const element = $(id);
  if (element.textContent !== text) {
    element.textContent = text;
  }
}

function formatUptime(seconds) {
  if (!Number.isFinite(seconds)) {
    return '—';
  }
  const minutes = Math.floor(seconds / 60);
  const rest = (seconds % 60).toFixed(1).padStart(4, '0');
  return minutes > 0 ? `${minutes}:${rest}` : `${rest} s`;
}

function formatAge(ms) {
  if (!Number.isFinite(ms)) {
    return '—';
  }
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function linkStats(now) {
  const { history } = state;
  if (history.length === 0) {
    return { rate: NaN, loss: NaN };
  }
  const rateStart = lowerBound(history, now - RATE_WINDOW_MS);
  const rate = (history.length - rateStart) / (RATE_WINDOW_MS / 1000);

  const lossStart = lowerBound(history, now - LOSS_WINDOW_MS);
  if (lossStart >= history.length - 1) {
    return { rate, loss: NaN };
  }
  const received = history.length - 1 - lossStart;
  // The receiver's counter restarts from zero when it reboots.
  const lost = Math.max(0, history[history.length - 1].fields.lost - history[lossStart].fields.lost);
  return { rate, loss: Number.isFinite(lost) ? lost / (lost + received) : NaN };
}

function updateStats() {
  const now = performance.now();
  const latest = state.latest;
  const fields = latest?.fields ?? {};
  const age = latest ? now - state.lastPacketAt : Infinity;
  const stale = age > STALE_MS;

  if (state.source !== 'none' && latest && stale && !state.signalLost) {
    state.signalLost = true;
    log('warn', `No packets for ${STALE_MS / 1000} s`);
  }
  updateStatus(stale);

  const armedCard = $('armedCard');
  const hasArmed = Number.isFinite(fields.armed);
  armedCard.classList.toggle('armed', hasArmed && fields.armed !== 0);
  armedCard.classList.toggle('disarmed', hasArmed && fields.armed === 0);
  setText('armedValue', hasArmed ? (fields.armed ? 'ARMED' : 'DISARMED') : '—');
  setText('uptimeValue', formatUptime(fields.uptime));

  setText('throttleValue', formatValue(fields.throttle, 0));
  const throttle = Number.isFinite(fields.throttle)
    ? (fields.throttle - THROTTLE_MIN_US) / (THROTTLE_MAX_US - THROTTLE_MIN_US)
    : 0;
  $('throttleMask').style.width = `${(1 - Math.max(0, Math.min(1, throttle))) * 100}%`;

  setText('altValue', formatValue(fields.alt, 2));
  setText('altMin', formatValue(state.altMin, 2));
  setText('altMax', formatValue(state.altMax, 2));

  setText('rssiValue', formatValue(fields.RSSI, 1));
  setText('snrValue', formatValue(fields.SNR, 1));
  const rssi = stale ? -Infinity : fields.RSSI;
  const bars = [-115, -105, -95, -85, -72].filter((threshold) => rssi > threshold).length;
  const barsElement = $('signalBars');
  barsElement.style.setProperty('--bars-color', bars >= 4 ? 'var(--ok)' : bars >= 2 ? 'var(--warn)' : 'var(--danger)');
  [...barsElement.children].forEach((bar, i) => bar.classList.toggle('on', i < bars));

  const { rate, loss } = linkStats(now);
  setText('rateValue', latest ? rate.toFixed(1) : '—');
  setText('lossValue', Number.isFinite(loss) ? `${(loss * 100).toFixed(1)}%` : '—');
  setText('lostValue', formatValue(fields.lost, 0));
  setText('crcValue', String(state.crcErrors));
  setText('ageValue', formatAge(age));

  setText('rollValue', Number.isFinite(fields.roll) ? `${fields.roll.toFixed(1)}°` : '—');
  setText('pitchValue', Number.isFinite(fields.pitch) ? `${fields.pitch.toFixed(1)}°` : '—');

  const shown = state.paused ? sampleAt(state.pausedAt)?.fields : fields;
  for (const chart of charts) {
    chart.updateLegend(shown);
  }
  updateFieldsTable();
  if (state.recording) {
    setText('recordButton', `Stop & save (${state.recording.length})`);
  }
}

function updateFieldsTable() {
  const body = $('fieldsBody');
  for (const key of state.fieldOrder) {
    if (!fieldRows.has(key)) {
      const row = body.insertRow();
      row.insertCell().textContent = key;
      const value = row.insertCell();
      value.className = 'field-value';
      const unit = row.insertCell();
      unit.className = 'field-unit';
      fieldRows.set(key, { value, unit });
    }
  }
  const raw = state.latest?.raw ?? {};
  for (const [key, cells] of fieldRows) {
    const text = raw[key] ?? '—';
    if (cells.value.textContent !== text) {
      cells.value.textContent = text;
    }
    // A field first seen as nan has no unit until a real value arrives.
    if (cells.unit.textContent !== state.units[key]) {
      cells.unit.textContent = state.units[key];
    }
  }
  setText('rawLine', state.latest?.line ?? 'No packets yet');
}

function updateStatus(stale) {
  const dot = $('statusDot');
  let className = '';
  let text = 'Disconnected';
  if (state.source === 'demo') {
    className = 'demo';
    text = 'Demo: generated data';
  } else if (state.source === 'serial') {
    className = stale ? 'waiting' : 'live';
    text = stale ? 'Connected, waiting for packets' : 'Connected, receiving';
  }
  if (state.paused) {
    text += ' (paused)';
  }
  dot.className = `status-dot ${className}`;
  setText('statusText', text);
}

function updateControls() {
  const connected = state.source === 'serial';
  const connectButton = $('connectButton');
  connectButton.textContent = connected ? 'Disconnect' : 'Connect receiver';
  connectButton.classList.toggle('primary', !connected);

  const demoButton = $('demoButton');
  demoButton.disabled = connected;
  demoButton.textContent = state.source === 'demo' ? 'Stop demo' : 'Demo';
  demoButton.classList.toggle('active', state.source === 'demo');

  const pauseButton = $('pauseButton');
  pauseButton.textContent = state.paused ? 'Resume' : 'Pause';
  pauseButton.classList.toggle('active', state.paused);

  const recordButton = $('recordButton');
  recordButton.classList.toggle('recording', Boolean(state.recording));
  if (!state.recording) {
    recordButton.textContent = 'Record';
  }
}

function sampleAt(time) {
  const index = lowerBound(state.history, time + 1) - 1;
  return index >= 0 ? state.history[index] : null;
}

function frame() {
  const now = state.paused ? state.pausedAt : performance.now();
  for (const chart of charts) {
    chart.draw(state.history, now, state.windowMs);
  }

  const shown = state.paused ? sampleAt(now) : state.latest;
  let message = '';
  if (!shown) {
    message = 'NO DATA';
  } else if (!state.paused && performance.now() - state.lastPacketAt > STALE_MS) {
    message = 'NO SIGNAL';
  }
  drawAttitude($('attitudeCanvas'), shown?.fields.roll, shown?.fields.pitch, message);
  requestAnimationFrame(frame);
}

function resetData() {
  state.history = [];
  state.latest = null;
  state.lastPacketAt = 0;
  state.crcErrors = 0;
  state.altMin = Infinity;
  state.altMax = -Infinity;
  state.signalLost = false;
}

// ---------------------------------------------------------------------------
// Event log

const logState = { last: null, count: 0 };

function log(level, text) {
  const list = $('eventLog');
  list.querySelector('.empty')?.remove();
  const timestamp = new Date().toLocaleTimeString([], { hour12: false });

  const last = logState.last;
  if (last && last.dataset.text === text && last.dataset.level === level) {
    logState.count++;
    last.querySelector('time').textContent = timestamp;
    last.querySelector('.count').textContent = `×${logState.count}`;
    return;
  }

  const item = document.createElement('li');
  item.className = level;
  item.dataset.text = text;
  item.dataset.level = level;
  const time = document.createElement('time');
  time.textContent = timestamp;
  const message = document.createElement('span');
  message.textContent = text;
  const count = document.createElement('span');
  count.className = 'count';
  item.append(time, message, count);
  list.prepend(item);
  while (list.children.length > LOG_LIMIT) {
    list.lastElementChild.remove();
  }
  logState.last = item;
  logState.count = 1;
}

// ---------------------------------------------------------------------------
// Banner, recording and controls

function showBanner(text) {
  $('bannerText').textContent = text;
  $('banner').hidden = false;
}

function hideBanner() {
  $('banner').hidden = true;
}

function csvCell(text) {
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function saveRecording() {
  const rows = state.recording;
  state.recording = null;
  updateControls();
  if (!rows || rows.length === 0) {
    log('info', 'Recording stopped, no packets captured');
    return;
  }

  const columns = state.fieldOrder;
  const header = ['time', ...columns.map((key) => (state.units[key] ? `${key} (${state.units[key]})` : key))];
  const lines = [header.map(csvCell).join(',')];
  for (const { wallTime, raw } of rows) {
    lines.push([wallTime.toISOString(), ...columns.map((key) => raw[key] ?? '')].map(csvCell).join(','));
  }

  const start = rows[0].wallTime;
  const pad2 = (n) => String(n).padStart(2, '0');
  const stamp = `${start.getFullYear()}${pad2(start.getMonth() + 1)}${pad2(start.getDate())}-`
    + `${pad2(start.getHours())}${pad2(start.getMinutes())}${pad2(start.getSeconds())}`;
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([`${lines.join('\n')}\n`], { type: 'text/csv' }));
  link.download = `telemetry-${stamp}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
  log('ok', `Saved ${rows.length} packets to ${link.download}`);
}

function togglePause() {
  state.paused = !state.paused;
  state.pausedAt = performance.now();
  if (!state.paused) {
    trimHistory();
  }
  updateControls();
}

$('connectButton').addEventListener('click', () => {
  if (state.source === 'serial') {
    disconnectSerial();
  } else {
    connectSerial();
  }
});

$('demoButton').addEventListener('click', () => {
  if (state.source === 'demo') {
    stopDemo();
  } else {
    startDemo();
  }
});

$('pauseButton').addEventListener('click', togglePause);

$('clearButton').addEventListener('click', () => {
  resetData();
  log('info', 'Cleared');
});

$('recordButton').addEventListener('click', () => {
  if (state.recording) {
    saveRecording();
  } else {
    state.recording = [];
    log('info', 'Recording started');
    updateControls();
  }
});

$('windowSelect').addEventListener('change', (event) => {
  state.windowMs = Number(event.target.value);
});

$('bannerClose').addEventListener('click', hideBanner);

document.addEventListener('keydown', (event) => {
  if (event.code === 'Space' && !['BUTTON', 'SELECT', 'INPUT'].includes(event.target.tagName)) {
    event.preventDefault();
    togglePause();
  }
});

if ('serial' in navigator) {
  navigator.serial.addEventListener('disconnect', (event) => {
    if (event.target === serial.port) {
      log('error', 'Receiver unplugged');
    }
  });
} else {
  $('connectButton').disabled = true;
  showBanner('This browser has no Web Serial support, so it cannot read the receiver. Use Chrome, Edge or Helium. Demo mode still works.');
}

const emptyLog = document.createElement('li');
emptyLog.className = 'empty';
emptyLog.textContent = 'Connect the LoRa receiver, or press Demo to try the dashboard.';
$('eventLog').append(emptyLog);

updateControls();
setInterval(updateStats, 100);
requestAnimationFrame(frame);
