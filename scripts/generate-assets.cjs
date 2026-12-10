const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function crc32(buf) {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c;
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) {
    crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

function makeChunk(type, data) {
  const len = data.length;
  const buf = Buffer.alloc(8 + len + 4);
  buf.writeUInt32BE(len, 0);
  buf.write(type, 4, 4, 'ascii');
  data.copy(buf, 8);
  const crcBuf = Buffer.alloc(4 + len);
  buf.copy(crcBuf, 0, 4, 8 + len);
  buf.writeUInt32BE(crc32(crcBuf), 8 + len);
  return buf;
}

function encodePNG(width, height, rgba) {
  const rowSize = 1 + width * 4;
  const rawData = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowSize;
    rawData[rowOff] = 0;
    rgba.copy(rawData, rowOff + 1, y * width * 4, (y + 1) * width * 4);
  }
  const compressed = zlib.deflateSync(rawData, { level: 9 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createSolidCategoryPNG(width, height, r, g, b) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = (x - width / 2) / (width / 2);
      const dy = (y - height / 2) / (height / 2);
      const dist = Math.min(1, Math.sqrt(dx * dx + dy * dy));
      const factor = 1 - 0.4 * dist;
      const off = (y * width + x) * 4;
      rgba[off] = Math.round(r * factor);
      rgba[off + 1] = Math.round(g * factor);
      rgba[off + 2] = Math.round(b * factor);
      rgba[off + 3] = 255;
    }
  }
  return encodePNG(width, height, rgba);
}

// Signed distance utilities for smooth antialiased vector rasterization
function distSegment(px, py, x1, y1, x2, y2) {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const lenSq = vx * vx + vy * vy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * vx + (py - y1) * vy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(px - (x1 + t * vx), py - (y1 + t * vy));
}

function sampleCubic(p0, p1, p2, p3, steps = 20) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const uu = u * u;
    const tt = t * t;
    const x = uu * u * p0[0] + 3 * uu * t * p1[0] + 3 * u * tt * p2[0] + tt * t * p3[0];
    const y = uu * u * p0[1] + 3 * uu * t * p1[1] + 3 * u * tt * p2[1] + tt * t * p3[1];
    pts.push([x, y]);
  }
  return pts;
}

function sampleQuad(p0, p1, p2, steps = 14) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const x = u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0];
    const y = u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1];
    pts.push([x, y]);
  }
  return pts;
}

function polylineSegments(pts, halfW) {
  const segs = [];
  for (let i = 0; i < pts.length - 1; i++) {
    segs.push([pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], halfW]);
  }
  return segs;
}

function sampleArcRight(cx, cy, r, a0, a1, steps = 16) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const a = a0 + ((a1 - a0) * i) / steps;
    pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return pts;
}

function buildApkSegments() {
  const segs = [];
  // Cloud outline (Design 1): bottom gap x=103..153
  const cloudPts = [
    [103, 158],
    [72, 158],
    ...sampleCubic([72, 158], [48, 158], [34, 140], [34, 120]),
    ...sampleCubic([34, 120], [34, 102], [47, 88], [64, 86]),
    ...sampleCubic([64, 86], [68, 70], [83, 60], [99, 63]),
    ...sampleCubic([99, 63], [110, 47], [132, 42], [151, 50]),
    ...sampleCubic([151, 50], [169, 57], [180, 74], [181, 93]),
    ...sampleCubic([181, 93], [204, 95], [222, 113], [222, 135]),
    ...sampleCubic([222, 135], [222, 149], [211, 158], [193, 158]),
    [153, 158],
  ];
  segs.push(...polylineSegments(cloudPts, 3.85));

  // Inner upper-right dome highlight arc
  const shinePts = sampleArcRight(139, 89, 26, -Math.PI / 2, 0, 14);
  segs.push(...polylineSegments(shinePts, 2.35));

  // Waveform + extending hollow arrow
  const bars = [
    [56, 126, 67, 126],
    [79, 118, 79, 134],
    [91, 107, 91, 145],
    [103, 95, 103, 147],
    [128, 81, 128, 152],
    [153, 98, 153, 147],
    [165, 108, 165, 144],
    [177, 118, 177, 134],
    [189, 126, 200, 126],
  ];
  for (const b of bars) segs.push([b[0], b[1], b[2], b[3], 3.45]);

  const arrowPts = [
    [115, 110],
    [115, 170],
    [99, 170],
    [128, 205],
    [157, 170],
    [141, 170],
    [141, 116],
  ];
  segs.push(...polylineSegments(arrowPts, 3.45));
  return segs;
}

function buildPwaSegments() {
  const segs = [];
  // Open-bottom cloud contour (Design 3)
  const cloudPts = [
    [67, 148],
    ...sampleCubic([67, 148], [47, 147], [35, 133], [35, 116]),
    ...sampleCubic([35, 116], [35, 100], [47, 86], [64, 84]),
    ...sampleCubic([64, 84], [68, 68], [83, 58], [99, 61]),
    ...sampleCubic([99, 61], [110, 45], [132, 40], [151, 49]),
    ...sampleCubic([151, 49], [168, 57], [179, 73], [180, 91]),
    ...sampleCubic([180, 91], [204, 93], [221, 111], [221, 132]),
    ...sampleCubic([221, 132], [221, 144], [211, 149], [195, 149]),
  ];
  segs.push(...polylineSegments(cloudPts, 3.65));

  // Outer angular/rounded outline brackets
  segs.push(...polylineSegments([[171, 58], [182, 58], ...sampleQuad([182, 58], [194, 58], [194, 70]), [194, 87]], 3.25));
  segs.push(...polylineSegments([[63, 158], [63, 172], ...sampleQuad([63, 172], [63, 184], [75, 184]), [103, 184]], 3.3));
  segs.push(...polylineSegments([[153, 184], [181, 184], ...sampleQuad([181, 184], [193, 184], [193, 172]), [193, 159]], 3.3));

  const bars = [
    [56, 124, 67, 124],
    [78, 115, 78, 133],
    [90, 103, 90, 145],
    [102, 88, 102, 149],
    [128, 73, 128, 152],
    [154, 98, 154, 148],
    [166, 105, 166, 143],
    [178, 115, 178, 133],
    [190, 124, 201, 124],
  ];
  for (const b of bars) segs.push([b[0], b[1], b[2], b[3], 3.35]);

  const arrowPts = [
    [115, 95],
    [115, 168],
    [99, 168],
    [128, 204],
    [157, 168],
    [141, 168],
    [141, 106],
  ];
  segs.push(...polylineSegments(arrowPts, 3.35));
  return segs;
}

function sampleNeonGradient(t) {
  // #00F0FF -> #298BFF -> #8F3BFF -> #FF1E7A
  const stops = [
    [0.0, 0, 240, 255],
    [0.33, 41, 139, 255],
    [0.67, 143, 59, 255],
    [1.0, 255, 30, 122],
  ];
  const clamped = Math.max(0, Math.min(1, t));
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (clamped <= b[0]) {
      const f = (clamped - a[0]) / (b[0] - a[0]);
      return [
        a[1] + (b[1] - a[1]) * f,
        a[2] + (b[2] - a[2]) * f,
        a[3] + (b[3] - a[3]) * f,
      ];
    }
  }
  return [255, 30, 122];
}

function renderDesignPNG(size, segments, { scale = 1, roundedCornerRadius = 0, roundMask = false, transparentBg = false } = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const invSize = 256 / size;
  const cx = 128;
  const cy = 128;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) * invSize;
      const py = (y + 0.5) * invSize;

      // Clip mask check
      let maskAlpha = 1;
      if (roundMask) {
        const dCircle = Math.hypot(px - cx, py - cy) - 126;
        maskAlpha = Math.max(0, Math.min(1, 0.5 - dCircle / invSize));
      } else if (roundedCornerRadius > 0) {
        const rx = 128 - roundedCornerRadius;
        const qx = Math.abs(px - cx) - rx;
        const qy = Math.abs(py - cy) - rx;
        const dBox = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - roundedCornerRadius;
        maskAlpha = Math.max(0, Math.min(1, 0.5 - dBox / invSize));
      }

      if (maskAlpha <= 0) continue;

      // Map coordinate back into unscaled 256x256 symbol space
      const sx = (px - cx) / scale + cx;
      const sy = (py - cy) / scale + cy;

      let minD = 9999;
      for (let i = 0; i < segments.length; i++) {
        const s = segments[i];
        const d = (distSegment(sx, sy, s[0], s[1], s[2], s[3]) - s[4]) * scale;
        if (d < minD) minD = d;
      }

      const off = (y * size + x) * 4;
      const tGrad = ((sx - 34) * 188 + (sy - 82) * 106) / (188 * 188 + 106 * 106);
      const [nr, ng, nb] = sampleNeonGradient(tGrad);

      const coreAlpha = Math.max(0, Math.min(1, 0.55 - minD / (invSize * 1.1)));
      const glowAlpha = minD > 0 ? Math.exp(-minD * 0.24) * 0.34 : 0.34;

      if (transparentBg) {
        const outA = Math.min(1, coreAlpha + glowAlpha) * maskAlpha;
        rgba[off] = Math.round(nr);
        rgba[off + 1] = Math.round(ng);
        rgba[off + 2] = Math.round(nb);
        rgba[off + 3] = Math.round(outA * 255);
      } else {
        // Dark obsidian radial backdrop
        const rDist = Math.min(1, Math.hypot((px - 128) / 170, (py - 102) / 170));
        const br = 20 * (1 - rDist) + 7 * rDist;
        const bg = 28 * (1 - rDist) + 10 * rDist;
        const bb = 47 * (1 - rDist) + 18 * rDist;

        const r1 = br + (nr - br) * glowAlpha;
        const g1 = bg + (ng - bg) * glowAlpha;
        const b1 = bb + (nb - bb) * glowAlpha;

        const rOut = r1 + (nr - r1) * coreAlpha;
        const gOut = g1 + (ng - g1) * coreAlpha;
        const bOut = b1 + (nb - b1) * coreAlpha;

        rgba[off] = Math.round(Math.min(255, rOut));
        rgba[off + 1] = Math.round(Math.min(255, gOut));
        rgba[off + 2] = Math.round(Math.min(255, bOut));
        rgba[off + 3] = Math.round(maskAlpha * 255);
      }
    }
  }

  return encodePNG(size, size, rgba);
}

const iconsDir = path.resolve(__dirname, '../public/icons');
const imagesDir = path.resolve(__dirname, '../public/images/cloud');
const resourcesDir = path.resolve(__dirname, '../resources');
const androidResDir = path.resolve(__dirname, '../android/app/src/main/res');

fs.mkdirSync(iconsDir, { recursive: true });
fs.mkdirSync(imagesDir, { recursive: true });
fs.mkdirSync(resourcesDir, { recursive: true });

const pwaSegments = buildPwaSegments();
const apkSegments = buildApkSegments();

// PWA Companion Icons (Design 3)
fs.writeFileSync(path.join(iconsDir, 'icon-192.png'), renderDesignPNG(192, pwaSegments, { scale: 0.94, roundedCornerRadius: 38 }));
fs.writeFileSync(path.join(iconsDir, 'icon-512.png'), renderDesignPNG(512, pwaSegments, { scale: 0.94, roundedCornerRadius: 100 }));
fs.writeFileSync(path.join(iconsDir, 'pwa-maskable-512.png'), renderDesignPNG(512, pwaSegments, { scale: 0.72, roundedCornerRadius: 0 }));
fs.writeFileSync(path.join(iconsDir, 'apple-touch-icon.png'), renderDesignPNG(180, pwaSegments, { scale: 0.90, roundedCornerRadius: 0 }));
fs.writeFileSync(path.resolve(__dirname, '../public/pwa-192x192.png'), renderDesignPNG(192, pwaSegments, { scale: 0.94, roundedCornerRadius: 38 }));

// Android APK Master & Pre-API-26 Legacy Mipmap Icons (Design 1)
fs.writeFileSync(path.join(resourcesDir, 'icon.png'), renderDesignPNG(512, apkSegments, { scale: 0.92, roundedCornerRadius: 0 }));

const mipmapSizes = {
  mdpi: [48, 108],
  hdpi: [72, 162],
  xhdpi: [96, 216],
  xxhdpi: [144, 324],
  xxxhdpi: [192, 432],
};

for (const [density, [legacyPx, fgPx]] of Object.entries(mipmapSizes)) {
  const dir = path.join(androidResDir, `mipmap-${density}`);
  if (fs.existsSync(dir)) {
    fs.writeFileSync(path.join(dir, 'ic_launcher.png'), renderDesignPNG(legacyPx, apkSegments, { scale: 0.90, roundedCornerRadius: 40 }));
    fs.writeFileSync(path.join(dir, 'ic_launcher_round.png'), renderDesignPNG(legacyPx, apkSegments, { scale: 0.86, roundMask: true }));
    fs.writeFileSync(path.join(dir, 'ic_launcher_foreground.png'), renderDesignPNG(fgPx, apkSegments, { scale: 0.62, transparentBg: true }));
  }
}

// Category images (Nasheed: Emerald, Love/Chill: Pink/Purple, Afrobeat: Amber/Gold, JTEC: Cyan/Indigo)
fs.writeFileSync(path.join(imagesDir, 'nasheed.jpg'), createSolidCategoryPNG(640, 400, 16, 185, 129));
fs.writeFileSync(path.join(imagesDir, 'love_chill.jpg'), createSolidCategoryPNG(640, 400, 236, 72, 153));
fs.writeFileSync(path.join(imagesDir, 'afrobeat.jpg'), createSolidCategoryPNG(640, 400, 245, 158, 11));
fs.writeFileSync(path.join(imagesDir, 'jtec_main.jpg'), createSolidCategoryPNG(640, 400, 6, 182, 212));

console.log('[generate-assets] Rendered Design 3 PWA PNGs and Design 1 Android legacy PNGs cleanly.');
