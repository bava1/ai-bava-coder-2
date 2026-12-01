const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { mkdirSync } = require('node:fs');
const { app, nativeImage, safeStorage } = require('electron/main');
const { NvidiaKeyStore } = require('../dist/backend/providers/keys/provider-key-store.cjs');
const { NvidiaProvider, nvidiaVisionModel } = require('../dist/backend/providers/adapters/nvidia/nvidia-provider.cjs');

const profile = resolve(process.argv[2]);
const credential = process.argv[3];
mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);

app.whenReady().then(async () => {
  const apiKey = process.env.NVIDIA_API_KEY || (credential && await new NvidiaKeyStore(resolve(credential), safeStorage).read());
  assert(apiKey, 'No NVIDIA credential is configured for this probe.');
  const width = 64;
  const size = width * width * 4;
  const pixels = Buffer.alloc(size);
  for (let i = 0; i < size; i += 4) { pixels[i] = 255; pixels[i + 3] = 255; }
  const png = nativeImage.createFromBitmap(pixels, { width, height: width }).toPNG().toString('base64');
  const provider = new NvidiaProvider();
  const signal = AbortSignal.timeout(50_000);
  const messages = [{ role: 'user', content: [
    { type: 'text', text: 'What is the solid color of this image? Reply with just the English color word.' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png } },
  ] }];
  let answer = '';
  for await (const delta of provider.stream({ model: nvidiaVisionModel, messages, apiKey, signal })) answer += delta;
  assert(/\bblue\b/i.test(answer), 'NVIDIA did not identify the synthetic blue image.');
  console.log('PASS live NVIDIA Super VL: accepted inline PNG and identified its solid blue color');
  app.exit(0);
}).catch((error) => {
  console.error('Live NVIDIA vision probe failed: ' + (typeof error?.code === 'string' ? error.code + ' · ' : '') + error.message);
  app.exit(1);
});
