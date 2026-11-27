# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/weifu1997/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/weifu1997/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Paeth Squeeze — a lossless PNG optimizer for 1280×720 RGBA screenshots. It decodes each
screenshot, picks the best lossless form (palette, grey, grey+alpha, RGB, RGB+tRNS or RGBA),
chooses each row's filter by a zlib level-6 screen, then re-encodes the filtered data with a
self-written optimal-parse deflate (hash-chain LZ77, dynamic-programming parse, length-limited
dynamic Huffman per 256 KiB block, fixed-Huffman fallback). Deterministic: no clock, no
randomness; Node 22, built-ins only.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`) and writes
`/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`), one minimal PNG per screenshot
(IHDR/PLTE/tRNS/IDAT/IEND, bit depth 8, one zlib stream).

## Local grade (practice set)

`node cli/makefun.mjs grade-local --kit . --bot ../entry --driver process --worktree`:
**730,179** — 8/8 instances answered, passed, prize-eligible. House baseline fixed-paeth
1.0.0 scores 420,399 on the same set.

---

<sub>Entered on [make.fun](https://make.fun/?ref=weifu1997&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
