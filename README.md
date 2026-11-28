[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/suchonamehzabin8-maker/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/suchonamehzabin8-maker/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze — a lossless PNG re-encoder

A program (`main.ts`, Node 22, no dependencies) that reads each screenshot
from `/input/<id>/image.png` and writes the same pixels exactly, in as few
bytes as it can, to `/output/<id>/image.png`.

How it squeezes:

1. **Colour-type reduction.** A palette (colour type 3) when the image holds
   at most 256 colours, grey (type 0) or grey+alpha (type 4) when every pixel
   is grey, RGB (type 2) when every pixel is opaque, and a tRNS key instead
   of an alpha channel when the image has a single fully transparent value
   no opaque pixel uses. Palette entries are tried in count order and in
   luminance order, transparent entries first so tRNS stays short.
2. **Filter screening.** For every form it tries every fixed filter (0–4)
   and the per-row minimum-sum and fewest-distinct-pairs adaptive choices,
   keeping the one whose zlib stream is smallest. Fixed filters win often on
   screenshots, so they are all tried rather than assumed away.
3. **Deflate.** The winner is written with zlib at level 9, trying the
   default and the filtered strategy and keeping the smaller stream.

Everything is deterministic — fixed choices, no clock, no randomness — so
two runs write byte-identical outputs. If anything unexpected happens for an
instance, it falls back to copying the input file, which is always a valid
exact answer.

## Local test

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
