import { readFileSync } from 'node:fs';
import { inflateSync, deflateSync } from 'node:zlib';
import { optimalZlib } from './deflate.mjs';
import { decodePng, filterImage } from './png.mjs';

// 1. tiny sanity cases
for (const s of ['', 'a', 'aaaaaaaaaaaaaaaaaaaaaaaa', 'hello hello hello world world', 'abc'.repeat(5000)]) {
  const data = new Uint8Array(Buffer.from(s));
  const z = optimalZlib(data, { iterations: 2, chain: 16 });
  const back = new Uint8Array(inflateSync(Buffer.from(z)));
  const ok = back.length === data.length && back.every((b, i) => b === data[i]);
  console.log(`len ${String(data.length).padStart(6)}  mine ${String(z.length).padStart(7)}  zlib9 ${String(deflateSync(data,{level:9}).length).padStart(7)}  roundtrip ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}
// 2. real filtered image data
const img = decodePng(new Uint8Array(readFileSync('../kit/practice/input/i001/image.png')));
const raw = filterImage(img.rgba, img.width, img.height, 4, 'minsum');
console.log('\nreal raw bytes:', raw.length);
for (const chain of [8, 32]) {
  const t0 = Date.now();
  const z = optimalZlib(raw, { iterations: 2, chain });
  const ms = Date.now() - t0;
  const back = new Uint8Array(inflateSync(Buffer.from(z)));
  const ok = back.length === raw.length && back.every((b, i) => b === raw[i]);
  const z9 = deflateSync(raw, { level: 9, memLevel: 9 }).length;
  console.log(`chain ${String(chain).padStart(3)}  mine ${z.length}  zlib9 ${z9}  ratio ${(z.length/z9).toFixed(4)}  ${ms}ms  roundtrip ${ok?'OK':'FAIL'}`);
}
