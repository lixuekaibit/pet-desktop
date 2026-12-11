import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);

const VIDEO_IN = path.resolve('assets/generated/task_lantern.mp4');
const VIDEO_OUT = path.resolve('assets/sprites/task_lantern.webm');
const SPRITES_DIR = path.resolve('assets/sprites');
const TMP_RAW = '/tmp/pet-vid-raw';
const TMP_KEYED = '/tmp/pet-vid-keyed';

/**
 * Remove pure black background via border flood-fill + remove disconnected corner checkerboard specks.
 * Preserves dark hair, dark scythe, and dark lantern filigree inside the character silhouette!
 */
function keyBlackBackground(rgba, width, height) {
  const total = width * height;
  const bg = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const isBlack = (idx) => {
    const p = idx * 4;
    return rgba[p] < 18 && rgba[p + 1] < 18 && rgba[p + 2] < 18;
  };

  const push = (idx) => {
    if (bg[idx] === 1) return;
    if (isBlack(idx)) {
      bg[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < width; x++) {
    push(x);
    push((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    push(y * width);
    push(y * width + (width - 1));
  }

  while (head < tail) {
    const idx = queue[head++];
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) push(idx - 1);
    if (x < width - 1) push(idx + 1);
    if (y > 0) push(idx - width);
    if (y < height - 1) push(idx + width);
  }

  // Connected component filtering on foreground to remove tiny floating checkerboard specks in corners
  const visited = new Uint8Array(total);
  const compQueue = new Int32Array(total);
  for (let i = 0; i < total; i++) {
    if (bg[i] === 1 || visited[i] === 1) continue;
    let cHead = 0;
    let cTail = 0;
    visited[i] = 1;
    compQueue[cTail++] = i;
    while (cHead < cTail) {
      const idx = compQueue[cHead++];
      const x = idx % width;
      const y = (idx - x) / width;
      const neighbors = [];
      if (x > 0) neighbors.push(idx - 1);
      if (x < width - 1) neighbors.push(idx + 1);
      if (y > 0) neighbors.push(idx - width);
      if (y < height - 1) neighbors.push(idx + width);
      for (const n of neighbors) {
        if (bg[n] === 0 && visited[n] === 0) {
          visited[n] = 1;
          compQueue[cTail++] = n;
        }
      }
    }
    // Discard small disconnected background specks (< 320px) unless they are bright green spirit wisps!
    if (cTail < 320) {
      let greenPixels = 0;
      for (let k = 0; k < cTail; k++) {
        const p = compQueue[k] * 4;
        if (rgba[p + 1] > rgba[p] + 22 && rgba[p + 1] > 75) greenPixels++;
      }
      if (greenPixels < cTail * 0.35) {
        for (let k = 0; k < cTail; k++) bg[compQueue[k]] = 1;
      }
    }
  }

  // Apply alpha + 1px soft anti-aliased edge feather on dark outline pixels bordering background
  for (let i = 0; i < total; i++) {
    if (bg[i] === 1) {
      rgba[i * 4 + 3] = 0;
    }
  }
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      if (bg[i] === 1) continue;
      if (bg[i - 1] === 1 || bg[i + 1] === 1 || bg[i - width] === 1 || bg[i + width] === 1) {
        const p = i * 4;
        const lum = Math.max(rgba[p], rgba[p + 1], rgba[p + 2]);
        if (lum < 48) {
          rgba[p + 3] = Math.round((lum / 48) * 210);
        }
      }
    }
  }
}

async function generateDepthMap(rgba, width, height, outPath) {
  const dist = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) dist[i] = rgba[i * 4 + 3] > 30 ? 999 : 0;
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
  const out = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) {
    const ny = y / height;
    for (let x = 0; x < width; x++) {
      const nx = x / width;
      const i = y * width + x;
      const a = rgba[i * 4 + 3] / 255;
      if (a < 0.05) {
        out[i] = 0;
        continue;
      }
      const pillow = Math.min(1, dist[i] / (width * 0.07));
      const head = Math.exp(-Math.pow((nx - 0.36) / 0.14, 2) - Math.pow((ny - 0.21) / 0.14, 2)) * 0.45;
      const torso = Math.exp(-Math.pow((nx - 0.40) / 0.22, 2) - Math.pow((ny - 0.45) / 0.22, 2)) * 0.34;
      const val = Math.max(0.08, Math.min(1, 0.22 + pillow * 0.26 + head + torso));
      out[i] = Math.round(val * a * 255);
    }
  }
  await sharp(out, { raw: { width, height, channels: 1 } })
    .blur(12)
    .png({ compressionLevel: 9 })
    .toFile(outPath);
}

async function main() {
  await fs.rm(TMP_RAW, { recursive: true, force: true });
  await fs.rm(TMP_KEYED, { recursive: true, force: true });
  await fs.mkdir(TMP_RAW, { recursive: true });
  await fs.mkdir(TMP_KEYED, { recursive: true });

  console.log('1. Extracting cropped square frames from task_lantern.mp4...');
  // Crop x=270, y=0, w=1250, h=1080 -> pad top=85, bottom=85 -> 1250x1250 -> scale 768x768
  await execFileAsync('ffmpeg', [
    '-y',
    '-v',
    'error',
    '-i',
    VIDEO_IN,
    '-vf',
    'crop=1250:1080:270:0,pad=1250:1250:0:85:black,scale=768:768:flags=lanczos',
    `${TMP_RAW}/frame_%04d.png`,
  ]);

  const frames = (await fs.readdir(TMP_RAW)).filter((f) => f.endsWith('.png')).sort();
  console.log(`2. Keying ${frames.length} video frames (border flood-fill + speck removal)...`);

  // Process frames in small parallel batches of 8 for speed
  for (let i = 0; i < frames.length; i += 8) {
    const batch = frames.slice(i, i + 8);
    await Promise.all(
      batch.map(async (f) => {
        const { data, info } = await sharp(path.join(TMP_RAW, f))
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true });
        keyBlackBackground(data, info.width, info.height);
        await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } })
          .png({ compressionLevel: 4 })
          .toFile(path.join(TMP_KEYED, f));
      })
    );
  }

  console.log('3. Encoding transparent VP9 WebM -> assets/sprites/task_lantern.webm...');
  await execFileAsync('ffmpeg', [
    '-y',
    '-v',
    'error',
    '-framerate',
    '24',
    '-i',
    `${TMP_KEYED}/frame_%04d.png`,
    '-c:v',
    'libvpx-vp9',
    '-pix_fmt',
    'yuva420p',
    '-b:v',
    '1400k',
    '-deadline',
    'good',
    '-cpu-used',
    '4',
    '-auto-alt-ref',
    '0',
    VIDEO_OUT,
  ]);

  console.log('4. Building pixel-aligned 1024x1024 base_idle.png & base_depth.png from video frame 0...');
  // Extract frame 0 at full 1024x1024 so idle -> video transition is 100% seamless!
  const frame0Path = '/tmp/pet-frame0-1024.png';
  await execFileAsync('ffmpeg', [
    '-y',
    '-v',
    'error',
    '-i',
    VIDEO_IN,
    '-vframes',
    '1',
    '-vf',
    'crop=1250:1080:270:0,pad=1250:1250:0:85:black,scale=1024:1024:flags=lanczos',
    frame0Path,
  ]);
  const f0 = await sharp(frame0Path).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  keyBlackBackground(f0.data, f0.info.width, f0.info.height);
  await sharp(f0.data, { raw: { width: 1024, height: 1024, channels: 4 } })
    .png({ compressionLevel: 9 })
    .toFile(path.join(SPRITES_DIR, 'base_idle.png'));

  await generateDepthMap(f0.data, 1024, 1024, path.join(SPRITES_DIR, 'base_depth.png'));

  console.log('5. Cleaning floating crows from expr_rest.png...');
  // Keep ONLY the main character connected component in expr_rest.png (removes all sky crows)
  const restPath = path.join(SPRITES_DIR, 'expr_rest.png');
  const restRaw = await sharp(restPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const rw = restRaw.info.width;
  const rh = restRaw.info.height;
  const rData = restRaw.data;
  const rVisited = new Uint8Array(rw * rh);
  const rQueue = new Int32Array(rw * rh);
  let largestComp = null;
  let largestSize = 0;

  for (let i = 0; i < rw * rh; i++) {
    if (rVisited[i] || rData[i * 4 + 3] < 24) continue;
    let h = 0;
    let t = 0;
    rVisited[i] = 1;
    rQueue[t++] = i;
    while (h < t) {
      const idx = rQueue[h++];
      const x = idx % rw;
      const y = (idx - x) / rw;
      if (x > 0 && !rVisited[idx - 1] && rData[(idx - 1) * 4 + 3] >= 24) { rVisited[idx - 1] = 1; rQueue[t++] = idx - 1; }
      if (x < rw - 1 && !rVisited[idx + 1] && rData[(idx + 1) * 4 + 3] >= 24) { rVisited[idx + 1] = 1; rQueue[t++] = idx + 1; }
      if (y > 0 && !rVisited[idx - rw] && rData[(idx - rw) * 4 + 3] >= 24) { rVisited[idx - rw] = 1; rQueue[t++] = idx - rw; }
      if (y < rh - 1 && !rVisited[idx + rw] && rData[(idx + rw) * 4 + 3] >= 24) { rVisited[idx + rw] = 1; rQueue[t++] = idx + rw; }
    }
    if (t > largestSize) {
      largestSize = t;
      largestComp = rQueue.slice(0, t);
    }
  }
  const keepMask = new Uint8Array(rw * rh);
  if (largestComp) {
    for (let k = 0; k < largestComp.length; k++) keepMask[largestComp[k]] = 1;
    for (let i = 0; i < rw * rh; i++) {
      if (!keepMask[i]) rData[i * 4 + 3] = 0;
    }
  }
  await sharp(rData, { raw: { width: rw, height: rh, channels: 4 } })
    .png({ compressionLevel: 9 })
    .toFile(restPath);

  await fs.rm(TMP_RAW, { recursive: true, force: true });
  await fs.rm(TMP_KEYED, { recursive: true, force: true });
  await fs.rm(frame0Path, { force: true });
  await fs.rm(path.join(SPRITES_DIR, '_vid_start.png'), { force: true });
  await fs.rm(path.join(SPRITES_DIR, '_vid_mid.png'), { force: true });

  console.log('All media finalized successfully!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
