# png-squeeze

An entry for make.fun's bounty **"Squeeze screenshots into the smallest PNG, 27 November 2026"**
([png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127)).

`main.ts` reads each 1280x720 RGBA screenshot from `/input/<id>/image.png` and writes the smallest
lossless PNG it can to `/output/<id>/image.png`, using only Node 22 built-ins.

## How it works

The house baseline writes colour type 6 with a fixed Paeth filter throughout. This entry searches the
three choices that change a PNG's size while keeping every channel of every pixel exact:

1. **The form** - a palette (type 3, transparent entries first so `tRNS` stays short, ordered by count
   or by luminance) when the image holds at most 256 colours; grey (type 0) or grey+alpha (type 4) when
   every pixel is grey; RGB (type 2) or RGBA (type 6) otherwise. Where a single fully transparent value
   that no opaque pixel uses covers every non-opaque pixel, a `tRNS` key replaces a whole alpha channel.
2. **The filter** - every row unfiltered, every row one fixed filter, or each row its own by one of three
   heuristics: minimum-sum (PNG spec section 12.8), fewest distinct neighbouring byte pairs, or brute
   force, which weighs all five filters by deflating the row against the 32 KiB already written.
3. **The deflate** - the best few survivors are re-deflated under several zlib levels, memory levels and
   strategies, because level 9 is not always the smallest.

Every candidate is built and measured; the smallest whole file wins.

## Determinism

The harness executes each entry twice and rejects any byte difference. This program reads no clock, no
environment variable as a source of variation, and no file outside `/input`. Its search is exhaustive
rather than time-boxed, so both executions write identical bytes.

## Licence

MIT (`LICENSE`). `png.mjs` is make.fun's own PNG codec from the competition kit, MIT, reused under the
terms in `NOTICE`.
