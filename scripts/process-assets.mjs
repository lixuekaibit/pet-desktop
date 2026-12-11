import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const GENERATED_DIR = path.resolve('assets/generated');
const SPRITES_DIR = path.resolve('assets/sprites');

function isMagentaCore(r, g, b) {
  const rbMin = Math.min(r, b);
  const magentaStrength = rbMin - g;
  return r > 155 && b > 155 && g < 125 && magentaStrength > 55 && Math.abs(r - b) < 75;
}

function magentaScore(r, g, b) {
  const rbMin = Math.min(r, b);
  const diff = rbMin - g;
  const balance = 1 - Math.min(1, Math.abs(r - b) / 140);
  if (diff <= 0) return 0;
  return Math.max(0, Math.min(1, ((diff - 22) / 115) * balance));
}

async function chromaKeyMagenta(inputPath, outputPath, targetSize) {
  const { data, info } = await sharp(inputPath)
    .ensureAlpha()
    .resize(targetSize, targetSize, { fit: 'contain', background: { r: 255, g: 0, b: 255, alpha: 1 } })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { width, height } = info;
  const total = width * height;
  const bgMask = new Uint8Array(total);
  const queue = new Int32Array(total);
  let qHead = 0;
  let qTail = 0;

  const enqueue = (idx) => {
    if (bgMask[idx] !== 0) return;
    const p = idx * 4;
    if (isMagentaCore(data[p], data[p + 1], data[p + 2])) {
      bgMask[idx] = 1;
      queue[qTail++] = idx;
    }
  };

  // Seed flood-fill from borders
  for (let x = 0; x < width; x++) {
    enqueue(x);
    enqueue((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    enqueue(y * width);
    enqueue(y * width + (width - 1));
  }

  while (qHead < qTail) {
    const idx = queue[qHead++];
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) enqueue(idx - 1);
    if (x < width - 1) enqueue(idx + 1);
    if (y > 0) enqueue(idx - width);
    if (y < height - 1) enqueue(idx + width);
  }

  // Also clear interior magenta cutouts (scythe holes, lantern filigree, between hair/arms)
  for (let i = 0; i < total; i++) {
    if (bgMask[i] === 1) continue;
    const p = i * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    if (r > 175 && b > 175 && g < 95 && Math.abs(r - b) < 60 && Math.min(r, b) - g > 85) {
      bgMask[i] = 1;
    }
  }

  // Soft edge feathering + magenta despill on pixels bordering background
  const edgeDist = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (bgMask[i] === 1) {
      data[i * 4 + 3] = 0;
      edgeDist[i] = 0;
    } else {
      edgeDist[i] = 255;
    }
  }

  for (let pass = 1; pass <= 3; pass++) {
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = y * width + x;
        if (edgeDist[idx] <= pass) continue;
        if (
          edgeDist[idx - 1] === pass - 1 ||
          edgeDist[idx + 1] === pass - 1 ||
          edgeDist[idx - width] === pass - 1 ||
          edgeDist[idx + width] === pass - 1
        ) {
          edgeDist[idx] = pass;
        }
      }
    }
  }

  for (let i = 0; i < total; i++) {
    const d = edgeDist[i];
    if (d >= 1 && d <= 3) {
      const p = i * 4;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      const score = magentaScore(r, g, b);
      if (score > 0.08) {
        const keep = Math.max(0, Math.min(1, 1 - score * (d === 1 ? 1.25 : d === 2 ? 0.75 : 0.35)));
        data[p + 3] = Math.round(255 * keep);
        // Despill magenta from R and B channels
        const neutral = Math.min(255, g + 18);
        const spill = Math.min(1, score * 1.1);
        data[p] = Math.round(r * (1 - spill) + Math.min(r, neutral) * spill);
        data[p + 2] = Math.round(b * (1 - spill) + Math.min(b, neutral) * spill);
      }
    }
  }

  // Remove stray 1px floating specs
  const alphaCopy = new Uint8Array(total);
  for (let i = 0; i < total; i++) alphaCopy[i] = data[i * 4 + 3];
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x;
      if (alphaCopy[idx] === 0) continue;
      let neighbors = 0;
      if (alphaCopy[idx - 1] > 40) neighbors++;
      if (alphaCopy[idx + 1] > 40) neighbors++;
      if (alphaCopy[idx - width] > 40) neighbors++;
      if (alphaCopy[idx + width] > 40) neighbors++;
      if (neighbors === 0) {
        data[idx * 4 + 3] = 0;
      }
    }
  }

  await sharp(data, { raw: { width, height, channels: 4 } })
    .png({ compressionLevel: 9 })
    .toFile(outputPath);

  return { data, width, height };
}

async function generateSmoothDepthMap(rgbaData, width, height, outputPath) {
  // Build a smooth, tear-free 2.5D depth map from silhouette + character anatomical depth prior
  const depth = new Float32Array(width * height);

  // 1. Approximate inward distance from transparent edge (4-pass chamfer)
  const dist = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    dist[i] = rgbaData[i * 4 + 3] > 30 ? 999 : 0;
  }
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      if (dist[i] === 0) continue;
      dist[i] = Math.min(dist[i], dist[i - 1] + 1, dist[i - width] + 1, dist[i - width - 1] + 1.414);
    }
  }
  for (let y = height - 2; y >= 1; y--) {
    for (let x = width - 2; x >= 1; x--) {
      const i = y * width + x;
      if (dist[i] === 0) continue;
      dist[i] = Math.min(dist[i], dist[i + 1] + 1, dist[i + width] + 1, dist[i + width + 1] + 1.414);
    }
  }

  for (let y = 0; y < height; y++) {
    const ny = y / height;
    for (let x = 0; x < width; x++) {
      const nx = x / width;
      const i = y * width + x;
      const alpha = rgbaData[i * 4 + 3] / 255;
      if (alpha < 0.05) {
        depth[i] = 0;
        continue;
      }

      // Soft pillow inflation from silhouette edge
      const pillow = Math.min(1, dist[i] / (width * 0.08));

      // Anatomical 3D depth blobs (head/face, torso/hands, front knees, background scythe blade)
      const headDist = Math.hypot((nx - 0.43) / 0.16, (ny - 0.25) / 0.16);
      const headBump = Math.exp(-headDist * headDist * 1.6) * 0.48;

      const torsoDist = Math.hypot((nx - 0.45) / 0.22, (ny - 0.48) / 0.22);
      const torsoBump = Math.exp(-torsoDist * torsoDist * 1.4) * 0.36;

      const kneeDist = Math.hypot((nx - 0.56) / 0.22, (ny - 0.66) / 0.18);
      const kneeBump = Math.exp(-kneeDist * kneeDist * 1.5) * 0.42;

      // Scythe top-right blade sits further back
      const bladeMask = nx > 0.52 && ny < 0.36 ? 0.22 : 0;

      const val = Math.max(0.08, Math.min(1, 0.24 + pillow * 0.28 + headBump + torsoBump + kneeBump - bladeMask));
      depth[i] = val * alpha;
    }
  }

  const out = Buffer.alloc(width * height);
  for (let i = 0; i < width * height; i++) {
    out[i] = Math.round(Math.max(0, Math.min(255, depth[i] * 255)));
  }

  await sharp(out, { raw: { width, height, channels: 1 } })
    .blur(12)
    .png({ compressionLevel: 9 })
    .toFile(outputPath);
}

async function main() {
  await fs.mkdir(SPRITES_DIR, { recursive: true });
  const files = await fs.readdir(GENERATED_DIR);
  const targets = files.filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f) && !f.startsWith('base_idle_magenta'));

  for (const file of targets) {
    const baseName = file.replace(/\.[^.]+$/, '');
    const inputPath = path.join(GENERATED_DIR, file);
    const outputPath = path.join(SPRITES_DIR, `${baseName}.png`);
    const size = baseName === 'lantern' ? 512 : 1024;
    console.log(`Processing ${file} -> ${baseName}.png (${size}x${size})`);
    const result = await chromaKeyMagenta(inputPath, outputPath, size);

    if (baseName === 'base_idle') {
      const depthPath = path.join(SPRITES_DIR, 'base_depth.png');
      console.log('Generating smooth 2.5D depth map -> base_depth.png');
      await generateSmoothDepthMap(result.data, result.width, result.height, depthPath);
    }
  }

  console.log('All sprites processed successfully.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
