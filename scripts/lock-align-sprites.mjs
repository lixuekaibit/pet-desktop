import path from 'node:path';
import sharp from 'sharp';

const SPRITES_DIR = path.resolve('assets/sprites');
const GEN_DIR = path.resolve('assets/generated');
const BASE_PATH = path.join(SPRITES_DIR, 'base_idle.png');

// Downsample alpha channel to 128x128 for ultra-fast, sub-pixel accurate silhouette registration
async function loadMask128(input) {
  const { data } = await sharp(input)
    .resize(128, 128, { fit: 'fill' })
    .extractChannel('alpha')
    .raw()
    .toBuffer({ resolveWithObject: true });
  return data;
}

function findBestTransform(refMask, srcMask) {
  let best = { score: -1, scale: 1, dx: 0, dy: 0 };

  // Coarse search over scale [0.88 .. 1.12] and translation [-16 .. +16] in 128px space
  for (let s = 0.88; s <= 1.12; s += 0.015) {
    for (let dy = -14; dy <= 14; dy += 2) {
      for (let dx = -14; dx <= 14; dx += 2) {
        let inter = 0;
        let union = 0;
        // Focus on upper 80% (head, torso, scythe, legs) to ignore minor bottom hem differences
        for (let y = 6; y < 106; y++) {
          const sy = Math.round((y - 64 - dy) / s + 64);
          for (let x = 4; x < 124; x++) {
            const sx = Math.round((x - 64 - dx) / s + 64);
            const r = refMask[y * 128 + x] > 40 ? 1 : 0;
            const m = sx >= 0 && sx < 128 && sy >= 0 && sy < 128 && srcMask[sy * 128 + sx] > 40 ? 1 : 0;
            if (r & m) inter++;
            if (r | m) union++;
          }
        }
        const iou = union > 0 ? inter / union : 0;
        if (iou > best.score) {
          best = { score: iou, scale: s, dx, dy };
        }
      }
    }
  }

  // Fine search around best
  const c = { ...best };
  for (let s = c.scale - 0.02; s <= c.scale + 0.02; s += 0.004) {
    for (let dy = c.dy - 2; dy <= c.dy + 2; dy += 0.5) {
      for (let dx = c.dx - 2; dx <= c.dx + 2; dx += 0.5) {
        let inter = 0;
        let union = 0;
        for (let y = 6; y < 106; y++) {
          const sy = Math.round((y - 64 - dy) / s + 64);
          for (let x = 4; x < 124; x++) {
            const sx = Math.round((x - 64 - dx) / s + 64);
            const r = refMask[y * 128 + x] > 40 ? 1 : 0;
            const m = sx >= 0 && sx < 128 && sy >= 0 && sy < 128 && srcMask[sy * 128 + sx] > 40 ? 1 : 0;
            if (r & m) inter++;
            if (r | m) union++;
          }
        }
        const iou = union > 0 ? inter / union : 0;
        if (iou > best.score) {
          best = { score: iou, scale: s, dx, dy };
        }
      }
    }
  }

  // Convert 128px offset to 1024px offset
  return {
    score: best.score,
    scale: best.scale,
    dx1024: Math.round(best.dx * 8),
    dy1024: Math.round(best.dy * 8),
  };
}

async function applyTransform1024(inputBuf, { scale, dx1024, dy1024 }) {
  const newSize = Math.round(1024 * scale);
  const scaled = await sharp(inputBuf)
    .resize(newSize, newSize, { kernel: 'lanczos3' })
    .ensureAlpha()
    .png()
    .toBuffer();

  const offsetX = Math.round((1024 - newSize) / 2 + dx1024);
  const offsetY = Math.round((1024 - newSize) / 2 + dy1024);

  // Extract visible intersection region cleanly onto 1024x1024 canvas
  const srcLeft = Math.max(0, -offsetX);
  const srcTop = Math.max(0, -offsetY);
  const dstLeft = Math.max(0, offsetX);
  const dstTop = Math.max(0, offsetY);
  const copyW = Math.min(newSize - srcLeft, 1024 - dstLeft);
  const copyH = Math.min(newSize - srcTop, 1024 - dstTop);

  const cropped = await sharp(scaled)
    .extract({ left: srcLeft, top: srcTop, width: copyW, height: copyH })
    .png()
    .toBuffer();

  return sharp({
    create: {
      width: 1024,
      height: 1024,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: cropped, left: dstLeft, top: dstTop }])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

async function main() {
  const baseMask = await loadMask128(BASE_PATH);
  const baseRaw = await sharp(BASE_PATH).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

  // Soft feathered face mask centered on her face in base_idle.png (x=345, y=195, rx=58, ry=64)
  const faceMaskSvg = `<svg width="1024" height="1024" xmlns="http://www.w3.org/2000/svg">
    <defs><filter id="fb"><feGaussianBlur stdDeviation="8"/></filter></defs>
    <ellipse filter="url(#fb)" cx="348" cy="196" rx="54" ry="58" fill="#ffffff"/>
  </svg>`;
  const faceMask = await sharp(Buffer.from(faceMaskSvg)).extractChannel('alpha').raw().toBuffer();

  const jobs = [
    { name: 'expr_confused.png', faceOnly: true },
    { name: 'expr_rest.png', faceOnly: true },
    { name: 'expr_angry.png', faceOnly: true },
    { name: 'expr_giggle.png', faceOnly: false },
    { name: 'expr_stretch.png', faceOnly: false },
  ];

  for (const job of jobs) {
    const filePath = path.join(SPRITES_DIR, job.name);
    const srcBuf = await sharp(filePath).png().toBuffer();
    const srcMask = await loadMask128(srcBuf);
    const tf = findBestTransform(baseMask, srcMask);
    console.log(`${job.name}: IoU=${(tf.score * 100).toFixed(1)}% scale=${tf.scale.toFixed(3)} dx=${tf.dx1024} dy=${tf.dy1024}`);

    const alignedBuf = await applyTransform1024(srcBuf, tf);

    if (job.faceOnly) {
      // Composite ONLY the aligned real painted face onto base_idle.png -> 0.00px body/size change!
      const alignedRaw = await sharp(alignedBuf).ensureAlpha().raw().toBuffer();
      const out = Buffer.from(baseRaw.data);
      for (let i = 0; i < 1024 * 1024; i++) {
        const w = faceMask[i] / 255;
        if (w <= 0) continue;
        const p = i * 4;
        out[p] = Math.round(out[p] * (1 - w) + alignedRaw[p] * w);
        out[p + 1] = Math.round(out[p + 1] * (1 - w) + alignedRaw[p + 1] * w);
        out[p + 2] = Math.round(out[p + 2] * (1 - w) + alignedRaw[p + 2] * w);
      }
      await sharp(out, { raw: { width: 1024, height: 1024, channels: 4 } })
        .png({ compressionLevel: 9 })
        .toFile(filePath);
    } else {
      // For expr_giggle (raised left arm), use full silhouette-locked aligned sprite
      await sharp(alignedBuf).toFile(filePath);
    }
  }

  console.log('All expressions locked to base_idle.png!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
