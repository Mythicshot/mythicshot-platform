# Touch-up engine: specification

This is the contract for the two touch-up tools of the image editor, **Erase** and **Replace text**. The TypeScript in this folder (`erase.ts`, `text.ts`, `random.ts`, `constants.ts`) implements it for the browser; the desktop editor's Rust port implements it again, and both must give **the same bytes** for the same input. The fixtures in `test/fixtures/touch/` (format at the end) are the shared test: a port is correct when it reproduces every expected file and value exactly.

Constant names below (in `CAPITALS`) are the named exports of `constants.ts`, with their values repeated here for convenience. If a value here and in `constants.ts` ever disagree, `constants.ts` and the fixtures win, and this file has a bug.

## 0. Arithmetic rules

Everything is integer arithmetic, with these exact meanings:

| Notation | Meaning | Rust |
|---|---|---|
| `floorDiv(a, b)` | ⌊a / b⌋ for b > 0, rounding toward −∞ also for negative a | `a.div_euclid(b)` (b > 0) |
| `a >> s` | arithmetic shift right (rounds toward −∞) on a signed value | `>>` on `i32`/`i64` |
| `clamp(v, lo, hi)` | lo if v < lo, hi if v > hi, else v | `v.clamp(lo, hi)` |
| `imul`, `+` on the generator | wrapping 32-bit unsigned | `wrapping_mul`, `wrapping_add` on `u32` |

- **Width of intermediates.** Unless a step says "64-bit", every intermediate fits in a signed 32-bit integer (the ranges below guarantee it). Steps marked **64-bit** need `i64` in Rust; in TypeScript they are exact because all values stay below 2^53.
- **No floating point** is used anywhere except to round the caller's box (sections 1 and 8), and that uses only IEEE-754 double addition, `floor` and `ceil`, which are exact and identical in every engine. Clamp the double before converting it to an integer (a box edge may be 1e300).
- **Rounding half up** of a Q12 value to a level is `(v + FIXED_HALF) >> FIXED_SHIFT`.
- **Iteration order** is given wherever it can change a result. Where the text says the order does not matter, it provably does not (integer sums without overflow).

**Fixed point (Q12).** In the erase work buffer a channel level L (0–255) is stored as L × `FIXED_ONE` (4096). `FIXED_SHIFT` = 12, `FIXED_HALF` = 2048. Solver values are kept within `VALUE_MIN` = −255 × 4096 and `VALUE_MAX` = 510 × 4096.

**Pictures** are RGBA, 8 bits per channel, rows top to bottom, straight (not premultiplied) alpha. The data may be any byte array; only its values matter.

## 1. Erase: input and the patch

Input: picture (data, width `SW`, height `SH`), box (x, y, w, h as doubles), mode `lines` or `smooth`.

1. **Invalid input gives an empty patch** (x = y = w = h = 0, no data, never an error): `SW` or `SH` not a positive integer; data shorter than `SW × SH × 4`; any box value not finite (NaN or infinite); w = 0 or h = 0.
2. **Negative sizes span backward:** if w < 0 then x ← x + w, w ← −w; the same for h.
3. **Grow and clip** (`PAD` = 2), computed in doubles, then clamped, then made integers:
   - x0 = clamp(floor(x) − PAD, 0, SW), y0 = clamp(floor(y) − PAD, 0, SH)
   - x1 = clamp(ceil(x + w) + PAD, 0, SW), y1 = clamp(ceil(y + h) + PAD, 0, SH)
   - The patch is columns x0 ≤ X < x1 and rows y0 ≤ Y < y1, so pw = x1 − x0, ph = y1 − y0. If pw < 1 or ph < 1 the patch is empty.
4. **Work area** (`BAND` = 4): ox = max(0, x0 − BAND), oy = max(0, y0 − BAND), Wd = min(SW, x1 + BAND) − ox, Hd = min(SH, y1 + BAND) − oy. Work coordinates are picture coordinates minus (ox, oy); the patch starts at (px0, py0) = (x0 − ox, y0 − oy). All memory is proportional to Wd × Hd, never to the picture.
5. Every patch pixel is replaced. The patch's pixels are **never read**: nothing inside the grown box can reach the result.

## 2. Erase: loading

For every work pixel outside the patch, with picture bytes (r, g, b, a):

- P_c = floorDiv(c × a × 2 × 4096 + 255, 510) for c in r, g, b (premultiplied, Q12, rounded half up; at most 532 684 800).
- A = a × 4096.
- The pixel is **known**.

Patch pixels are **unknown** and start at 0 in all four channels.

## 3. Erase: how busy the ring is

1. Luma of every work pixel: lum = (77 × P_r + 151 × P_g + 28 × P_b) >> 12 (`LUMA_R`, `LUMA_G`, `LUMA_B`, `LUMA_SHIFT`; result in 1/256 of a level). Patch pixels have lum 0 but are never sampled below.
2. Samples: every work pixel (x, y) with 1 ≤ x < Wd − 1 and 1 ≤ y < Hd − 1 that is **not** inside the patch grown by one pixel (px0 − 1 ≤ x < px0 + pw + 1 and py0 − 1 ≤ y < py0 + ph + 1). Its four neighbours are therefore outside the patch.
3. For each sample: d = |4 × lum(x, y) − lum(x−1, y) − lum(x+1, y) − lum(x, y−1) − lum(x, y+1)|; bin = min(255, (d + 512) >> 10) (`NOISE_BIN_SHIFT` = 10, `NOISE_BINS` = 256). Count it in a 256-bin histogram.
4. With fewer than `NOISE_MIN_SAMPLES` (16) samples, noiseBin = 0. Otherwise noiseBin = the first bin b (from 0 up) at which the running count × 2 ≥ the number of samples.
5. **noisy** = noiseBin ≥ `NOISY_MIN_BIN` (2).

## 4. Erase: carrying lines (mode `lines`, and only if not noisy)

### 4.1 Bands

A band reads up to `BAND` work pixels starting at (sx, sy) and stepping (dx, dy), stopping early at the first position outside the work area. Let k be the number read.

- If k < `BAND_MIN_PIXELS` (2): the band is **outside** (k = 0).
- Otherwise sum_c = the sum of the k values of channel c (all four channels, premultiplied Q12), mean_c = floorDiv(sum_c, k).
- The band is **uneven** (k = −1) if for any pixel and any channel |value × k − sum_c| > `EVEN_TOLERANCE` × 4096 × k (`EVEN_TOLERANCE` = 12). Otherwise it is even and keeps k.

The work area reaches `BAND` pixels past the patch wherever the picture does, so a band is cut short only by the picture's edge.

### 4.2 Rows and columns

For each patch row yy (0 ≤ yy < ph): left band from (px0 − 1, py0 + yy) stepping (−1, 0), giving kL and meanL; right band from (px0 + pw, py0 + yy) stepping (+1, 0), giving kR and meanR. For each patch column xx: top band from (px0 + xx, py0 − 1) stepping (0, −1); bottom band from (px0 + xx, py0 + ph) stepping (0, +1).

Status of a row (columns the same with top/bottom):

| Condition | Status |
|---|---|
| kL > 0 and kR > 0 and max over the 4 channels of |meanL_c − meanR_c| ≤ `MATCH_TOLERANCE` × 4096 (10) | 1: both sides |
| kL > 0 and kR = 0 | 2: first side only (the box reaches the picture's edge on the other) |
| kL = 0 and kR > 0 | 3: second side only |
| anything else (an uneven band, or both outside) | 0: not carried |

### 4.3 The carried value

At position p along a patch side of length len (p = xx and len = pw for a row; p = yy and len = ph for a column), for each channel c:

- status 2: mean1_c; status 3: mean2_c.
- status 1: the straight line through the two band centres. With num = 2p + 1 + k1 and den = 2 × len + k1 + k2: value_c = mean1_c + floorDiv((mean2_c − mean1_c) × num, den). **64-bit** (the product).

(The band centres lie at −1 − (k1 − 1)/2 and len + (k2 − 1)/2 along the side; num/den is the pixel's position between them, exact in half pixels.)

### 4.4 Conflicts and the trial fill

A **conflict** exists if, for some patch pixel whose row and column both have a non-zero status, the row value hv and the column value vv (4.3) differ by more than `LINE_WINS_TOLERANCE` × 4096 (16) in some channel. Search rows yy from 0, then columns xx from 0, and stop at the first conflict.

If there is a conflict, make a **trial fill**: copy the work buffer, run the membrane solve (section 5) on the copy with the current known/unknown flags, and keep the copy as T. The solve's sweeps and updates count toward the work statistics.

### 4.5 Writing carried pixels

For every patch pixel, rows yy from 0, columns xx from 0 within each row (order does not matter: decisions read only the bands and T, never other carried pixels):

- Neither status non-zero: skip (it is blended later).
- Row only: value = hv, made **across**. Column only: value = vv, made **down**.
- Both: if hv and vv differ by at most 16 × 4096 in every channel, value_c = (hv_c + vv_c) >> 1, made across. Otherwise dh = Σ_c |hv_c − T_c|, dv = Σ_c |vv_c − T_c| over the 4 channels; if dh ≥ dv the row wins (hv, across), else the column (vv, down). The line that differs more from the plain blend is the line that stands out.
- Store the value in all four channels and mark the pixel **known**.

## 5. Erase: the membrane solve

Every unknown value becomes the mean of its four neighbours (a discrete Laplace equation with the known values fixed; a missing neighbour outside the work area is left out, so the work area's edge reflects). Solved coarse to fine.

### 5.1 The pyramid

Level 0 is the work buffer (Wd × Hd, its known flags). Repeat with the last level f (W × H):

1. If W × H ≤ `COARSE_MAX_PIXELS` (4096), stop.
2. hx = 1 if W ≥ `COARSEN_MIN_SIDE` (8) else 0; hy likewise with H. If both are 0, stop.
3. Record hx, hy on f. The new level has cW = hx ? (W + 1) >> 1 : W, cH = hy ? (H + 1) >> 1 : H.
4. For every **known** pixel (x, y) of f, add its 4 values into coarse cell (x >> hx, y >> hy) and count it. A coarse cell with count > 0 is known, with value_c = floorDiv(sum_c, count); other cells are unknown (value 0).

The coarsest level has at most 4096 pixels unless both its sides are under 8 (then at most 49).

### 5.2 Coarsest level

Unknown values start at the mean of the known ones at that level: floorDiv(Σ value_c, number known) per channel (**64-bit** sum), or 0 when nothing is known. Then relax (5.4) with at most `COARSE_SWEEPS` (400) sweeps and ω = `OMEGA_COARSE` (59/32).

### 5.3 Finer levels

From the second-coarsest level down to level 0: for every unknown pixel (x, y) of level f, with c the next coarser level:

- Along each axis, with fine coordinate p, halved flag (f's hx for x, hy for y) and coarse length n: if not halved, (a, b, t) = (p, p, 0). Otherwise q = 2p − 1; if q < 0 then (0, 0, 0); else a = q >> 2, t = q & 3, and if a ≥ n − 1 then a = n − 1, t = 0; b = min(n − 1, a + 1). (t is in quarters.)
- With (ya, yb, ty) and (xa, xb, tx): value_c = ((C[ya][xa] × (4 − tx) + C[ya][xb] × tx) × (4 − ty) + (C[yb][xa] × (4 − tx) + C[yb][xb] × tx) × ty) >> 4.

Then relax f with at most `REFINE_SWEEPS` (64) sweeps and ω = `OMEGA_REFINE` (51/32). Known pixels are never changed at any level.

### 5.4 Relaxing (red-black over-relaxation)

1. List the level's unknown pixels: first every unknown pixel with (x + y) even, in raster order (row by row, left to right), then every one with (x + y) odd, in raster order. (Within one colour the order does not matter: same-colour pixels are never neighbours.)
2. One **sweep** visits the list once. For pixel (x, y), sum each channel over the neighbours that exist in the level (left if x > 0, right if x < W − 1, up if y > 0, down if y < H − 1) and count them as cnt. If cnt = 0, skip it. Otherwise, per channel: d = ((floorDiv(sum_c, cnt) − v_c) × ω_num) >> `OMEGA_SHIFT` (5); v_c ← clamp(v_c + d, VALUE_MIN, VALUE_MAX). Updates happen in place, so later pixels in the sweep see the new values.
3. moved = the largest |d| (before clamping) over all pixels and channels in the sweep.
4. Stop after the sweep in which moved ≤ `STOP_DELTA` (8), or after the maximum number of sweeps.

Each sweep adds 1 to the sweep count and the list length to the update count.

## 6. Erase: output, alpha and grain

1. Every patch pixel still unknown is made **blended**; if any exists, run the membrane solve (section 5) on the work buffer.
2. grain = (some pixel is blended) and noiseBin ≥ `GRAIN_MIN_BIN` (2).
3. Seed the generator (section 7) with (x0, y0, pw, ph).
4. For every patch pixel in raster order (rows yy from 0, columns xx from 0):
   1. If grain and the pixel is blended, draw shared = draw(), then for c = R, G, B: own_c = draw(); g_c = floorDiv(noiseBin × `GRAIN_NUM` × (`GRAIN_SHARED` × shared + `GRAIN_OWN` × own_c), `GRAIN_DEN`) with `GRAIN_NUM` = 133 × 4096, `GRAIN_DEN` = 73 900, `GRAIN_SHARED` = 4, `GRAIN_OWN` = 3 (**64-bit**). These 4 draws happen whatever the pixel's alpha.
   2. a = clamp((A + 2048) >> 12, 0, 255). If a = 0 the pixel is (0, 0, 0, 0).
   3. Otherwise, for c = R, G, B: s = floorDiv(P_c × 255 × 4096, A) (un-premultiplied, Q12, **64-bit**); add g_c if grain applies to this pixel; byte = clamp((s + 2048) >> 12, 0, 255). Alpha byte = a.

Alpha is filled from the surroundings like the colours. Because the fill is premultiplied, transparent surroundings never darken the colour: where alpha remains, the colour is the opaque side's.

## 7. The generator

State: one unsigned 32-bit integer.

- **Seed** from (x, y, w, h): state = imul(x, `SEED_X`) ^ imul(y, `SEED_Y`) ^ imul(w, `SEED_W`) ^ h, with `SEED_X` = 73 856 093, `SEED_Y` = 19 349 663, `SEED_W` = 83 492 791 (wrapping 32-bit multiplies; Rust `(x as u32).wrapping_mul(SEED_X) ^ ...`).
- **Next output** (the "mulberry32" construction):

```rust
state = state.wrapping_add(0x6D2B79F5);            // RNG_INCREMENT
let mut t = state;
t = (t ^ (t >> 15)).wrapping_mul(t | 1);
t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
t ^ (t >> 14)
```

- **draw()** = the sum of the output's four bytes − `DRAW_CENTRE` (510): a value in −510..510, mean 0, standard deviation 147.8 (near-normal, four uniform bytes).

The first outputs from state 0 are 1144304738, 1416247, 958946056 (a quick self-check).

## 8. Replace text: reading the old text

Input: picture, box (x, y, w, h as doubles), typeface `interface`, `serif` or `mono` (any other value is `interface`). Output: found, reason, background (RGB), text colour (RGB), ink box (left, right, top, baseline, bottom), cap height, stroke, size, bold. When found is false, everything else is 0 (background is kept when step 2 read it), and size 0, bold false.

1. **Box.** Invalid picture or non-finite box value: reason `small`. Negative sizes span backward as in 1.2. Edges rounded half up in doubles: x0 = clamp(floor(x + 0.5), 0, SW), y0 likewise, x1 = clamp(floor(x + w + 0.5), 0, SW), y1 likewise; w = x1 − x0, h = y1 − y0. If w < `TEXT_MIN_SIDE` (4) or h < 4: reason `small`.
2. **Background.** The ring: every picture pixel with x0 − 3 ≤ x < x1 + 3 and y0 − 3 ≤ y < y1 + 3, outside the box, inside the picture (`TEXT_RING` = 3). Fewer than `TEXT_MIN_RING` (8): reason `no-surroundings`. Background = per-channel median (R, G, B): the first level (0 up) whose running count × 2 ≥ the number of pixels.
3. **Distance** of each box pixel: dist = max over R, G, B of |pixel − background| (0–255). If every dist is 0: reason `flat`.
4. **Contrast**: walking levels from 255 down, the first level where the running count × `CONTRAST_SHARE` (50) ≥ w × h. If it is below `CONTRAST_MIN` (28): reason `low-contrast`. **Top distance**: the same walk, the first level where running count × `TOP_SHARE` (500) ≥ w × h **and** running count ≥ `TOP_MIN_PIXELS` (3).
5. **Text colour**: per-channel median (as in 2) of the box pixels with dist × 25 ≥ top distance × 23 (`SOLID_DEN`, `SOLID_NUM`), collected in raster order (order does not change a median).
6. **Coverage.** t = text colour − background (per channel, signed), L2 = t·t, or 1 if that is 0. For each box pixel, p = pixel − background, dot = p·t, pp = p·p:
   - If 400 × (pp × L2 − dot²) > 49 × L2² (**64-bit**; `PERP_DEN`, `PERP_NUM`): the pixel is off the background-to-text line, coverage 0, not in the mask.
   - Otherwise coverage = clamp(floorDiv(dot × 4096, L2), 0, 4096) (Q12, `COVER_ONE`), and the pixel is in the **mask** if 2 × dot ≥ L2.
7. **Rows and columns**: count mask pixels per row and per column; maxRow = the largest row count. If maxRow = 0: reason `low-contrast`.
8. **Ink box** (box-relative): thr = max(1, floorDiv(maxRow × 3 × 2 + 100, 200)) (3 % rounded half up; `ROW_EDGE_NUM`/`ROW_EDGE_DEN`).
   - top: the first row from 0 with count ≥ thr (h if none);
   - base: from h − 1 upward while base > top and count × 4 < maxRow (`BASE_SHARE`), step up;
   - left: the first column from 0 with count ≥ 1; right: from w − 1 leftward while right > left and count < 1;
   - bottom: from h − 1 upward while bottom > base and count < thr.
   - Answers (picture coordinates): left = x0 + left, right = x0 + right + 1, top = y0 + top, baseline = y0 + base + 1, bottom = y0 + bottom + 1. Cap height = base − top + 1.
9. **Stroke.** A pixel is **inked** if coverage × 20 ≥ 3 × 4096 (15 %; `AREA_DEN`, `AREA_NUM`). area = the sum of the inked pixels' coverage. edges = for every inked pixel, one for each of its 4 sides whose neighbour is outside the box or not inked. strokeQ = edges > 0 ? floorDiv(2 × area, edges) : 0 (Q12 pixels). Answer stroke = strokeQ / 4096 (exact as a double).
10. **Size**: with cap = `CAP_RATIO`[typeface] (750, 730, 700 per mille), size2 = floorDiv(capHeight × 4000 + cap, 2 × cap) (cap height ÷ ratio, in half pixels, rounded half up); size = size2 / 2.
11. **Bold**: 2000 × strokeQ > `BOLD_RATIO`[typeface] × 4096 × size2 (90, 78, 90 per mille), i.e. stroke ÷ size > the threshold.

found = true, reason `ok`.

## 9. Edge cases (Erase)

| Case | Result |
|---|---|
| Box partly outside the picture | Clipped (1.3); bands and the ring are read only inside the picture. |
| Box touching an edge | Rows (columns) read from one side only (status 2 or 3) carry that side's mean flat to the edge; the membrane treats the edge as a mirror, so the fill holds the last known values there (no extrapolation). |
| Box entirely outside, w = 0 or h = 0, non-finite values, bad picture | Empty patch (w = h = 0, no data). |
| 1-pixel box | Grown to 5 × 5 (less at an edge), filled normally. |
| Box covering the whole picture | Nothing is known: the coarsest level starts at 0 and stays 0, so the patch is the whole picture, fully transparent (0, 0, 0, 0). |
| A picture 1 pixel wide or tall | Handled: missing neighbours and bands are left out. |
| Fully transparent surroundings | The patch is fully transparent. |
| Semi-transparent surroundings | Premultiplied fill; a flat colour at any alpha comes back exactly. |
| Busy surroundings | No lines; blended with grain of matching strength. "Smooth" mode also gets grain when the ring is busy. |
| Very large box | Bounded work (section 10); memory (Wd × Hd) × (16 + 1) bytes for the buffer and flags, plus about the same again over the pyramid, plus a copy for a trial fill. |

## 10. Work budget

Let U be the number of patch pixels and N = Wd × Hd. One solve does at most `COARSE_SWEEPS` × 4096 updates on the coarsest level (more only if both its sides are under 8: then at most 400 × 49) and at most `REFINE_SWEEPS` × (unknown pixels of that level) on each finer level; the unknown pixels of all finer levels together are about 2U at most, because every level halves at least one side (a coarse cell is unknown only when all the fine pixels it covers are; odd sizes add at most one row or column per level). A trial fill can double this. So, as the tests check:

updates ≤ 2 × (400 × 4096 + 64 × 2U)

Each update reads 4 neighbours in 4 channels. In practice levels stop early: about 30 updates per patch pixel for a calm picture with lines, 60–80 for busy or large blends. The test `test/touch-erase.test.ts` holds this bound on a 400 × 280 box. There is no recursion (the pyramid is a loop) and no allocation proportional to the picture.

## 11. Fixtures

`test/fixtures/touch/` holds:

- `manifest.json`: `erase` (a list of cases) and `text` (a list of cases).
- `inputs/<name>.rgba`, `inputs/text-<name>.rgba`: raw RGBA bytes, no header, rows top to bottom; the size is in the manifest.
- `expected/<name>.<mode>.rgba`: the expected erase patch, raw RGBA, `patch.w × patch.h × 4` bytes.

An erase case: `{ name, what, input, width, height, box: {x, y, w, h}, results: [{ mode, expected, patch: {x, y, w, h}, maxError, meanErrorMilli }] }`. maxError and meanErrorMilli (thousandths of a level) compare the expected patch with the picture drawn without the erased object; they describe quality and are not part of the contract.

A text case: `{ name, what, input, width, height, box, typeface, expected, truth }`. `expected` is the exact analysis (section 8) a port must reproduce; `truth` is what was drawn (cap height, size, stroke, bold, ink box, colours; null when no text is expected), for judging quality.

`node scripts/touch-fixtures.ts` regenerates everything from integer drawing code (`test/touch-pictures.ts`); `test/node-touch-fixtures.test.ts` fails if the checked-in files differ from a fresh generation, and reads every case back from the files alone.

## 12. Porting notes

- **Overflow.** The 64-bit steps are 4.3 (carried value), 5.2 (the mean on the coarsest level), 6.4 (grain and un-premultiplying) and 8.6 (the off-line test). Everything else fits in `i32`; using `i64` throughout is also correct.
- **Division** is always floor division by a positive integer (`div_euclid`), never Rust's `/`, which truncates toward zero and differs for negative values (solver values and differences can be negative).
- **Shifts** on negative values must be arithmetic (`i32 >> s`), never logical.
- **The box** is the only floating-point input: compute floor/ceil in `f64`, clamp in `f64`, then cast.
- **Order** matters in 5.4 (in-place updates: red before black, and the stop test after each full sweep) and 6.4 (the generator's draws, in raster order of blended pixels, 4 per pixel). In 4.4 the search order only decides how soon the search stops, not whether a trial fill runs.
- **Seed check**: from seeded(10, 20, 30, 40) the state is 2925490324 and the first three draws are −87, −26, 171.
- **Medians** are histogram medians (8, steps 2 and 5): no sorting, no averaging of the two middle values.
