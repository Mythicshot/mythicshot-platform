# Touch-up engine: specification

This is the contract for the two touch-up tools of the image editor, **Erase** and **Replace text**. The TypeScript in this folder (`erase.ts`, `text.ts`, `random.ts`, `constants.ts`) implements it for the browser; the desktop editor's Rust port implements it again, and both must give **the same bytes** for the same input. The fixtures in `test/fixtures/touch/` (format in section 11) are the shared test: a port is correct when it reproduces every expected file and value exactly.

**What the contract is.** For Erase: the patch's rectangle, its bytes and its reason. For Replace text: every field of the analysis. The statistics `eraseWithStats` also answers (the how-map, sweep and update counts, noise bin, levels, clamps) describe the work and are **not** part of the contract; the tests use them to check the work is bounded and the thresholds are hit, and a port may count differently.

Constant names below (in `CAPITALS`) are the named exports of `constants.ts`, with their values repeated here for convenience. If a value here and in `constants.ts` ever disagree, `constants.ts` and the fixtures win, and this file has a bug.

## 0. Arithmetic rules

Everything is integer arithmetic, with these exact meanings:

| Notation | Meaning | Rust |
|---|---|---|
| `floorDiv(a, b)` | ⌊a / b⌋ for b > 0, rounding toward −∞ also for negative a | `a.div_euclid(b)` (b > 0) |
| `a >> s` | arithmetic shift right (rounds toward −∞) on a signed value | `>>` on `i32`/`i64` |
| `clamp(v, lo, hi)` | lo if v < lo, hi if v > hi, else v | `v.clamp(lo, hi)` |
| `isqrt(v)` | ⌊√v⌋ for an integer 0 ≤ v < 2^52 | `u64::isqrt` |
| `imul`, `+` on the generator | wrapping 32-bit unsigned | `wrapping_mul`, `wrapping_add` on `u32` |

- **Width of intermediates.** Steps marked **64-bit** need `i64` in Rust; in TypeScript they are exact because every value stays below 2^53. Every unmarked step fits in a signed 32-bit integer, given the caps in section 10. Using `i64` throughout is also correct.
- **No floating point** is used anywhere except to read the caller's box (sections 1 and 8), and that uses only IEEE-754 double addition, `floor` and `ceil`, which are exact and identical in every engine. Clamp the double before converting it to an integer (a box edge may be 1e300).
- **Rounding half up** of a Q12 value to a level is `(v + FIXED_HALF) >> FIXED_SHIFT`.
- **Iteration order** is given wherever it can change a result. Where the text says the order does not matter, it provably does not (integer sums without overflow, or a sort of integers).

**Fixed point (Q12).** In the erase work buffer a channel level L (0–255) is stored as L × `FIXED_ONE` (4096). `FIXED_SHIFT` = 12, `FIXED_HALF` = 2048. Solver values are kept within `VALUE_MIN` = −255 × 4096 and `VALUE_MAX` = 510 × 4096.

**Pictures** are RGBA, 8 bits per channel, rows top to bottom, straight (not premultiplied) alpha. The data may be any byte array; only its values matter.

**Reading a box** (both tools). A box is `{x, y, w, h}` of numbers. Each axis gives a span [lo, hi): if the size is negative, lo = pos + size and hi = pos; otherwise lo = pos and hi = pos + size (one double addition; the other edge is the position itself, so a huge size can never move it). The axis is unusable if pos or size is not a finite number, the size is 0, or lo or hi is not finite.

## 1. Erase: input and the patch

Input: picture (data, width `SW`, height `SH`), box, mode. Mode `smooth` skips line-following; **any other value is `lines`**.

The answer is a patch `{x, y, w, h, data, reason}`. An empty patch has x = y = w = h = 0 and no data. Nothing ever throws.

1. **Invalid** (empty patch, reason `invalid`): the picture is missing or not an object; `SW` or `SH` is not a positive integer; the data is missing or shorter than `SW × SH × 4`; the box is missing or not an object; either axis is unusable.
2. **Outside** (empty patch, reason `outside`): the box, **before growing**, does not touch the picture: with fx0 = floor(lo_x), fx1 = ceil(hi_x), fy0 = floor(lo_y), fy1 = ceil(hi_y) (doubles), fx0 ≥ SW or fx1 ≤ 0 or fy0 ≥ SH or fy1 ≤ 0. (A box beside the picture but within `PAD` of it would otherwise edit real pixels.)
3. **Grow and clip** (`PAD` = 2), in doubles, then clamped, then made integers: x0 = clamp(fx0 − PAD, 0, SW), y0 = clamp(fy0 − PAD, 0, SH), x1 = clamp(fx1 + PAD, 0, SW), y1 = clamp(fy1 + PAD, 0, SH). The patch is columns x0 ≤ X < x1 and rows y0 ≤ Y < y1, pw = x1 − x0, ph = y1 − y0 (both ≥ 1 after step 2).
4. **Work area** (`BAND` = 4): ox = max(0, x0 − BAND), oy = max(0, y0 − BAND), Wd = min(SW, x1 + BAND) − ox, Hd = min(SH, y1 + BAND) − oy. Work coordinates are picture coordinates minus (ox, oy); the patch starts at (px0, py0) = (x0 − ox, y0 − oy).
5. **Large** (empty patch, reason `large`): Wd × Hd > `ERASE_MAX_WORK_PIXELS` (1 000 000).
6. Every patch pixel is replaced. The patch's pixels are **never read**: nothing inside the grown box can reach the result.

## 2. Erase: loading

For every work pixel outside the patch, with picture bytes (r, g, b, a):

- P_c = floorDiv(c × a × 2 × 4096 + 255, 510) for c in r, g, b (premultiplied, Q12, rounded half up; at most 532 684 800).
- A = a × 4096.
- The pixel is **known**.

Patch pixels are **unknown** and start at 0 in all four channels.

**No surroundings.** If no work pixel is known (the patch covers the whole work area, as when the box covers the whole picture), the answer is the patch rectangle with every byte 0 (fully transparent) and reason `no-surroundings`, without any of sections 3–6. Every other patch has reason `ok`.

## 3. Erase: how busy the ring is

1. Luma of every work pixel: lum = (77 × P_r + 151 × P_g + 28 × P_b) >> 12 (`LUMA_R`, `LUMA_G`, `LUMA_B`, `LUMA_SHIFT`; result in 1/256 of a level). Patch pixels have lum 0 but are never sampled below.
2. Samples: every work pixel (x, y) with 1 ≤ x < Wd − 1 and 1 ≤ y < Hd − 1 that is **not** inside the patch grown by one pixel (px0 − 1 ≤ x < px0 + pw + 1 and py0 − 1 ≤ y < py0 + ph + 1). Its four neighbours are therefore outside the patch.
3. For each sample: d = |4 × lum(x, y) − lum(x−1, y) − lum(x+1, y) − lum(x, y−1) − lum(x, y+1)|; bin = min(255, (d + 512) >> 10) (`NOISE_BIN_SHIFT` = 10, `NOISE_BINS` = 256). So bin 2 starts exactly at d = 1536. Count it in a 256-bin histogram.
4. With fewer than `NOISE_MIN_SAMPLES` (16) samples, noiseBin = 0. Otherwise noiseBin = the first bin b (from 0 up) at which the running count × 2 ≥ the number of samples.
5. **noisy** = noiseBin ≥ `NOISY_MIN_BIN` (2).

## 4. Erase: carrying lines (mode `lines`, and only if not noisy)

### 4.1 Bands

A band reads up to `BAND` work pixels starting at (sx, sy) and stepping (dx, dy), stopping early at the first position outside the work area. Let k be the number read.

- If k < `BAND_MIN_PIXELS` (2) the band is **outside** (k = 0). In particular a band of exactly 1 pixel, at the picture's edge, counts as outside, so the other side is carried flat.
- Otherwise sum_c = the sum of the k values of channel c (all four channels, premultiplied Q12), mean_c = floorDiv(sum_c, k).
- The band is **uneven** (k = −1) if for any pixel and any channel |value × k − sum_c| > `EVEN_TOLERANCE` × 4096 × k (`EVEN_TOLERANCE` = 12): a pixel exactly 12 levels from the mean keeps the band even. Otherwise it is even and keeps k.

The work area reaches `BAND` pixels past the patch wherever the picture does, so a band is cut short only by the picture's edge.

### 4.2 Rows and columns

For each patch row yy (0 ≤ yy < ph): left band from (px0 − 1, py0 + yy) stepping (−1, 0), giving kL and meanL; right band from (px0 + pw, py0 + yy) stepping (+1, 0), giving kR and meanR. For each patch column xx: top band from (px0 + xx, py0 − 1) stepping (0, −1); bottom band from (px0 + xx, py0 + ph) stepping (0, +1).

Status of a row (columns the same with top/bottom):

| Condition | Status |
|---|---|
| kL > 0 and kR > 0 and max over the 4 channels of \|meanL_c − meanR_c\| ≤ `MATCH_TOLERANCE` × 4096 (10) | 1: both sides |
| kL > 0 and kR = 0 | 2: first side only (the box reaches the picture's edge on the other) |
| kL = 0 and kR > 0 | 3: second side only |
| anything else (an uneven band, or both outside) | 0: not carried |

**Limit.** A box spanning the full width of the picture has no row bands, so a horizontal line through it is blended away (columns still carry vertical structure); the same holds for columns in a full-height box.

### 4.3 The carried value

At position p along a patch side of length len (p = xx and len = pw for a row; p = yy and len = ph for a column), for each channel c:

- status 2: mean1_c; status 3: mean2_c.
- status 1: the straight line through the two band centres. With num = 2p + 1 + k1 and den = 2 × len + k1 + k2: value_c = mean1_c + floorDiv((mean2_c − mean1_c) × num, den). **64-bit** (the product).

(The band centres lie at −1 − (k1 − 1)/2 and len + (k2 − 1)/2 along the side; num/den is the pixel's position between them, exact in half pixels.)

### 4.4 Conflicts and the trial fill

A **conflict** exists if, for some patch pixel whose row and column both have a non-zero status, the row value hv and the column value vv (4.3) differ by more than `LINE_WINS_TOLERANCE` × 4096 (16) in some channel. (Search order only decides how soon the search stops.)

If there is a conflict, make a **trial fill**: copy the work buffer, run the membrane solve (section 5) on the copy with the current known/unknown flags, and keep the copy as T.

### 4.5 Writing carried pixels

For every patch pixel (order does not matter: decisions read only the bands and T, never other carried pixels):

- Neither status non-zero: skip (it is blended later).
- Row only: value = hv, made **across**. Column only: value = vv, made **down**.
- Both: if hv and vv differ by at most 16 × 4096 in every channel, value_c = (hv_c + vv_c) >> 1, made across. Otherwise dh = Σ_c |hv_c − T_c|, dv = Σ_c |vv_c − T_c| over the 4 channels; if dh ≥ dv (**a tie goes to the row**) the row wins (hv, across), else the column (vv, down). The line that differs more from the plain blend is the line that stands out.
- Store the value in all four channels and mark the pixel **known**.

## 5. Erase: the membrane solve

Every unknown value becomes the mean of its four neighbours (a discrete Laplace equation with the known values fixed; a missing neighbour outside the work area is left out, so the work area's edge reflects). Solved coarse to fine.

### 5.1 The pyramid

Level 0 is the work buffer (Wd × Hd, its known flags). Repeat with the last level f (W × H):

1. If W × H ≤ `COARSE_MAX_PIXELS` (4096), stop.
2. hx = 1 if W ≥ `COARSEN_MIN_SIDE` (8) else 0; hy likewise with H. If both are 0, stop.
3. Record hx, hy on f. The new level has cW = hx ? (W + 1) >> 1 : W, cH = hy ? (H + 1) >> 1 : H.
4. For every **known** pixel (x, y) of f, add its 4 values into coarse cell (x >> hx, y >> hy) and count it. A coarse cell with count > 0 is known, with value_c = floorDiv(sum_c, count); other cells are unknown (value 0).

The coarsest level is the last one made. **It may be level 0 itself** (a work area of at most 4096 pixels, or both sides under 8), and then no level is built and sections 5.3's loop does nothing. The coarsest level never has more than 4096 pixels (a level with both sides under 8 has at most 49).

### 5.2 Coarsest level

Unknown values start at the mean of the known ones at that level: floorDiv(Σ value_c, number known) per channel (**64-bit** sum: 4096 cells of up to 510 × 4096 pass 2^31; the fixture `strip-white` does), or 0 when nothing is known. Then relax (5.4) with at most `COARSE_SWEEPS` (400) sweeps and ω = `OMEGA_COARSE` (59/32).

### 5.3 Finer levels

From the second-coarsest level down to level 0: for every unknown pixel (x, y) of level f, with c the next coarser level:

- Along each axis, with fine coordinate p, halved flag (f's hx for x, hy for y) and coarse length n: if not halved, (a, b, t) = (p, p, 0). Otherwise q = 2p − 1; if q < 0 then (0, 0, 0); else a = q >> 2, t = q & 3, and if a ≥ n − 1 then a = n − 1, t = 0; b = min(n − 1, a + 1). (t is in quarters.)
- With (ya, yb, ty) and (xa, xb, tx): value_c = ((C[ya][xa] × (4 − tx) + C[ya][xb] × tx) × (4 − ty) + (C[yb][xa] × (4 − tx) + C[yb][xb] × tx) × ty) >> 4.

Then relax f with at most `REFINE_SWEEPS` (64) sweeps and ω = `OMEGA_REFINE` (51/32). Known pixels are never changed at any level.

### 5.4 Relaxing (red-black over-relaxation)

1. List the level's unknown pixels: first every unknown pixel with (x + y) even, in raster order (row by row, left to right), then every one with (x + y) odd, in raster order. (Within one colour the order does not matter: same-colour pixels are never neighbours.)
2. One **sweep** visits the list once. For pixel (x, y), sum each channel over the neighbours that exist in the level (left if x > 0, right if x < W − 1, up if y > 0, down if y < H − 1) and count them as cnt. If cnt = 0 (a 1 × 1 level), skip it. Otherwise, per channel: d = ((floorDiv(sum_c, cnt) − v_c) × ω_num) >> `OMEGA_SHIFT` (5); v_c ← clamp(v_c + d, VALUE_MIN, VALUE_MAX). Updates happen in place, so later pixels in the sweep see the new values.
3. moved = the largest |d| (before clamping) over all pixels and channels in the sweep.
4. Stop after the sweep in which moved ≤ `STOP_DELTA` (32, 1/128 of a level), or after the maximum number of sweeps.

The clamp is a **safety net**: no fixture reaches it, nor did 56 172 random adversarial cases (stripes, checkerboards and random 0/255 values in all four channels); a port must still apply it exactly as written. (Statistics, not contract: each sweep counts 1 sweep and the list's length in updates, skipped pixels included.)

## 6. Erase: output, alpha and grain

1. Every patch pixel still unknown is made **blended**; if any exists, run the membrane solve (section 5) on the work buffer.
2. grain = (some pixel is blended) and noiseBin ≥ `GRAIN_MIN_BIN` (2).
3. Seed the generator (section 7) with (x0, y0, pw, ph).
4. For every patch pixel in raster order (rows yy from 0, columns xx from 0):
   1. If grain and the pixel is blended, draw shared = draw(), then for c = R, G, B: own_c = draw(); g_c = floorDiv(noiseBin × `GRAIN_NUM` × (`GRAIN_SHARED` × shared + `GRAIN_OWN` × own_c), `GRAIN_DEN`) with `GRAIN_NUM` = 133 × 4096, `GRAIN_DEN` = 73 900, `GRAIN_SHARED` = 4, `GRAIN_OWN` = 3 (**64-bit**). These 4 draws happen whatever the pixel's alpha.
   2. a = clamp((A + 2048) >> 12, 0, 255). If a = 0 the pixel is (0, 0, 0, 0).
   3. Otherwise, for c = R, G, B: s = floorDiv(P_c × 255 × 4096, A) (un-premultiplied, Q12, **64-bit**); add g_c if grain applies to this pixel; byte = clamp((s + 2048) >> 12, 0, 255). Alpha byte = a.

The patch is straight alpha. Alpha is filled from the surroundings like the colours; because the fill is premultiplied, transparent surroundings never darken the colour: where alpha remains, the colour is the opaque side's.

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

Self-checks: from state 0 the first outputs are 1144304738, 1416247, 958946056; seeded(10, 20, 30, 40) has state 2925490324 and its first three draws are −87, −26, 171.

## 8. Replace text: reading the old text

Input: picture, box, typeface `interface`, `serif` or `mono` (any other value is `interface`). Output: found, reason, background (RGB), textColour (RGB), ink box (left, right, top, baseline, bottom), capHeight, strokeQ, stroke (= strokeQ / 4096, for display), size, bold. When found is false, everything else is 0 (background is kept when step 2 read it), size 0, strokeQ 0, bold false. Nothing ever throws. **Alpha is ignored** throughout: only R, G, B are read.

1. **Box.** A missing or unreadable picture (as in 1.1), a missing box or an unusable axis: reason `small`. Edges rounded half up in doubles, each edge on its own: x0 = clamp(floor(lo_x + 0.5), 0, SW), x1 = clamp(floor(hi_x + 0.5), 0, SW), and likewise y0, y1, where hi = pos + size was formed first (section 0), so x1 is floor((x + w) + 0.5) for a positive w. w = x1 − x0, h = y1 − y0. If w < `TEXT_MIN_SIDE` (4) or h < 4: reason `small`. If w × h > `TEXT_MAX_BOX_PIXELS` (250 000): reason `large`.
2. **Background.** The ring: every picture pixel with x0 − 3 ≤ x < x1 + 3 and y0 − 3 ≤ y < y1 + 3, outside the box, inside the picture (`TEXT_RING` = 3). Its size is (min(SW, x1 + 3) − max(0, x0 − 3)) × (min(SH, y1 + 3) − max(0, y0 − 3)) − w × h; if that is under `TEXT_MIN_RING` (8): reason `no-surroundings`. Background = per-channel median: the first level (0 up) whose running count × 2 ≥ the number of pixels.
3. **Distance** of each box pixel: dist = max over R, G, B of |pixel − background| (0–255). If every dist is 0: reason `flat`.
4. **Contrast.** The pixels with dist ≥ `CONTRAST_MIN` (28) and their bounding box B (box-relative). If there are none, or their count × `CONTRAST_SHARE` (50) < B's area: reason `low-contrast`. (Measured against the ink's own box, so a single word in a loose box still counts.) **Top distance**: walking levels from 255 down, the first level where the running count × `TOP_SHARE` (500) ≥ w × h **and** the running count ≥ `TOP_MIN_PIXELS` (3).
5. **Text colour**: per-channel median (as in 2) of the box pixels with dist × 25 ≥ top distance × 23 (`SOLID_DEN`, `SOLID_NUM`); order does not change a median.
6. **Mask and coverage.** t = text colour − background (per channel, signed), L2 = t·t, or 1 if that is 0. For each box pixel, p = pixel − background, dot = p·t, pp = p·p:
   - If 400 × (pp × L2 − dot²) > 49 × L2² (**64-bit**; `PERP_DEN`, `PERP_NUM`): the pixel is off the background-to-text line: coverage 0, not in the mask.
   - Otherwise the pixel is in the **mask** if 2 × dot ≥ L2, and its **coverage** is measured on squared levels (a light model close to how renderers blend, so light text on dark and dark text on light read alike): u_c = text_c² − background_c², M2 = Σ u_c², or 1 if 0; lin = Σ_c (pixel_c² − background_c²) × u_c; coverage = clamp(floorDiv(lin × 4096, M2), 0, 4096) (Q12, `COVER_ONE`; **64-bit**).
7. **Rows and columns**: count mask pixels per row and per column; maxRow = the largest row count. If maxRow = 0: reason `low-contrast`.
8. **Ink box** (box-relative): thr = max(1, floorDiv(maxRow × 3 × 2 + 100, 200)) (3 % rounded half up; `ROW_EDGE_NUM`/`ROW_EDGE_DEN`).
   - top: the first row from 0 with count ≥ thr;
   - base: from h − 1 upward while base > top and count × 4 < maxRow (`BASE_SHARE`), step up;
   - left: the first column from 0 with count ≥ 1; right: from w − 1 leftward while right > left and count < 1;
   - bottom: from h − 1 upward while bottom > base and count < thr.
   - Answers (picture coordinates): left = x0 + left, right = x0 + right + 1, top = y0 + top, baseline = y0 + base + 1, bottom = y0 + bottom + 1. capHeight = base − top + 1.
9. **Stroke.** A pixel is **inked** if coverage × 20 ≥ 3 × 4096 (15 %; `AREA_DEN`, `AREA_NUM`). For each inked pixel: H = the coverage summed over the maximal run of inked pixels in its row that contains it, V = the same over its column's run (runs end at the box's edge), each then held at most `RUN_MAX_PX` × 4096 (255 px); its thickness = floorDiv(H × V, isqrt(H² + V²)) (**64-bit**; exact for a straight stroke at any angle). Sort the thicknesses ascending (integers: any correct sort gives the same list); strokeQ = the one at index floorDiv(count × `STROKE_PERCENTILE`, 100) (40th percentile, so the thick spots where strokes join or crowd do not count). With no inked pixel, strokeQ = 0.
10. **Size**: with cap = `CAP_RATIO`[typeface] (772, 772, 713 per mille), size2 = floorDiv(capHeight × 4000 + cap, 2 × cap) (cap height ÷ ratio, in half pixels, rounded half up); size = size2 / 2.
11. **Bold**: 2000 × strokeQ > `BOLD_SLOPE`[typeface] × 4096 × size2 + 2000 × `BOLD_OFFSET`[typeface] (**64-bit**), i.e. stroke > slope ÷ 1000 × size + offset ÷ 4096 px, with slope 87, 84, 95 and offset 2432, 2304, 1152 (0.59, 0.56, 0.28 px) for interface, serif, mono. The line between the weights grows with the size and starts above zero because anti-aliasing thickens every stroke by a roughly constant amount.

found = true, reason `ok`.

**Calibration.** The ratios and the bold line were fitted on 144 crops of real text rendered by a browser (test/fixtures/touch/real/): three typefaces (labelled sans-a, serif-a, mono-a), sizes 11, 14, 18 and 24 px, weights 400, 600 and 700, a word and a number, dark on light and light on dark. On every crop, regular reads regular and bold reads bold; semibold reads either. The smallest margins between a crop and the bold line are 21.8 % (interface), 7.6 % (serif) and 9.0 % (mono). Other renderers (other gamma, hinting or subpixel anti-aliasing) may need their own crops.

## 9. Edge cases

| Case | Erase | Replace text |
|---|---|---|
| Box partly outside the picture | Clipped (1.3); bands and the ring are read only inside the picture. | Clipped (8.1). |
| Box touching an edge | Rows (columns) read from one side only (status 2 or 3) carry that side's mean flat to the edge; the membrane treats the edge as a mirror, so the fill holds the last known values there (no extrapolation). | The ring is read where it exists. |
| Box beside the picture, not touching it | Empty, `outside`, even within PAD of an edge. | `small` (clipped to nothing). |
| Missing input, w = 0 or h = 0, non-finite values, bad picture | Empty, `invalid`. | `small`. |
| Huge negative size | The box's position stays its far edge (section 0). | The same. |
| 1-pixel box | Grown to 5 × 5 (less at an edge), filled normally. | `small`. |
| Box covering the whole picture | The whole picture, fully transparent, `no-surroundings`, no solve. | `no-surroundings`. |
| A picture 1 pixel wide or tall | Handled: missing neighbours and bands are left out. | `small`. |
| Fully transparent surroundings | Fully transparent patch. | Alpha ignored. |
| Semi-transparent surroundings | Premultiplied fill; a flat colour at any alpha comes back exactly. | Alpha ignored. |
| Busy surroundings | No lines; blended with grain of matching strength, in either mode. | — |
| Full-width (full-height) strip | No row (column) bands: such lines are blended (4.2). | — |
| Very large box | Refused over 1 000 000 work pixels, `large` (section 10). | Refused over 250 000 box pixels, `large`. |

## 10. Work budget and the caps

**Erase.** Let U be the number of patch pixels. One solve does at most `COARSE_SWEEPS` × 4096 updates on the coarsest level and at most `REFINE_SWEEPS` × (unknown pixels of that level) on each finer level; the unknown pixels of all finer levels together are about 2U at most, because every level halves at least one side (a coarse cell is unknown only when all the fine pixels it covers are; odd sizes add at most one row or column per level). A trial fill can double this. So, as the tests check:

updates ≤ 2 × (400 × 4096 + 64 × 2U)

At the cap (a 1000 × 1000 work area, U ≈ 984 000) that ceiling is 255 million updates. Measured at the cap in Node: 75 million updates and 3.5 s on busy noise, 81 million and 2.1 s for lines with a conflict (trial fill and fill), 12 million and 0.4 s on a gradient. Memory at the cap, worst case: the work buffer 16 MB (4 × i32 per pixel), flags, luma and lists about 10 MB, the pyramid at most as much again as the buffer, and a trial fill's copy with its pyramid about 33 MB more: under 100 MB. There is no recursion (the pyramid is a loop) and no allocation proportional to the picture.

**Replace text.** At the cap (250 000 box pixels) the analysis is linear in the box plus one sort of at most 250 000 integers: 36 ms in Node, about 7 MB.

## 11. Fixtures

`test/fixtures/touch/` holds:

- `manifest.json`: `erase`, `text` and `realText` lists, and an `about` line.
- `inputs/<name>.rgba`, `inputs/text-<name>.rgba`: raw RGBA bytes, no header, rows top to bottom, straight alpha; the size is in the manifest.
- `expected/<name>.<mode>.rgba`: the expected erase patch, raw RGBA, straight alpha, `patch.w × patch.h × 4` bytes (0 bytes for an empty patch).
- `real/<name>.rgba` and `real/crops.json`: the captured real-text crops (inputs, never regenerated) and their truth: the renderer's own ink box and baseline, the colours, the CSS size and weight.
- `.gitattributes` marks `*.rgba` as binary.

An erase case: `{ name, what, input, width, height, box, results: [{ mode, expected, patch: {x, y, w, h}, reason, maxError, meanErrorMilli }] }`. maxError and meanErrorMilli (thousandths of a level) compare the expected patch with the picture drawn without the erased object; they describe quality and are not part of the contract.

A text case: `{ name, what, input, width, height, box, typeface, expected, truth }`; a realText case: `{ name, input, width, height, box, typeface, weight, size, expected }`. `expected` is the exact analysis (section 8) a port must reproduce, strokeQ included; `truth` is what was drawn (null when no text is expected).

The cases cover: flat colour and exact and soft gradients; table lines, a card edge, boundaries, a line crossing, a rounded corner, noise; boxes clipped on each side alone and on two, fractional and negative boxes, a box outside within PAD, 1-pixel boxes and 1-pixel-wide and -tall pictures, the whole picture; transparency, half alpha, an alpha boundary and grain fading to a = 0; each threshold on both sides (match 10/11, even 12/13, line-wins 16/17, a dh = dv tie, a 1-pixel band, noise at the first value of bin 2 and just below, 15 and 16 samples); the pyramid (one, two and three coarser levels, odd sizes at every level, a strip halved in x only, a near-white strip whose coarsest sum passes 2^31); glyphs with straight, curved and diagonal strokes in both weights and near the bold line, sparse ink in a loose box, the no-text reasons; and the real-text crops.

`node scripts/touch-fixtures.ts` regenerates everything but the crops from integer drawing code (`test/touch-pictures.ts`); `node scripts/touch-fixtures.ts capture --sans … --serif … --mono …` recaptures the crops with a headless browser. `test/node-touch-fixtures.test.ts` fails if the checked-in files differ from a fresh generation, and reads every case back from the files alone.

## 12. Porting notes

- **Overflow.** The 64-bit steps are 4.3 (carried value), 5.2 (the coarsest level's mean), 6.4 (grain and un-premultiplying), 8.6 (the off-line test and the coverage), 8.9 (the thickness) and 8.11 (the bold test). Within the text cap, 8.4's counts (≤ 250 000 × 500) and 8.9's run sums (≤ 255 × 4096 each) fit 32 bits.
- **Division** is always floor division by a positive integer (`div_euclid`), never Rust's `/`, which truncates toward zero and differs for negative values (solver values and differences can be negative).
- **Shifts** on negative values must be arithmetic (`i32 >> s`), never logical.
- **The box** is the only floating-point input: form lo and hi as in section 0, floor/ceil in `f64`, clamp in `f64`, then cast.
- **Order** matters in 5.4 (in-place updates: red before black, and the stop test after each full sweep) and 6.4 (the generator's draws, in raster order of blended pixels, 4 per pixel).
- **Medians** are histogram medians (8, steps 2 and 5): no sorting, no averaging of the two middle values. The stroke percentile (8.9) is an index into a sorted list of integers.
- **isqrt** must be the exact floor square root of an integer (Rust `u64::isqrt`), not a float square root rounded.
