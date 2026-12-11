#!/usr/bin/env node
/**
 * Generate consistent painted anime expression variants from assets/generated/base_idle_magenta.jpg
 * using your own API key (supports Gemini API and OpenAI-compatible Image Edit API).
 *
 * Usage (Gemini):
 *   GEMINI_API_KEY="your-key" npm run gen-expressions
 *   (Optional: GEMINI_IMAGE_MODEL="gemini-2.5-flash-image" or "gemini-3-pro-image-preview")
 *
 * Usage (OpenAI / OpenAI-compatible):
 *   OPENAI_API_KEY="your-key" npm run gen-expressions
 *   (Optional: OPENAI_BASE_URL="https://api.openai.com/v1" OPENAI_IMAGE_MODEL="gpt-image-1")
 *
 * Generate only specific expressions:
 *   GEMINI_API_KEY="..." node scripts/generate-expressions.mjs giggle angry
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const REF_PATH = path.resolve('assets/generated/base_idle_magenta.jpg');
const OUT_DIR = path.resolve('assets/generated');

const COMMON_CONSTRAINTS = [
  'Keep the EXACT same 1:1 square framing, character scale, seated position on the giant ornate scythe, hair, cat ears, flower hairpin, right arm resting on the scythe, barefoot legs, and warm peach skin tone pixel-for-pixel aligned with the reference image.',
  'Keep the background 100% flat, uniform, solid pure magenta (#FF00FF) with crisp anime lineart edges and zero magenta glow on the character.',
  'Preserve the EXACT anime illustration style, shading, and brushwork of the reference image.',
].join(' ');

const EXPRESSION_PROMPTS = {
  expr_giggle: `Edit the reference anime character into a playful "covering mouth laughing with her LEFT hand" (左手捂嘴笑) pose. ${COMMON_CONSTRAINTS} Move her LEFT arm (on the viewer's right side, currently resting on her knee) smoothly upward from her left shoulder so her left hand and matching white-and-teal Chinese sleeve naturally cover her mouth while giggling. Ensure she has ONLY two hands total by cleanly removing her resting left hand from her knee. Change her eyes into happy squinting smiling crescents with soft rosy cheek blush.`,
  expr_confused: `Edit the reference anime character into a puzzled/confused (困惑) facial expression. ${COMMON_CONSTRAINTS} Keep both arms and body in the exact same position, changing ONLY her face: raise her left eyebrow and furrow her right eyebrow slightly, widen her teal eyes in confusion, and change her mouth into a small puzzled wavy/o shape.`,
  expr_rest: `Edit the reference anime character into a peaceful resting/sleeping (休息) facial expression. ${COMMON_CONSTRAINTS} Keep both arms and body in the exact same position, changing ONLY her face: gently close both eyes with serene downward-curving sleeping eyelashes, soften her eyebrows, and give her a calm relaxed tiny smile.`,
  expr_angry: `Edit the reference anime character into an angry/annoyed (生气) facial expression. ${COMMON_CONSTRAINTS} Keep both arms and body in the exact same position, changing ONLY her face: angle both eyebrows sharply downward toward the nose bridge, narrow her teal eyes into a fierce pouty glare, add subtle cheek flush, and change her mouth into an annoyed frown.`,
};

async function generateWithGemini(refBytes, prompt, outFile) {
  const apiKey = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
  const isVertexExpress = apiKey.startsWith('AQ.');
  const url = process.env.GEMINI_BASE_URL
    ? `${process.env.GEMINI_BASE_URL.replace(/\/$/, '')}/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`
    : isVertexExpress
      ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`
      : `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            { inline_data: { mime_type: 'image/jpeg', data: refBytes.toString('base64') } },
            { text: prompt },
          ],
        },
      ],
      generationConfig: {
        responseModalities: ['IMAGE'],
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }

  const json = await res.json();
  const parts = json.candidates?.[0]?.content?.parts || [];
  const imgPart = parts.find((p) => p.inlineData?.data || p.inline_data?.data);
  if (!imgPart) {
    throw new Error(`No image returned by Gemini: ${JSON.stringify(json).slice(0, 300)}`);
  }

  const b64 = imgPart.inlineData?.data || imgPart.inline_data?.data;
  const mime = imgPart.inlineData?.mimeType || imgPart.inline_data?.mime_type || 'image/png';
  const ext = mime.includes('jpeg') || mime.includes('jpg') ? '.jpg' : '.png';
  const finalPath = outFile.replace(/\.[^.]+$/, ext);
  await fs.writeFile(finalPath, Buffer.from(b64, 'base64'));
  return finalPath;
}

async function generateWithOpenAI(refBytes, prompt, outFile) {
  const apiKey = process.env.OPENAI_API_KEY;
  const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const model = process.env.OPENAI_IMAGE_MODEL || 'gpt-image-1';
  const url = `${baseUrl}/images/edits`;

  const form = new FormData();
  form.append('model', model);
  form.append('prompt', prompt);
  form.append('size', '1024x1024');
  form.append('image', new Blob([refBytes], { type: 'image/jpeg' }), 'base_idle_magenta.jpg');

  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`OpenAI HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }

  const json = await res.json();
  const item = json.data?.[0];
  if (item?.b64_json) {
    await fs.writeFile(outFile, Buffer.from(item.b64_json, 'base64'));
    return outFile;
  }
  if (item?.url) {
    const imgRes = await fetch(item.url);
    const buf = Buffer.from(await imgRes.arrayBuffer());
    await fs.writeFile(outFile, buf);
    return outFile;
  }
  throw new Error(`No image data returned by OpenAI: ${JSON.stringify(json).slice(0, 300)}`);
}

async function main() {
  const hasGemini = Boolean(process.env.GEMINI_API_KEY);
  const hasOpenAI = Boolean(process.env.OPENAI_API_KEY);

  if (!hasGemini && !hasOpenAI) {
    console.error('Please set GEMINI_API_KEY or OPENAI_API_KEY before running this script.');
    console.error('Example (Gemini): GEMINI_API_KEY="AIza..." npm run gen-expressions');
    console.error('Example (OpenAI): OPENAI_API_KEY="sk-..." npm run gen-expressions');
    process.exit(1);
  }

  await fs.mkdir(OUT_DIR, { recursive: true });
  const refBytes = await fs.readFile(REF_PATH);

  const requested = process.argv.slice(2).map((s) => (s.startsWith('expr_') ? s : `expr_${s}`));
  const keys = requested.length > 0 ? requested.filter((k) => EXPRESSION_PROMPTS[k]) : Object.keys(EXPRESSION_PROMPTS);

  if (keys.length === 0) {
    console.error('No valid expressions selected. Valid names: giggle, confused, rest, angry');
    process.exit(1);
  }

  const provider = hasGemini ? 'Gemini' : 'OpenAI';
  console.log(`Generating ${keys.length} expression sprites via ${provider}...`);

  for (const key of keys) {
    const outFile = path.join(OUT_DIR, `${key}.png`);
    console.log(`-> Generating ${key}...`);
    const saved = hasGemini
      ? await generateWithGemini(refBytes, EXPRESSION_PROMPTS[key], outFile)
      : await generateWithOpenAI(refBytes, EXPRESSION_PROMPTS[key], outFile);
    console.log(`   Saved: ${saved}`);
  }

  console.log('Running chroma-key sprite post-processing...');
  const { stdout } = await execFileAsync(process.execPath, [path.resolve('scripts/process-assets.mjs')]);
  if (stdout) process.stdout.write(stdout);
  console.log('Done! Restart npm start to see your new painted expressions.');
}

main().catch((err) => {
  console.error('Generation failed:', err.message);
  process.exit(1);
});
