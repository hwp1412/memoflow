'use strict';

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function normalizeDragBox(startPoint, endPoint, pageBox, { minPx = 8, minNorm = 0.005 } = {}) {
  if (!startPoint || !endPoint || !pageBox) return null;
  const sx = Number(startPoint.x);
  const sy = Number(startPoint.y);
  const ex = Number(endPoint.x);
  const ey = Number(endPoint.y);
  const left = Number(pageBox.left);
  const top = Number(pageBox.top);
  const width = Number(pageBox.width);
  const height = Number(pageBox.height);
  if (![sx, sy, ex, ey, left, top, width, height].every(Number.isFinite)) return null;
  if (width <= 0 || height <= 0) return null;

  const x1 = clamp(Math.min(sx, ex), left, left + width);
  const x2 = clamp(Math.max(sx, ex), left, left + width);
  const y1 = clamp(Math.min(sy, ey), top, top + height);
  const y2 = clamp(Math.max(sy, ey), top, top + height);

  if ((x2 - x1) < minPx || (y2 - y1) < minPx) return null;

  const x = round4(clamp((x1 - left) / width, 0, 1));
  const y = round4(clamp((y1 - top) / height, 0, 1));
  const w = round4(clamp((x2 - x1) / width, 0, 1 - x));
  const h = round4(clamp((y2 - y1) / height, 0, 1 - y));
  if (w <= minNorm || h <= minNorm) return null;
  return { x, y, w, h };
}

function computeCanvasCropRect(normRect, canvasWidth, canvasHeight) {
  const cw = Math.floor(Number(canvasWidth));
  const ch = Math.floor(Number(canvasHeight));
  if (!normRect || !Number.isFinite(cw) || !Number.isFinite(ch) || cw <= 0 || ch <= 0) return null;
  const x = Number(normRect.x);
  const y = Number(normRect.y);
  const w = Number(normRect.w);
  const h = Number(normRect.h);
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;

  const sx = clamp(Math.floor(x * cw), 0, cw - 1);
  const sy = clamp(Math.floor(y * ch), 0, ch - 1);
  const sw = clamp(Math.round(w * cw), 1, cw - sx);
  const sh = clamp(Math.round(h * ch), 1, ch - sy);
  return { sx, sy, sw, sh };
}

function sanitizeFolderSegment(name) {
  const cleaned = String(name == null ? '' : name)
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  return cleaned || 'PDF';
}

function buildRegionAttachmentName(page, date = new Date()) {
  const pageNum = Math.max(1, Math.floor(Number(page) || 1));
  const d = date instanceof Date ? date : new Date(date);
  const ymd = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
  const hms = `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  return `pdf-p${pageNum}-${ymd}-${hms}.png`;
}

function decodeBase64Png(dataUrl) {
  const raw = String(dataUrl || '');
  const prefix = /^data:image\/png;base64,/i;
  if (!prefix.test(raw)) return null;
  const b64 = raw.replace(prefix, '').trim();
  if (!b64) return null;
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (typeof atob === 'function') {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  return null;
}

async function cropPageCanvasToPngBytes(pageEl, normRect, { doc = pageEl?.ownerDocument || globalThis.document } = {}) {
  const srcCanvas = pageEl?.querySelector?.('.canvasWrapper canvas')
    || pageEl?.querySelector?.('canvas')
    || null;
  if (!srcCanvas || !(srcCanvas.width > 0) || !(srcCanvas.height > 0)) return null;
  const crop = computeCanvasCropRect(normRect, srcCanvas.width, srcCanvas.height);
  if (!crop || !doc || typeof doc.createElement !== 'function') return null;

  const outCanvas = doc.createElement('canvas');
  outCanvas.width = crop.sw;
  outCanvas.height = crop.sh;
  const ctx = outCanvas.getContext?.('2d');
  if (!ctx || typeof ctx.drawImage !== 'function') return null;
  ctx.drawImage(srcCanvas, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, crop.sw, crop.sh);

  if (typeof outCanvas.toBlob === 'function') {
    const blob = await new Promise(resolve => {
      try {
        outCanvas.toBlob(result => resolve(result || null), 'image/png');
      } catch {
        resolve(null);
      }
    });
    if (blob && typeof blob.arrayBuffer === 'function') {
      const ab = await blob.arrayBuffer();
      return new Uint8Array(ab);
    }
  }
  if (typeof outCanvas.toDataURL === 'function') {
    return decodeBase64Png(outCanvas.toDataURL('image/png'));
  }
  return null;
}

module.exports = {
  normalizeDragBox,
  computeCanvasCropRect,
  sanitizeFolderSegment,
  buildRegionAttachmentName,
  decodeBase64Png,
  cropPageCanvasToPngBytes,
};
