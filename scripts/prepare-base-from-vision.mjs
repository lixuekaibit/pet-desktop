import path from 'node:path';
import sharp from 'sharp';

const INPUT = path.resolve('assets/sprites/vision_cutout.png');
const OUT_BASE = path.resolve('assets/sprites/base_idle.png');
const OUT_DEPTH = path.resolve('assets/sprites/base_depth.png');
const OUT_DEBUG = path.resolve('assets/sprites/_debug_grid.png');

async function main() {
  const { data, info } = await sharp(INPUT).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info; // 2720 x 1530

  // Helper: softly erase a polygon or ellipse region
  const eraseRectSoft = (x0, y0, x1, y1, feather = 14) => {
    for (let y = Math.max(0, y0 - feather); y < Math.min(height, y1 + feather); y++) {
      for (let x = Math.max(0, x0 - feather); x < Math.min(width, x1 + feather); x++) {
        const dx = x < x0 ? x0 - x : x > x1 ? x - x1 : 0;
        const dy = y < y0 ? y0 - y : y > y1 ? y - y1 : 0;
        const d = Math.hypot(dx, dy);
        if (d < feather) {
          const factor = d / feather;
          const p = (y * width + x) * 4 + 3;
          data[p] = Math.round(data[p] * factor);
        }
      }
    }
  };

  // 1. Remove static hanging chain below scythe hook (x ~ 600..655, y ~ 455..940)
  eraseRectSoft(580, 465, 675, 960, 12);

  // 2. Remove static bottom-left lantern (x ~ 440..860, y ~ 910..1530)
  // Carefully preserve the character's white robe on the right (starts around x ~ 780..850)
  for (let y = 910; y < height; y++) {
    // Robe left edge slopes gently from x=780 at y=910 to x=830 at y=1200, then x=790 at y=1530
    const robeBoundary = y < 1200 ? 785 : 785 - (y - 1200) * 0.05;
    for (let x = 400; x < Math.min(width, Math.ceil(robeBoundary + 18)); x++) {
      const p = (y * width + x) * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      // Erase everything to the left of robeBoundary, and right near boundary erase dark/green lantern pixels
      if (x < robeBoundary - 14) {
        data[p + 3] = 0;
      } else if (x < robeBoundary + 14) {
        // Keep bright white/light-teal robe pixels, erase dark bronze or bright neon green lantern pixels
        const isDarkOrGreenLantern = (r < 95 && b < 110) || (g > r + 45 && g > b + 20);
        if (isDarkOrGreenLantern) {
          data[p + 3] = 0;
        }
      }
    }
  }

  // Also erase tiny lantern filigree sticking slightly right of 785 around y=920..1080 if dark
  for (let y = 910; y < 1120; y++) {
    for (let x = 770; x < 890; x++) {
      const p = (y * width + x) * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum < 85 && g >= r - 10) {
        data[p + 3] = 0;
      }
    }
  }

  // 3. Remove the detached flying black crow on the right (x ~ 1630..2100, y ~ 550..1010)
  // Her shin/leg runs diagonally from (1500, 880) down to (1800, 1280)
  for (let y = 540; y < 1020; y++) {
    for (let x = 1540; x < 2120; x++) {
      const p = (y * width + x) * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      // Crow is very dark blue-black (lum < 82); preserve bright skin highlights & warm skin
      const isSkinOrHighlight = (r > 125 && r > b + 12) || lum > 150;
      if (!isSkinOrHighlight && (x > 1775 || lum < 92)) {
        data[p + 3] = 0;
      }
    }
  }

  // Crop a tight balanced region around character + scythe: x=[360..2100] (1740px), y=[0..1530]
  // Step 1: extract & pad to exact 1740x1740 square; Step 2: resize to exact 1024x1024
  const cropLeft = 360;
  const cropTop = 0;
  const cropW = 1740;
  const cropH = 1530;
  const padTop = 90;
  const padBottom = 120;

  const squaredBuf = await sharp(data, { raw: { width, height, channels: 4 } })
    .extract({ left: cropLeft, top: cropTop, width: cropW, height: cropH })
    .extend({
      top: padTop,
      bottom: padBottom,
      left: 0,
      right: 0,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png()
    .toBuffer();

  const cleanedPng = await sharp(squaredBuf)
    .resize(1024, 1024, { fit: 'fill' })
    .png({ compressionLevel: 9 })
    .toBuffer();

  await sharp(cleanedPng).toFile(OUT_BASE);

  // Generate smooth 2.5D depth map from base_idle.png
  const baseRaw = await sharp(cleanedPng).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const bw = baseRaw.info.width;
  const bh = baseRaw.info.height;
  const rgba = baseRaw.data;

  const dist = new Float32Array(bw * bh);
  for (let i = 0; i < bw * bh; i++) {
    dist[i] = rgba[i * 4 + 3] > 30 ? 999 : 0;
  }
  for (let y = 1; y < bh - 1; y++) {
    for (let x = 1; x < bw - 1; x++) {
      const i = y * bw + x;
      if (dist[i] === 0) continue;
      dist[i] = Math.min(dist[i], dist[i - 1] + 1, dist[i - bw] + 1, dist[i - bw - 1] + 1.414);
    }
  }
  for (let y = bh - 2; y >= 1; y--) {
    for (let x = bw - 2; x >= 1; x--) {
      const i = y * bw + x;
      if (dist[i] === 0) continue;
      dist[i] = Math.min(dist[i], dist[i + 1] + 1, dist[i + bw] + 1, dist[i + bw + 1] + 1.414);
    }
  }

  const depthBuf = Buffer.alloc(bw * bh);
  for (let y = 0; y < bh; y++) {
    const ny = y / bh;
    for (let x = 0; x < bw; x++) {
      const nx = x / bw;
      const i = y * bw + x;
      const alpha = rgba[i * 4 + 3] / 255;
      if (alpha < 0.05) {
        depthBuf[i] = 0;
        continue;
      }
      const pillow = Math.min(1, dist[i] / (bw * 0.075));
      const head = Math.exp(-Math.pow((nx - 0.36) / 0.14, 2) - Math.pow((ny - 0.21) / 0.14, 2)) * 0.50;
      const torso = Math.exp(-Math.pow((nx - 0.38) / 0.20, 2) - Math.pow((ny - 0.44) / 0.20, 2)) * 0.38;
      const knees = Math.exp(-Math.pow((nx - 0.58) / 0.20, 2) - Math.pow((ny - 0.58) / 0.18, 2)) * 0.44;
      const bladeBack = nx > 0.45 && ny < 0.35 ? 0.24 : 0;
      const val = Math.max(0.08, Math.min(1, 0.22 + pillow * 0.26 + head + torso + knees - bladeBack));
      depthBuf[i] = Math.round(val * alpha * 255);
    }
  }

  await sharp(depthBuf, { raw: { width: bw, height: bh, channels: 1 } })
    .blur(12)
    .png({ compressionLevel: 9 })
    .toFile(OUT_DEPTH);

  // Create debug overlay with 10% UV grid lines so we can verify eye/hook/hand UV coordinates
  let gridSvg = `<svg width="1024" height="1024" xmlns="http://www.w3.org/2000/svg">`;
  for (let i = 1; i < 10; i++) {
    const pos = Math.round((i / 10) * 1024);
    gridSvg += `<line x1="${pos}" y1="0" x2="${pos}" y2="1024" stroke="rgba(255,0,0,0.45)" stroke-width="1"/>`;
    gridSvg += `<line x1="0" y1="${pos}" x2="1024" y2="${pos}" stroke="rgba(255,0,0,0.45)" stroke-width="1"/>`;
    gridSvg += `<text x="${pos + 4}" y="20" fill="#ff3333" font-size="18" font-family="monospace">0.${i}</text>`;
    gridSvg += `<text x="6" y="${pos - 4}" fill="#ff3333" font-size="18" font-family="monospace">0.${i}</text>`;
  }
  gridSvg += `</svg>`;

  await sharp(cleanedPng)
    .composite([{ input: Buffer.from(gridSvg), top: 0, left: 0 }])
    .png()
    .toFile(OUT_DEBUG);

  console.log('Generated base_idle.png, base_depth.png, and _debug_grid.png');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
