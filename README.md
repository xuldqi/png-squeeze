# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/xuldqi/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/xuldqi/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor for the make.fun "Squeeze screenshots into the smallest PNG" bounty. One program answers a whole set of 1280×720 screenshots: for each one it screens every pixel-exact way of writing the image — palette, grey, grey+alpha, RGB, tRNS-keyed and RGBA forms, each under fixed and per-row adaptive filterings — weighs them by deflating at zlib level 6, then re-deflates the lightest candidates at level 9 under several strategies, and also runs an optimal-parse deflater (hash-chain match search, shortest-path parse under a frequency cost model, length-limited Huffman codes) over the lightest candidate's data, keeping whichever stream is smallest. Every pixel, including the colour of fully transparent pixels, decodes exactly as it was.

## Run it

```sh
node main.ts   # reads /input/<id>/image.png, writes /output/<id>/image.png
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts   # local practice run
```

Requires Node.js 22 or later; standard library only, nothing to install. The program is a fixed function of the pixels — no clock, no randomness, no network — so two runs write byte-identical answers, well inside the set's 60-second wall.

## Layout

- `main.ts` — entrypoint: decode each screenshot, squeeze it, write the answer
- `png.mjs` — the PNG reader/writer: chunk framing and CRCs, the five row filters, decoding of colour types 0/2/3/4/6 to RGBA
- `squeeze.mjs` — the optimizer: image analysis, the colour forms (two palette orders, tRNS keying, channel reductions), the filter heuristics (fewest byte pairs) and the level-6 screen with a level-9 final
- `optdeflate.mjs` — the optimal-parse deflater: hash-chain match finding with extension-first counting, iterated shortest-path parsing, package-merge length-limited Huffman codes, emitting the smaller of a dynamic- and a fixed-Huffman block

## Licence

MIT — see `LICENSE`.
