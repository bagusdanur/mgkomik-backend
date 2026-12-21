const test = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { _test } = require('../josei.js');

const { compositeWithFallback } = _test;

// Patch merah 100% buram supaya mudah diverifikasi di pixel hasil composite.
async function redPatch(width = 60, height = 30) {
  return sharp({ create: { width, height, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } })
    .png()
    .toBuffer();
}

async function strip(height, width = 400) {
  return sharp({ create: { width, height, channels: 3, background: { r: 10, g: 10, b: 10 } } })
    .jpeg()
    .toBuffer();
}

async function pixelAt(buf, x, y) {
  const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
  const idx = (y * info.width + x) * info.channels;
  return { r: data[idx], g: data[idx + 1], b: data[idx + 2] };
}

test('strip manhwa >16383px tidak lagi mengembalikan gambar mentah tanpa patch', async () => {
  const raw = await strip(20000);
  const patch = await redPatch();
  const composites = [{ input: patch, left: 20, top: 100 }];

  const result = await compositeWithFallback(raw, composites, 'image/jpeg', 'test.jpg');

  // Dulu: WebP melempar "too large for the WebP format" → buffer === raw (watermark bocor).
  assert.notEqual(result.buffer, raw, 'buffer harus hasil composite, bukan gambar mentah');
  assert.equal(result.contentType, 'image/jpeg');
  assert.ok(result.buffer.length > 0);

  const px = await pixelAt(result.buffer, 40, 110);
  assert.ok(px.r > 200 && px.g < 80 && px.b < 80, `patch merah harus menutupi area itu, dapat ${JSON.stringify(px)}`);
});

test('gambar normal tetap dikirim sebagai WebP', async () => {
  const raw = await strip(1200);
  const patch = await redPatch();
  const result = await compositeWithFallback(raw, [{ input: patch, left: 10, top: 10 }], 'image/jpeg', 'normal.jpg');

  assert.equal(result.contentType, 'image/webp');
  const px = await pixelAt(result.buffer, 30, 20);
  assert.ok(px.r > 200 && px.g < 80 && px.b < 80);
});
