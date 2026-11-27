import { readFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';
import { optimalZlib } from './deflate.mjs';
import { decodePng, filterImage } from './png.mjs';
const img = decodePng(new Uint8Array(readFileSync('../kit/practice/input/i004/image.png')));
// grey form: 1 byte per pixel
const px = img.width * img.height;
const g = new Uint8Array(px);
for (let i = 0, p = 0; i < img.rgba.length; i += 4, p++) g[p] = img.rgba[i];
const raw = filterImage(g, img.width, img.height, 1, 'minsum');
const z9 = deflateSync(raw, { level: 9, memLevel: 9 }).length;
console.log('i004 grey raw', raw.length, 'zlib9', z9);
console.log('chain iter   bytes   ratio    ms');
for (const chain of [16, 32, 64, 128]) {
  for (const iterations of [1, 2, 4]) {
    const t0 = Date.now();
    const z = optimalZlib(raw, { iterations, chain });
    const ms = Date.now() - t0;
    const back = new Uint8Array(inflateSync(Buffer.from(z)));
    if (back.length !== raw.length) throw new Error('roundtrip length');
    console.log(String(chain).padStart(5), String(iterations).padStart(4), String(z.length).padStart(8), (z.length / z9).toFixed(4).padStart(8), String(ms).padStart(6));
  }
}
