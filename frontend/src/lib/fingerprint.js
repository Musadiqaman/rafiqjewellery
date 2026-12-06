// Assess the photograph before enhancing it. Only measured image intensities are
// rendered. A sharp outline alone contains no repeated ridge/valley structure.
const STEP = 18;
const PROFILE_RADIUS = 24;
const MIN_PERIOD = 4;
const MAX_PERIOD = 16;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

function smoothLuminance({ data, width, height }, retainFineDetail = false) {
  const gray = new Float32Array(width * height);
  for (let i = 0; i < gray.length; i++) {
    const k = 4 * i;
    gray[i] = 0.25 * data[k] + 0.62 * data[k + 1] + 0.13 * data[k + 2];
  }
  // Separable 3x3 binomial filter suppresses sensor noise before measuring gradients.
  const row = new Float32Array(gray.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      row[i] = (gray[x ? i - 1 : i] + 2 * gray[i] + gray[x + 1 < width ? i + 1 : i]) / 4;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const blurred = (row[y ? i - width : i] + 2 * row[i] + row[y + 1 < height ? i + width : i]) / 4;
      gray[i] = retainFineDetail ? 0.68 * gray[i] + 0.32 * blurred : blurred;
    }
  }
  return gray;
}

function summedArea(values, width, height, squared = false) {
  const stride = width + 1;
  const table = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y++) {
    let sum = 0;
    for (let x = 0; x < width; x++) {
      const v = values[y * width + x];
      sum += squared ? v * v : v;
      const i = (y + 1) * stride + x + 1;
      table[i] = table[i - stride] + sum;
    }
  }
  return table;
}

function rectangleSum(table, stride, left, top, right, bottom) {
  return table[bottom * stride + right] - table[top * stride + right]
    - table[bottom * stride + left] + table[top * stride + left];
}

function sample(grid, width, height, x, y) {
  x = clamp(x, 0, width - 1);
  y = clamp(y, 0, height - 1);
  const left = Math.floor(x);
  const top = Math.floor(y);
  const right = Math.min(left + 1, width - 1);
  const bottom = Math.min(top + 1, height - 1);
  const dx = x - left;
  const dy = y - top;
  return (1 - dy) * ((1 - dx) * grid[top * width + left] + dx * grid[top * width + right])
    + dy * ((1 - dx) * grid[bottom * width + left] + dx * grid[bottom * width + right]);
}

// Touching skin can have the same colour as the thumb. Follow the outline
// outwards from the centre instead of keeping every connected skin pixel.
function followPad(mask, width, height, seed, data) {
  const cx = seed % width, cy = Math.floor(seed / width);
  function span(x, y, dx, dy) {
    let length = 1;
    for (const sign of [-1, 1]) {
      let px = x + sign * dx, py = y + sign * dy;
      while (px >= 0 && py >= 0 && px < width && py < height && mask[py * width + px]) {
        length++;
        px += sign * dx;
        py += sign * dy;
      }
    }
    return length;
  }
  const across = span(cx, cy, 1, 0), down = span(cx, cy, 0, 1);
  const vertical = down >= across;
  const crossSize = vertical ? width : height, length = vertical ? height : width;
  const start = vertical ? cy : cx, centre = vertical ? cx : cy;
  const offset = (axis, cross) => vertical ? axis * width + cross : cross * width + axis;
  const diameter = vertical ? across : down;
  const gap = Math.max(1, Math.round(diameter * 0.08));
  const maxStep = Math.max(2, Math.round(diameter * 0.10));
  const result = new Uint8Array(mask.length);

  function colourStep(axis, cross, direction) {
    const inner = 4 * offset(axis, cross - 2 * direction);
    const farInner = 4 * offset(axis, cross - 3 * direction);
    const here = 4 * offset(axis, cross), beyond = 4 * offset(axis, cross + direction);
    for (let c = 0; c < 3; c++) {
      const ref = (data[inner + c] + data[farInner + c]) * 0.5;
      const delta = data[here + c] - ref;
      const limit = Math.max(18, 0.19 * ref);
      if (Math.abs(delta) > limit && Math.sign(delta) * (data[beyond + c] - ref) > limit) return true;
    }
    return false;
  }

  function edge(axis, anchor, direction) {
    let last = anchor;
    for (let p = anchor + direction; p >= 0 && p < crossSize; p += direction) {
      if (mask[offset(axis, p)]) last = p;
      else if (Math.abs(p - last) > gap) break;
    }
    // Cloth can pass the broad skin-colour test. Look for its edge in the
    // outer part of this span so a highlight near the centre cannot split it.
    const spanLength = Math.abs(last - anchor);
    const first = Math.max(3, Math.floor(spanLength * 0.40));
    for (let d = first; d < spanLength; d++) {
      const cross = anchor + direction * d;
      if (colourStep(axis, cross, direction)) return cross - direction;
    }
    return last;
  }
  for (const dir of [-1, 1]) {
    let lo = edge(start, centre, -1), hi = edge(start, centre, 1);
    for (let axis = start; axis >= 0 && axis < length; axis += dir) {
      const middle = Math.round((lo + hi) / 2);
      let anchor = middle;
      for (let d = 1; !mask[offset(axis, anchor)] && d <= hi - lo + 1; d++) {
        if (middle - d >= lo && mask[offset(axis, middle - d)]) anchor = middle - d;
        else if (middle + d <= hi && mask[offset(axis, middle + d)]) anchor = middle + d;
      }
      if (!mask[offset(axis, anchor)]) break;
      const nextLo = edge(axis, anchor, -1), nextHi = edge(axis, anchor, 1);
      // A gradual change follows a tilted thumb. A sudden outward jump is
      // where another finger or a similarly coloured background meets it.
      lo = nextLo < lo - maxStep ? lo : nextLo;
      hi = nextHi > hi + maxStep ? hi : nextHi;
      for (let p = lo; p <= hi; p++) result[offset(axis, p)] = 1;
    }
  }
  return { mask: result, vertical };
}

// Use the colour at the centre of the guide to find a foreground pad when it
// is distinguishable from its surroundings. A missing colour cue is fine.
export function findThumbPad({ width, height, data }) {
  const red = [], green = [], intensity = [];
  let highlights = 0;
  const index = (x, y) => (y * width + x) * 4;
  for (let y = Math.floor(0.33 * height); y <= 0.62 * height; y += 2) {
    for (let x = Math.floor(0.4 * width); x <= 0.60 * width; x += 2) {
      const i = index(x, y);
      const sum = data[i] + data[i + 1] + data[i + 2];
      if (sum < 45) continue;
      intensity.push(sum);
      if (sum >= 709 && Math.max(data[i], data[i + 1], data[i + 2]) >= 247
        && Math.min(data[i], data[i + 1], data[i + 2]) >= 222) highlights++;
      red.push(data[i] / sum);
      green.push(data[i + 1] / sum);
    }
  }
  if (!red.length) return null;
  const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const r = median(red), g = median(green), b = 1 - r - g;
  const centreLight = median(intensity);
  const neutral = r - g < 0.018 || r - b < 0.018;
  let minIntensity = Math.max(29, centreLight * 0.47), maxIntensity = Infinity;
  if (neutral) {
    // A flash can wash out the centre's colour. Use brightness when two
    // opposite borders independently distinguish the foreground from cloth.
    const sides = [[], [], [], []];
    const lightAt = (x, y) => {
      const i = index(x, y);
      return data[i] + data[i + 1] + data[i + 2];
    };
    for (let x = 0; x < width; x++) {
      sides[0].push(lightAt(x, 0)); sides[1].push(lightAt(x, height - 1));
    }
    for (let y = 0; y < height; y++) {
      sides[2].push(lightAt(0, y)); sides[3].push(lightAt(width - 1, y));
    }
    const [top, bottom, left, right] = sides.map(median);
    const dark = Math.min(Math.max(top, bottom), Math.max(left, right));
    const bright = Math.max(Math.min(top, bottom), Math.min(left, right));
    const separation = Math.max(75, 0.24 * centreLight);
    if (centreLight - dark >= separation) minIntensity = (dark + centreLight) / 2;
    else if (bright - centreLight >= separation) maxIntensity = (bright + centreLight) / 2;
    else return null;
  }
  const matches = new Uint8Array(width * height);
  let seed = -1, nearest = Infinity;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = index(x, y), sum = data[i] + data[i + 1] + data[i + 2];
      if (sum < minIntensity || sum > maxIntensity) continue;
      if (!neutral && (Math.abs(data[i] / sum - r) > 0.085 || Math.abs(data[i + 1] / sum - g) > 0.065)) continue;
      const pixel = y * width + x;
      matches[pixel] = 1;
      const dist = ((x / width - 0.5) ** 2 + (y / height - 0.5) ** 2);
      if (dist < nearest) { seed = pixel; nearest = dist; }
    }
  }
  if (seed < 0 || nearest > 0.04) return null;
  const connected = new Uint8Array(matches.length);
  const queue = new Int32Array(matches.length);
  let count = 1;
  queue[0] = seed;
  connected[seed] = 1;
  const visit = (p) => {
    if (matches[p] && !connected[p]) { connected[p] = 1; queue[count++] = p; }
  };
  for (let head = 0; head < count; head++) {
    const p = queue[head], x = p % width, y = Math.floor(p / width);
    if (x > 0) visit(p - 1);
    if (x + 1 < width) visit(p + 1);
    if (y > 0) visit(p - width);
    if (y + 1 < height) visit(p + width);
  }
  // A macro often leaves only a sliver of background. A few isolated off-colour
  // pixels inside a uniform frame still aren't evidence of an outline.
  let outsideAtBorder = 0;
  for (let x = 0; x < width; x++) outsideAtBorder += 2 - connected[x] - connected[(height - 1) * width + x];
  for (let y = 1; y < height - 1; y++) outsideAtBorder += 2 - connected[y * width] - connected[y * width + width - 1];
  if (count < 0.09 * connected.length || outsideAtBorder < 0.05 * (width + height)) return null;
  const { mask, vertical } = followPad(connected, width, height, seed, data);
  let left = width, right = -1, top = height, bottom = -1, kept = 0;
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    const x = p % width, y = Math.floor(p / width);
    left = Math.min(left, x); right = Math.max(right, x);
    top = Math.min(top, y); bottom = Math.max(bottom, y);
    kept++;
  }
  if (kept < 0.09 * mask.length) return null;
  if (right - left < width * 0.18 || bottom - top < height * 0.18) return null;
  // When the finger continues below the guide, keep the fingertip and pad.
  const padWidth = right - left + 1;
  if (vertical && bottom >= height - 2 && top > 0) bottom = Math.min(bottom, top + Math.ceil(1.7 * padWidth));
  const margin = Math.max(1, Math.round(padWidth * 0.025));
  const x = Math.max(0, left - margin), y = Math.max(0, top - margin);
  const w = Math.min(width, right + 1 + margin) - x;
  const h = Math.min(height, bottom + 1 + margin) - y;
  // If both ends cut a broad cross-section of the pad, this is a close-up of
  // the surface. Visible ridges can still be clear within that crop.
  let upper = 0, lower = 0, leftEdge = 0, rightEdge = 0;
  for (let c = 0; c < width; c++) {
    upper += mask[c]; lower += mask[(height - 1) * width + c];
  }
  for (let row = 0; row < height; row++) {
    leftEdge += mask[row * width]; rightEdge += mask[row * width + width - 1];
  }
  const closeUp = Math.min(upper, lower) >= 0.5 * padWidth
    || Math.min(leftEdge, rightEdge) >= 0.5 * (bottom - top + 1);
  return { x: x / width, y: y / height, width: w / width, height: h / height,
    mask, maskWidth: width, maskHeight: height, red: r, green: g, minIntensity, maxIntensity, neutral, closeUp,
    washedOut: (neutral && centreLight >= 704) || highlights >= 0.30 * intensity.length };
}

function padWeight(pad, u, v) {
  const x = (pad.x + u * pad.width) * pad.maskWidth - 0.5;
  const y = (pad.y + v * pad.height) * pad.maskHeight - 0.5;
  return sample(pad.mask, pad.maskWidth, pad.maskHeight, x, y);
}

function ridgeTile(detail, width, height, x, y, local = false) {
  const radius = local ? 7 : 10;
  const profileRadius = local ? 15 : PROFILE_RADIUS;
  const tangentRadius = local ? 2 : 4;
  let xx = 0, xy = 0, yy = 0;
  for (let py = Math.max(1, y - radius); py <= Math.min(height - 2, y + radius); py += 2) {
    for (let px = Math.max(1, x - radius); px <= Math.min(width - 2, x + radius); px += 2) {
      const i = py * width + px;
      const gx = detail[i + 1] - detail[i - 1];
      const gy = detail[i + width] - detail[i - width];
      xx += gx * gx;
      yy += gy * gy;
      xy += gx * gy;
    }
  }
  const energy = xx + yy;
  if (energy < (local ? 45 : 140) || Math.hypot(xx - yy, 2 * xy) < (local ? 0.55 : 0.38) * energy) return null;

  // Sample across the local ridge direction. An isolated edge may be strongly
  // oriented, but it cannot alternate several times at a consistent spacing.
  const angle = 0.5 * Math.atan2(2 * xy, xx - yy);
  const nx = Math.cos(angle), ny = Math.sin(angle);
  const profile = new Float32Array(2 * profileRadius + 1);
  let mean = 0;
  for (let k = -profileRadius; k <= profileRadius; k++) {
    let line = 0;
    for (let along = -tangentRadius; along <= tangentRadius; along += 2) {
      line += sample(detail, width, height, x + k * nx - along * ny, y + k * ny + along * nx);
    }
    const value = line / (tangentRadius + 1);
    profile[k + profileRadius] = value;
    mean += value;
  }
  mean /= profile.length;
  let power = 0;
  for (let k = 0; k < profile.length; k++) {
    profile[k] -= mean;
    power += profile[k] ** 2;
  }
  const amplitude = Math.sqrt(power / profile.length);
  if (amplitude < (local ? 0.95 : 1.8)) return null;

  let last = 0, changes = 0;
  for (const v of profile) {
    const sign = Math.abs(v) > 0.38 * amplitude ? Math.sign(v) : 0;
    if (sign && last && sign !== last) changes++;
    if (sign) last = sign;
  }
  if (changes < 5) return null;

  const corr = new Float32Array(MAX_PERIOD + 2);
  for (let lag = 1; lag < corr.length; lag++) {
    let ab = 0, aa = 0, bb = 0;
    for (let k = lag; k < profile.length; k++) {
      const a = profile[k - lag], b = profile[k];
      ab += a * b;
      aa += a * a;
      bb += b * b;
    }
    corr[lag] = ab / (Math.sqrt(aa * bb) || 1);
  }
  for (let p = local ? 3 : MIN_PERIOD; p <= (local ? 12 : MAX_PERIOD); p++) {
    const peak = corr[p];
    const trough = Math.min(corr[Math.floor(p / 2)], corr[Math.ceil(p / 2)]);
    if (peak >= corr[p - 1] && peak >= corr[p + 1] && peak >= (local ? 0.48 : 0.34) && trough <= (local ? -0.40 : -0.32)) {
      return { angle, period: p, strength: (peak - trough) / 2 };
    }
  }
  return null;
}

// Isolated matches (e.g. speckles and text strokes) must not add up to a print.
function ridgeRegions(tiles, columns, rows) {
  const seen = new Uint8Array(tiles.length);
  const regions = [];
  for (let seed = 0; seed < tiles.length; seed++) {
    if (seen[seed] || !tiles[seed]) continue;
    const group = [seed];
    seen[seed] = 1;
    for (let k = 0; k < group.length; k++) {
      const i = group[k], x = i % columns, y = Math.floor(i / columns);
      const tile = tiles[i];
      for (let py = Math.max(0, y - 1); py <= Math.min(rows - 1, y + 1); py++) {
        for (let px = Math.max(0, x - 1); px <= Math.min(columns - 1, x + 1); px++) {
          const next = py * columns + px;
          const other = tiles[next];
          if (seen[next] || !other) continue;
          if (Math.abs(Math.cos(tile.angle - other.angle)) < 0.58) continue;
          if (Math.max(tile.period, other.period) > 1.65 * Math.min(tile.period, other.period)) continue;
          seen[next] = 1;
          group.push(next);
        }
      }
    }
    regions.push(group);
  }
  return regions.sort((a, b) => b.length - a.length);
}

// At the edge of a good print, worn or curved ridges can lose periodicity.
// Keep photographed detail there if several neighbouring transects still
// alternate. A single contour or smooth patch stays outside the rendering.
function hasLocalTexture(detail, width, height, x, y) {
  if (x < 16 || y < 16 || x >= width - 16 || y >= height - 16) return false;
  let amplitude = 0;
  for (let dy = -8; dy <= 8; dy += 4) {
    for (let dx = -8; dx <= 8; dx += 4) amplitude += Math.abs(detail[(y + dy) * width + x + dx]);
  }
  const threshold = Math.max(1.5, 0.5 * amplitude / 25);
  for (const stride of [1, width]) {
    const across = stride === 1 ? width : 1;
    let passing = 0;
    for (let offset = -4; offset <= 4; offset += 4) {
      const origin = y * width + x + offset * across;
      let previous = 0, changes = 0;
      for (let k = -15; k <= 15; k++) {
        const v = detail[origin + k * stride];
        if (Math.abs(v) <= threshold) continue;
        const sign = Math.sign(v);
        if (previous && previous !== sign) changes++;
        previous = sign;
      }
      if (changes >= 4) passing++;
    }
    if (passing >= 2) return true;
  }
  return false;
}

// Full impressions need broad coverage. On a camera photo we can also assess
// shorter, closely spaced profiles to show real detail from separate lit areas.
export function assessRidges(image, { local = false, pad = null } = {}) {
  const step = local ? 10 : STEP;
  const meanRadius = local ? 4 : 9;
  const { width, height } = image;
  if (Math.min(width, height) < (local ? 80 : 110)) return { ok: false, reason: 'resolution', score: 0 };
  const gray = smoothLuminance(image, local);
  const integral = summedArea(gray, width, height);
  const detail = new Float32Array(gray.length);
  let light = 0, lightCount = 0;
  for (let y = 0; y < height; y++) {
    const top = Math.max(0, y - meanRadius), bottom = Math.min(height, y + meanRadius + 1);
    for (let x = 0; x < width; x++) {
      const left = Math.max(0, x - meanRadius), right = Math.min(width, x + meanRadius + 1);
      const mean = rectangleSum(integral, width + 1, left, top, right, bottom) / ((right - left) * (bottom - top));
      const i = y * width + x;
      detail[i] = gray[i] - mean;
      if (x > width * 0.25 && x < width * 0.75 && y > height * 0.25 && y < height * 0.75) {
        light += gray[i];
        lightCount++;
      }
    }
  }

  const columns = Math.ceil(width / step), rows = Math.ceil(height / step);
  const tiles = new Array(columns * rows);
  const centre = new Uint8Array(tiles.length);
  const eligibleByQuarter = [0, 0, 0, 0], hitsByQuarter = [0, 0, 0, 0];
  const quarter = (x, y) => (x >= width / 2 ? 1 : 0) + (y >= height / 2 ? 2 : 0);
  const margin = local ? 15 : PROFILE_RADIUS;
  let eligible = 0, centralCount = 0;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) {
      const x = (col + 0.5) * step, y = (row + 0.5) * step;
      const distance = ((x - width / 2) / (width * 0.48)) ** 2
        + ((y - height / 2) / (height * 0.48)) ** 2;
      if (distance > 1) continue;
      // The complete ridge profile must be on the pad. A sharp cloth pattern
      // or the outline of the finger must not count towards its quality.
      if (pad && Math.min(
        padWeight(pad, x / width, y / height),
        padWeight(pad, (x - margin) / width, y / height), padWeight(pad, (x + margin) / width, y / height),
        padWeight(pad, x / width, (y - margin) / height), padWeight(pad, x / width, (y + margin) / height),
      ) < 0.80) continue;
      const i = row * columns + col;
      eligible++;
      eligibleByQuarter[quarter(x, y)]++;
      if (distance < 0.36) {
        centre[i] = 1;
        centralCount++;
      }
      tiles[i] = ridgeTile(detail, width, height, x, y, local);
    }
  }
  const groups = ridgeRegions(tiles, columns, rows);
  const region = local ? groups.filter(group => group.length >= 3).flat() : (groups[0] || []);
  const mask = new Uint8Array(tiles.length);
  let centralHits = 0, strength = 0, axisX = 0, axisY = 0;
  const periods = [];
  const bounds = { left: columns, right: -1, top: rows, bottom: -1 };
  for (const i of region) {
    mask[i] = 1;
    centralHits += centre[i];
    strength += tiles[i].strength;
    periods.push(tiles[i].period);
    axisX += Math.cos(2 * tiles[i].angle);
    axisY += Math.sin(2 * tiles[i].angle);
    const x = i % columns, y = Math.floor(i / columns);
    hitsByQuarter[quarter((x + 0.5) * step, (y + 0.5) * step)]++;
    bounds.left = Math.min(bounds.left, x);
    bounds.right = Math.max(bounds.right, x);
    bounds.top = Math.min(bounds.top, y);
    bounds.bottom = Math.max(bounds.bottom, y);
  }
  const coverage = region.length / Math.max(1, eligible);
  const centralCoverage = centralHits / Math.max(1, centralCount);
  const score = 0.5 * coverage + 0.35 * centralCoverage + 0.15 * strength / Math.max(1, region.length);
  // A sharply resolved centre can occupy less of the guide on a narrow thumb.
  // Straight bands across the frame have strong periodicity but no ridge flow.
  const enoughSurface = (coverage >= 0.34 && centralCoverage >= 0.45)
    || (coverage >= 0.27 && centralCoverage >= 0.57);
  const flowSpread = 1 - Math.hypot(axisX, axisY) / Math.max(1, region.length);
  // A whorl can change direction around a softer centre. Independent regular
  // ridges in all four quarters support a clear view of the recorded surface.
  const acrossQuarters = Boolean(pad) && flowSpread >= 0.12
    && eligibleByQuarter.every((n, q) => n >= 4 && hitsByQuarter[q] >= Math.max(3, 0.15 * n));
  const broadDetail = acrossQuarters && coverage >= 0.25 && centralCoverage >= 0.10;
  const distributed = acrossQuarters && coverage >= 0.38 && centralCoverage >= 0.22
    && (groups[0]?.length || 0) >= 0.18 * eligible;
  const spreadAcrossPad = (bounds.right - bounds.left) * step >= 0.27 * width
    || (bounds.bottom - bounds.top) * step >= 0.28 * height;
  const multiplePatches = (groups[1]?.length || 0) >= 3 && spreadAcrossPad;
  const localEvidence = region.length >= 7 && (groups[0]?.length || 0) >= 4
    && coverage >= 0.018 && (centralHits >= 2 || multiplePatches) && flowSpread >= 0.025;
  const ok = local ? localEvidence : region.length >= 10 && (enoughSurface || distributed) && flowSpread >= 0.018
    && (bounds.right - bounds.left + 1) * step >= width * 0.38
    && (bounds.bottom - bounds.top + 1) * step >= height * 0.38;
  if (!ok) {
    const brightness = light / Math.max(1, lightCount);
    let reason = coverage >= 0.1 ? 'partial' : 'detail';
    if (brightness < 30) reason = 'dark';
    if (brightness > 237) reason = 'glare';
    return { ok, reason, score };
  }
  // Clarity is decided using the connected, periodic core above. Surrounding
  // real texture may be less regular and should still appear in the image.
  const nearby = new Uint8Array(mask.length);
  const reach = local ? 2 : 3;
  for (const i of region) {
    const col = i % columns, row = Math.floor(i / columns);
    for (let y = Math.max(0, row - reach); y <= Math.min(rows - 1, row + reach); y++) {
      for (let x = Math.max(0, col - reach); x <= Math.min(columns - 1, col + reach); x++) {
        if ((x - col) ** 2 + (y - row) ** 2 <= reach * reach + 1) nearby[y * columns + x] = 1;
      }
    }
  }
  for (let i = 0; i < mask.length; i++) {
    if (!nearby[i] || mask[i]) continue;
    const col = i % columns, row = Math.floor(i / columns);
    const x = (col + 0.5) * step, y = (row + 0.5) * step;
    if (((x - width / 2) / (width * 0.5)) ** 2 + ((y - height / 2) / (height * 0.5)) ** 2 > 1) continue;
    if (!tiles[i] && !hasLocalTexture(detail, width, height, x, y)) continue;
    mask[i] = 1;
    bounds.left = Math.min(bounds.left, col);
    bounds.right = Math.max(bounds.right, col);
    bounds.top = Math.min(bounds.top, row);
    bounds.bottom = Math.max(bounds.bottom, row);
  }
  const support = mask.slice();
  for (let y = 1; y < rows - 1; y++) {
    for (let x = 1; x < columns - 1; x++) {
      const i = y * columns + x;
      if (mask[i]) continue;
      let neighbours = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) neighbours += mask[i + dy * columns + dx];
      }
      if (neighbours >= 5) support[i] = 1;
    }
  }
  periods.sort((a, b) => a - b);
  return { ok, reason: local && !distributed ? 'limited' : 'ready', score, width, height, columns, rows, support, bounds, step, broadDetail,
    period: periods[Math.floor(periods.length / 2)] };
}

function cameraMatte(image, pad) {
  const { width, height, data } = image;
  const matte = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x, u = (x + 0.5) / width, v = (y + 0.5) / height;
      if (!pad) {
        const radius = Math.hypot((u - 0.5) / 0.50, (v - 0.5) / 0.50);
        matte[i] = clamp((1 - radius) / 0.08, 0, 1);
        continue;
      }
      const alpha = padWeight(pad, u, v);
      if (!alpha) continue;
      const k = 4 * i, sum = data[k] + data[k + 1] + data[k + 2];
      const lit = clamp((sum - 0.88 * pad.minIntensity) / (0.22 * pad.minIntensity), 0, 1);
      if (pad.neutral) {
        const upper = Number.isFinite(pad.maxIntensity) ? clamp((1.05 * pad.maxIntensity - sum) / (0.10 * pad.maxIntensity), 0, 1) : 1;
        matte[i] = alpha * lit * upper;
        continue;
      }
      const tint = Math.max(Math.abs(data[k] / (sum || 1) - pad.red) / 0.085,
        Math.abs(data[k + 1] / (sum || 1) - pad.green) / 0.065);
      matte[i] = alpha * lit * clamp((1.20 + 0.35 * alpha - tint) / 0.35, 0, 1);
    }
  }
  return matte;
}

// Doubled angles let the local ridge direction blend across cells, including
// the point where +90 and -90 degrees describe the same ridge.
function photoFlow(gray, matte, width, height, period) {
  const step = Math.max(3, Math.round(0.64 * period));
  const radius = Math.max(3, Math.round(0.85 * period));
  const columns = Math.ceil((width - 1) / step) + 1, rows = Math.ceil((height - 1) / step) + 1;
  const horizontal = new Float32Array(columns * rows), diagonal = new Float32Array(horizontal.length);
  const reversals = new Float32Array(horizontal.length);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) {
      const y = Math.min(height - 1, row * step), x = Math.min(width - 1, col * step);
      let xx = 0, yy = 0, xy = 0, mass = 0, netX = 0, netY = 0, totalGradient = 0;
      for (let py = Math.max(1, y - radius); py <= Math.min(height - 2, y + radius); py += 2) {
        for (let px = Math.max(1, x - radius); px <= Math.min(width - 2, x + radius); px += 2) {
          const i = py * width + px;
          const weight = Math.min(matte[i - 1], matte[i + 1], matte[i - width], matte[i + width]);
          const gx = (gray[i + 1] - gray[i - 1]) * 0.5, gy = (gray[i + width] - gray[i - width]) * 0.5;
          xx += weight * gx * gx;
          yy += weight * gy * gy;
          xy += weight * gx * gy;
          netX += weight * gx;
          netY += weight * gy;
          totalGradient += weight * (Math.abs(gx) + Math.abs(gy));
          mass += weight;
        }
      }
      // Remove the slope of the illumination before estimating the direction.
      // A dim ridge can run across a much stronger gradient from the flash.
      if (mass > 0) {
        xx -= netX * netX / mass;
        yy -= netY * netY / mass;
        xy -= netX * netY / mass;
      }
      const energy = Math.max(0, xx + yy) + 0.25 * mass || 1;
      horizontal[row * columns + col] = (xx - yy) / energy;
      diagonal[row * columns + col] = 2 * xy / energy;
      // Across ridges the intensity rises and falls. Along a silhouette or a
      // smooth lighting gradient, even a strong gradient points just one way.
      const balance = totalGradient > 0 ? 1 - (Math.abs(netX) + Math.abs(netY)) / totalGradient : 0;
      reversals[row * columns + col] = clamp((balance - 0.08) / 0.68, 0, 1);
    }
  }
  return { horizontal, diagonal, reversals, columns, rows, step };
}

// The camera records uneven illumination on curved skin. Remove its local
// average and scale the remaining, photographed detail continuously. Detection
// tiles decide the review grade only; their shapes must never appear in a print.
export function enhanceThumbPhoto(image, assessment, pad = null) {
  if (!assessment.ok) throw new Error('A detailed fingerprint photograph is required.');
  const { width, height } = image, stride = width + 1;
  const scale = 0.5 * (width / assessment.width + height / assessment.height);
  const period = clamp(assessment.period * scale, 3, 70);
  const gray = smoothLuminance(image);
  const matte = cameraMatte(image, pad);
  const flow = photoFlow(gray, matte, width, height, period);
  const mass = summedArea(matte, width, height);
  const weighted = new Float32Array(gray.length);
  const ridgeConfidence = new Float32Array(gray.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!matte[i]) continue;
      const gx = x / flow.step, gy = y / flow.step;
      const a = sample(flow.horizontal, flow.columns, flow.rows, gx, gy);
      const b = sample(flow.diagonal, flow.columns, flow.rows, gx, gy);
      const strength = Math.hypot(a, b);
      ridgeConfidence[i] = Math.sqrt(strength) * sample(flow.reversals, flow.columns, flow.rows, gx, gy);
      if (strength > 0.02) {
        const angle = 0.5 * Math.atan2(b, a);
        const dx = -0.30 * period * Math.sin(angle), dy = 0.30 * period * Math.cos(angle);
        const w1 = sample(matte, width, height, x + dx, y + dy);
        const w2 = sample(matte, width, height, x - dx, y - dy);
        const along = w1 * (sample(gray, width, height, x + dx, y + dy) - gray[i])
          + w2 * (sample(gray, width, height, x - dx, y - dy) - gray[i]);
        weighted[i] = matte[i] * (gray[i] + 0.30 * strength * along);
      } else weighted[i] = matte[i] * gray[i];
    }
  }
  const light = summedArea(weighted, width, height);
  const detail = new Float32Array(gray.length);
  const lightRadius = Math.max(3, Math.round(1.12 * period));
  for (let y = 0; y < height; y++) {
    const top = Math.max(0, y - lightRadius), bottom = Math.min(height, y + lightRadius + 1);
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!matte[i]) continue;
      const left = Math.max(0, x - lightRadius), right = Math.min(width, x + lightRadius + 1);
      const area = rectangleSum(mass, stride, left, top, right, bottom);
      detail[i] = weighted[i] / matte[i] - rectangleSum(light, stride, left, top, right, bottom) / area;
      weighted[i] = matte[i] * detail[i] ** 2;
    }
  }
  const power = summedArea(weighted, width, height);
  const powerRadius = Math.ceil(2.15 * period);
  const tone = new Uint8ClampedArray(gray.length), opacity = new Uint8ClampedArray(gray.length);
  const cropLeft = pad?.x > 0, cropRight = pad && pad.x + pad.width < 1 - 1e-6;
  const cropTop = pad?.y > 0, cropBottom = pad && pad.y + pad.height < 1 - 1e-6;
  for (let y = 0; y < height; y++) {
    const top = Math.max(0, y - powerRadius), bottom = Math.min(height, y + powerRadius + 1);
    const areaHeight = (cropBottom ? y + powerRadius + 1 : bottom) - (cropTop ? y - powerRadius : top);
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (!matte[i]) continue;
      const left = Math.max(0, x - powerRadius), right = Math.min(width, x + powerRadius + 1);
      const area = rectangleSum(mass, stride, left, top, right, bottom);
      const energy = Math.max(0, rectangleSum(power, stride, left, top, right, bottom) / area);
      // Where framing removed background, the missing neighbours are still
      // background. Fade the curved silhouette before its shadow becomes ink.
      const areaWidth = (cropRight ? x + powerRadius + 1 : right) - (cropLeft ? x - powerRadius : left);
      const coverage = area / (areaWidth * areaHeight);
      const edge = clamp((coverage - 0.82) / 0.17, 0, 1);
      // Bright skin can retain a weak signal in the direction of the ridges.
      // Leave the noise floor high wherever the gradients have no alignment.
      const confidence = ridgeConfidence[i];
      const noiseFloor = 2.15 - 1.30 * confidence;
      const signal = energy / (energy + noiseFloor * noiseFloor);
      tone[i] = 127.5 * (1 + Math.tanh((detail[i] / (0.64 * Math.sqrt(energy) + noiseFloor) + 0.12) / 0.63));
      opacity[i] = 255 * matte[i] * edge * signal * (0.30 + 0.70 * confidence);
    }
  }
  return { width, height, tone, opacity };
}

// A photographed ink impression already has a high-contrast paper background.
export function enhanceRidges(image, assessment) {
  if (!assessment.ok) throw new Error('A detailed fingerprint photograph is required.');
  const { width, height } = image;
  const { bounds, columns, rows, support, step } = assessment;
  const limited = assessment.reason === 'limited';
  const scaleX = width / assessment.width, scaleY = height / assessment.height;
  const radius = Math.max(4, Math.round(assessment.period * (scaleX + scaleY) / 2));
  const gray = smoothLuminance(image, limited);
  const sum = summedArea(gray, width, height);
  const squares = summedArea(gray, width, height, true);
  const left = Math.max(0, Math.floor((bounds.left - 1) * step * scaleX));
  const top = Math.max(0, Math.floor((bounds.top - 1) * step * scaleY));
  const right = Math.min(width, Math.ceil((bounds.right + 2) * step * scaleX));
  const bottom = Math.min(height, Math.ceil((bounds.bottom + 2) * step * scaleY));
  const outWidth = right - left, outHeight = bottom - top;
  const tone = new Uint8ClampedArray(outWidth * outHeight);
  const opacity = new Uint8ClampedArray(tone.length);
  for (let y = top; y < bottom; y++) {
    const y0 = Math.max(0, y - radius), y1 = Math.min(height, y + radius + 1);
    for (let x = left; x < right; x++) {
      const gx = (x + 0.5) / (scaleX * step) - 0.5, gy = (y + 0.5) / (scaleY * step) - 0.5;
      const weight = sample(support, columns, rows, gx, gy);
      if (weight === 0) continue;
      const x0 = Math.max(0, x - radius), x1 = Math.min(width, x + radius + 1);
      const area = (y1 - y0) * (x1 - x0);
      const mean = rectangleSum(sum, width + 1, x0, y0, x1, y1) / area;
      const meanSquare = rectangleSum(squares, width + 1, x0, y0, x1, y1) / area;
      const deviation = Math.sqrt(Math.max(0, meanSquare - mean * mean));
      const dest = (y - top) * outWidth + x - left;
      const sourceValue = gray[y * width + x];
      const difference = sourceValue - mean;
      const detailTone = clamp(137 + difference * 121 / Math.max(limited ? 1.8 : 2.4, deviation), 0, 255);
      const contrast = clamp((deviation - 0.9) / 2.6, 0, 1);
      tone[dest] = detailTone;
      opacity[dest] = 255 * weight * contrast;
    }
  }
  return { width: outWidth, height: outHeight, tone, opacity };
}

export function paintImpression(impression, inverted = false) {
  const { width, height, tone, opacity } = impression;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < tone.length; i++) {
    const ink = inverted ? tone[i] : 255 - tone[i];
    const value = 255 - ink * opacity[i] / 255;
    data[4 * i] = data[4 * i + 1] = data[4 * i + 2] = value;
    data[4 * i + 3] = 255;
  }
  return { width, height, data };
}
