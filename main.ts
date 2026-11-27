// png-squeeze entry: rewrite every screenshot under /input/<id>/image.png as the smallest lossless PNG
// this program can write, at /output/<id>/image.png. The squeezing itself lives in squeeze.mjs (colour
// forms and per-row filterings screened by zlib, the lightest re-deflated at level 9); png.mjs is the
// PNG reader/writer. Everything is a fixed function of the pixels — no clock, no randomness, no
// network — so two runs of this program write byte-identical answers.
//
// Local run on the kit's practice set:
//   mkdir -p out && MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './png.mjs';
import { squeezePng } from './squeeze.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeezePng(image.rgba, image.width, image.height));
}
