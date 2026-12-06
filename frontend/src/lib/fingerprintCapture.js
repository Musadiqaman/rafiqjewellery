import { assessRidges, enhanceThumbPhoto, findThumbPad, paintImpression } from './fingerprint.js';

const MAX_SIDE = 1200;
const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fitCanvas(source, crop, probeSize = 0) {
  const { x, y, width, height } = crop;
  const scale = probeSize
    ? Math.min(1, probeSize / Math.min(width, height), (probeSize * 1.4) / Math.max(width, height))
    : Math.min(1, MAX_SIDE / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, x, y, width, height, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function pixels(canvas) {
  return canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height);
}

function grade(quality) {
  if (!quality.ok) return 0;
  return quality.reason === 'limited' ? 1 : 2;
}

function isBetter(next, best) {
  if (!best) return true;
  const difference = grade(next) - grade(best);
  if (difference) return difference > 0;
  if (Boolean(next.broadDetail) !== Boolean(best.broadDetail)) return Boolean(next.broadDetail);
  return next.score > best.score;
}

function checkSource(source, crop, pad) {
  const probes = [];
  const widths = new Set();
  let best;
  for (const size of [360, 230, 500]) {
    const canvas = fitCanvas(source, crop, size);
    if (widths.has(canvas.width)) continue;
    widths.add(canvas.width);
    const image = pixels(canvas);
    const quality = assessRidges(image, { pad });
    if (quality.ok) return quality;
    if (isBetter(quality, best)) best = quality;
    probes.push(image);
  }
  for (const image of probes) {
    const quality = assessRidges(image, { local: true, pad });
    if (quality.reason === 'ready') return quality;
    if (quality.ok && isBetter(quality, best)) best = quality;
  }
  return best;
}

function checkCanvas(canvas, pad) {
  return checkSource(canvas, { x: 0, y: 0, width: canvas.width, height: canvas.height }, pad);
}

function frameArea(source, guide) {
  const small = pixels(fitCanvas(source, guide, 74));
  const pad = findThumbPad(small);
  // An original colour or monochrome photo can be manually reviewed even if
  // the automatic check is unsure. An empty frame or a bare ink outline is not
  // offered as a usable thumb attachment.
  let surfacePixels = 0, tones = 0, sum = 0, squares = 0;
  for (let i = 0; i < small.data.length; i += 4) {
    if (pad && !pad.mask[i / 4]) continue;
    surfacePixels++;
    const v = 0.25 * small.data[i] + 0.62 * small.data[i + 1] + 0.13 * small.data[i + 2];
    if (v < 12 || v > 243) continue;
    tones++;
    sum += v;
    squares += v * v;
  }
  const n = tones || 1;
  const canKeepPhoto = Boolean(pad && !pad.neutral) || (tones > 0.42 * surfacePixels
    && squares / n - (sum / n) ** 2 > 18);
  const crop = pad ? {
    x: guide.x + pad.x * guide.width, y: guide.y + pad.y * guide.height,
    width: pad.width * guide.width, height: pad.height * guide.height,
  } : guide;
  return { crop, pad, canKeepPhoto };
}

function candidate(source, guide) {
  const { crop, pad, canKeepPhoto } = frameArea(source, guide);
  const canvas = fitCanvas(source, crop);
  let quality = checkCanvas(canvas, pad);
  if (!pad && quality.reason === 'limited') {
    // Without an outline a few isolated matches could belong to a patterned
    // background. Keep the actual photo available for manual review.
    quality = { ok: false, reason: 'framing', score: quality.score };
  }
  return { canvas, pad, canKeepPhoto, quality };
}

// Map the actual guide through CSS object-fit: cover, including the cropped-off
// parts of a wide camera stream. The same coordinates are used on capture.
export function guideCrop(video, oval) {
  const view = video.getBoundingClientRect();
  const guide = oval?.getBoundingClientRect();
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh || !view.width || !view.height || !guide?.width || !guide.height) return null;
  const scale = Math.max(view.width / vw, view.height / vh);
  const hiddenX = (vw - view.width / scale) / 2;
  const hiddenY = (vh - view.height / scale) / 2;
  return {
    x: hiddenX + (guide.left - view.left) / scale,
    y: hiddenY + (guide.top - view.top) / scale,
    width: guide.width / scale,
    height: guide.height / scale,
  };
}

export function checkLiveFrame(video, oval) {
  const crop = guideCrop(video, oval);
  if (!crop || video.readyState < 2) return null;
  // Evaluate the same crop and resampling as the saved frame so feedback
  // agrees with the review even when a narrow finger fills only half the oval.
  const frame = candidate(video, crop);
  if (frame.pad?.washedOut && frame.quality.reason === 'limited') return { ...frame.quality, reason: 'glare' };
  if (frame.pad?.closeUp && frame.quality.ok) return { ...frame.quality, reason: 'closeUp' };
  return frame.quality;
}

function centeredCrop(width, height, aspect, fraction = 1) {
  const cropWidth = Math.min(width, height * aspect) * fraction;
  const cropHeight = cropWidth / aspect;
  return { x: (width - cropWidth) / 2, y: (height - cropHeight) / 2, width: cropWidth, height: cropHeight };
}

async function readPhoto(blob, read) {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('This photo could not be opened. Try a JPEG photo.'));
      image.src = url;
    });
    return read(image);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Still capture timed out.')), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function better(a, b) {
  if (!a) return b;
  return isBetter(b.quality, a.quality) ? b : a;
}

export async function bestCameraFrame(video, oval, track, current) {
  let best;
  for (let i = 0; i < 3; i++) {
    if (i) await delay(100);
    if (!current()) return null;
    const crop = guideCrop(video, oval);
    if (!crop || video.readyState < 2) continue;
    best = better(best, candidate(video, crop));
  }

  // takePhoto can offer more detail than the video stream. Keep the best
  // actual video frame for cameras without still support or with slow shutters.
  if (track?.readyState === 'live' && typeof window.ImageCapture === 'function') {
    const vw = video.videoWidth, vh = video.videoHeight;
    const crop = guideCrop(video, oval);
    try {
      const photo = await withTimeout(new window.ImageCapture(track).takePhoto(), 2000);
      if (!current()) return null;
      const still = await readPhoto(photo, (image) => {
        const w = image.naturalWidth, h = image.naturalHeight;
        if (!crop || (w > h) !== (vw > vh)) return null;
        const visible = centeredCrop(w, h, vw / vh);
        const scale = visible.width / vw;
        return candidate(image, {
          x: visible.x + crop.x * scale, y: visible.y + crop.y * scale,
          width: crop.width * scale, height: crop.height * scale,
        });
      });
      if (still) best = better(best, still);
    } catch {
      // Some browsers expose the interface even when this track cannot take stills.
    }
  }
  if (!best) throw new Error('Camera frame unavailable. Try the close-up photo option.');
  return best;
}

export function fromCloseUp(file) {
  return readPhoto(file, (image) => {
    const w = image.naturalWidth, h = image.naturalHeight;
    // Start wide enough to retain a pad photographed sideways. If the finger
    // occupied only the centre of a landscape photo, also try an upright crop.
    const aspect = Math.max(0.78, Math.min(1.28, w / h));
    // The photo picker can return a tall, tightly framed fingertip. Inspect
    // the entire photo before trying any fallback that cuts off its ends.
    let best = candidate(image, { x: 0, y: 0, width: w, height: h });
    if (best.quality.ok) return best;
    if (aspect > 1) {
      best = better(best, candidate(image, centeredCrop(w, h, 0.8, 0.95)));
      if (best.quality.ok) return best;
    }
    return better(best, candidate(image, centeredCrop(w, h, aspect, 0.70)));
  });
}

function impressionCanvas(impression, inverted) {
  const { data, width, height } = paintImpression(impression, inverted);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d', { willReadFrequently: true }).putImageData(new ImageData(data, width, height), 0, 0);
  return canvas;
}

function blobOf(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Could not save the thumb image.')), type, quality);
  });
}

async function encode(canvas, photo = false) {
  if (!photo) {
    const png = await blobOf(canvas, 'image/png');
    if (png.size <= MAX_UPLOAD_BYTES) return png;
  }
  const jpeg = await blobOf(canvas, 'image/jpeg', 0.94);
  if (jpeg.size > MAX_UPLOAD_BYTES) throw new Error('The thumb image exceeds the 3 MB attachment limit.');
  return jpeg;
}

export async function finishImpression(frame) {
  const original = await encode(frame.canvas, true);
  let quality = frame.quality;
  if (!quality.ok) return { quality, original, canKeepPhoto: frame.canKeepPhoto };
  try {
    const image = pixels(frame.canvas);
    const impression = enhanceThumbPhoto(image, quality, frame.pad);
    const canvas = impressionCanvas(impression, false);
    if (quality.reason === 'ready') {
      const rendered = checkCanvas(canvas, frame.pad);
      if (rendered.reason !== 'ready') {
        quality = { ...quality, reason: 'limited', broadDetail: Boolean(quality.broadDetail && rendered.broadDetail) };
      }
    }
    return { quality, original, closeUp: Boolean(frame.pad?.closeUp), washedOut: Boolean(frame.pad?.washedOut),
      impression, blob: await encode(canvas) };
  } catch {
    return { quality: { ok: false, reason: 'detail' }, original, canKeepPhoto: frame.canKeepPhoto };
  }
}

export function changePolarity(impression, inverted) {
  return encode(impressionCanvas(impression, inverted));
}
