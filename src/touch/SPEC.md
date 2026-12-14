# Touch-up engine: specification

This is the contract for the two touch-up tools of the image editor, **Erase** and **Replace text**. The TypeScript in this folder (`erase.ts`, `text.ts`, `random.ts`, `constants.ts`) implements it for the browser; the desktop editor's Rust port implements it again, and both must give **the same bytes** for the same input. The fixtures in `test/fixtures/touch/` (format in section 11) are the shared test: a port is correct when it reproduces every expected file and value exactly.

**What the contract is.** For Erase: the patch's rectangle, its bytes and its reason. For Replace text: every field of the analysis. The statistics `eraseWithStats` and `analyseTextWithStats` also answer (the how-map, sweep and update counts, noise bin, levels, clamps, ring and box shares) describe the work and are **not** part of the contract; the tests use them to check the work is bounded and the thresholds are hit, and a port may count differently.

**Requirements on both editors** (section 10 gives the figures):

- The engine runs **off the main thread**: in a worker in the browser, on a background thread on the desktop. A fill at the size cap takes seconds.
- An empty patch (reasons `invalid`, `outside`, `large`) means **nothing was erased**. The editor must say so (for example "Nothing was erased: the box is too large") and must never show it as done or record it as an edit.
- A text analysis with `found: false` means there is no text to replace; the editor says so ("No text found in that box") and offers nothing to edit.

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
| `\|v\|` | absolute value of an integer | `abs()` |

- **Width of intermediates.** Steps marked **64-bit** need `i64` in Rust; in TypeScript they are exact because every value stays below 2^53. Every unmarked step fits in a signed 32-bit integer, given the caps in section 10. Using `i64` throughout is also correct.
- **No floating point** is used anywhere except to read the caller's box (section 0, "Reading a box"; sections 1 and 8), and that uses only IEEE-754 double addition, `floor` and `ceil`, which are exact and identical in every engine. Clamp the double before converting it to an integer (a box edge may be 1e300).
- **Rounding a box edge half up** (Replace text only) is exactly `floor(e + 0.5)`: one IEEE-754 double addition of 0.5, then `floor`. **Never use a language's built-in round**: Rust's `f64::round` rounds −2.5 to −3 (away from zero), `round_ties_even` and several other languages round 2.5 to 2, and a correctly rounded round gives 0 for 0.49999999999999994, where `floor(0.49999999999999994 + 0.5)` is 1 because the addition itself rounds to 1. The rule is the addition as written, and the fixtures `box-half-up` and `box-edge-addition` hold it.
- **Rounding half up** of a Q12 value to a level is `(v + FIXED_HALF) >> FIXED_SHIFT`.
- **Iteration order** is given wherever it can change a result. Where the text says the order does not matter, it provably does not (integer sums without overflow, a histogram, or a sort of integers).

**Fixed point (Q12).** In the erase work buffer a channel level L (0–255) is stored as L × `FIXED_ONE` (4096). `FIXED_SHIFT` = 12, `FIXED_HALF` = 2048. Solver values are kept within `VALUE_MIN` = −255 × 4096 and `VALUE_MAX` = 510 × 4096.

**Pictures** are RGBA, 8 bits per channel, straight (not premultiplied) alpha, given as width `SW`, height `SH` and data. The data must be a **byte array**: a `Uint8Array` or `Uint8ClampedArray` in TypeScript (from any realm; a plain array, a string or a wider typed array is refused even with the right values), a `&[u8]` in Rust. Pixel (x, y) is the four bytes R, G, B, A starting at byte (y × SW + x) × 4: rows top to bottom, the **row stride exactly SW × 4** bytes, no padding. The data must have at least SW × SH × 4 bytes; **bytes past SW × SH × 4 are ignored**. A picture is **usable** when SW and SH are integers ≥ 1, the data is a byte array, and its length ≥ SW × SH × 4 (width, height and data are each read **once**, and the TypeScript tells a byte array and its length by the intrinsic %TypedArray% getters, so neither an own Symbol.toStringTag nor an own "length" can pass for one) (in Rust compute SW × SH × 4 with checked arithmetic; an overflow makes the picture unusable).

**Reading a box** (both tools). A box is `{x, y, w, h}`: four numbers (in TypeScript, values of type `number`; anything else is unusable). Each axis (x with w, y with h) gives a span [lo, hi): if the size is negative, lo = pos + size and hi = pos; otherwise lo = pos and hi = pos + size (one double addition; the other edge is the position itself, so a huge size can never move it). The axis is **unusable** if pos or size is not a finite number, the size is 0, lo or hi is not finite, or **lo ≥ hi** (the size was lost to rounding in the addition, as for w = 1e-320, or x = 1e17 with w = 1: such a box has no width at all).

## 1. Erase: input and the patch

Input: picture, box, mode. Mode `smooth` skips line-following; **any other value is `lines`**.

The answer is a patch `{x, y, w, h, data, reason}`: `data` is w × h × 4 bytes, raw RGBA, rows top to bottom, straight alpha. An empty patch has x = y = w = h = 0 and no data. Nothing ever throws. Steps 1, 2 and 5 refuse with an empty patch (see the requirements at the top: the editor reports nothing erased).

1. **Invalid** (empty patch, reason `invalid`): the picture is missing or not usable (section 0, "Pictures"); the box is missing or not an object; either axis is unusable (section 0, "Reading a box").
2. **Outside** (empty patch, reason `outside`): the box, **before growing**, does not touch the picture: with fx0 = floor(lo_x), fx1 = ceil(hi_x), fy0 = floor(lo_y), fy1 = ceil(hi_y) (doubles), fx0 ≥ SW or fx1 ≤ 0 or fy0 ≥ SH or fy1 ≤ 0. (A box beside the picture but within `PAD` of it would otherwise edit real pixels.) Because lo < hi, fx1 > fx0 and fy1 > fy0 here.
3. **Grow and clip** (`PAD` = 2), in doubles, then clamped, then made integers: x0 = clamp(fx0 − PAD, 0, SW), y0 = clamp(fy0 − PAD, 0, SH), x1 = clamp(fx1 + PAD, 0, SW), y1 = clamp(fy1 + PAD, 0, SH). The patch is columns x0 ≤ X < x1 and rows y0 ≤ Y < y1, pw = x1 − x0, ph = y1 − y0 (both ≥ 1 after step 2).
4. **Work area** (`BAND` = 4): ox = max(0, x0 − BAND), oy = max(0, y0 − BAND), Wd = min(SW, x1 + BAND) − ox, Hd = min(SH, y1 + BAND) − oy. Work coordinates are picture coordinates minus (ox, oy); the patch starts at (px0, py0) = (x0 − ox, y0 − oy). Work pixel (x, y) is stored at index y × Wd + x.
5. **Large** (empty patch, reason `large`): Wd × Hd > `ERASE_MAX_WORK_PIXELS` (1 000 000).
6. Every patch pixel is replaced. The patch's pixels are **never read**: nothing inside the grown box can reach the result.

## 2. Erase: loading

For every work pixel outside the patch, with picture bytes (r, g, b, a):

- P_c = floorDiv(c × a × 2 × 4096 + 255, 510) for c in r, g, b (premultiplied, Q12, rounded half up; the numerator is at most 532 684 855 and P_c at most 1 044 480).
- A = a × 4096.
- The pixel is **known**.

Patch pixels are **unknown** and start at 0 in all four channels.

**No surroundings.** If no work pixel is known (the patch covers the whole work area, as when the box covers the whole picture), the answer is the patch rectangle (x0, y0, pw, ph) with every byte 0 (fully transparent) and reason `no-surroundings`, without any of sections 3–6. Every other patch has reason `ok`.

## 3. Erase: how busy the ring is

1. Luma of every work pixel: lum = (77 × P_r + 151 × P_g + 28 × P_b) >> 12 (`LUMA_R`, `LUMA_G`, `LUMA_B`, `LUMA_SHIFT`; result in 1/256 of a level). Patch pixels have lum 0 but are never sampled below.
2. Samples: every work pixel (x, y) with 1 ≤ x < Wd − 1 and 1 ≤ y < Hd − 1 that is **not** inside the patch grown by one pixel (px0 − 1 ≤ x < px0 + pw + 1 and py0 − 1 ≤ y < py0 + ph + 1). Its four neighbours are therefore outside the patch.
3. For each sample: d = |4 × lum(x, y) − lum(x−1, y) − lum(x+1, y) − lum(x, y−1) − lum(x, y+1)|; bin = min(255, (d + 512) >> 10) (`NOISE_BIN_SHIFT` = 10, `NOISE_BINS` = 256). So bin 2 starts exactly at d = 1536. Count it in a 256-bin histogram.
4. With fewer than `NOISE_MIN_SAMPLES` (16) samples, noiseBin = 0. Otherwise noiseBin = the first bin b (from 0 up) at which the running count × 2 ≥ the number of samples.
5. **noisy** = noiseBin ≥ `NOISY_MIN_BIN` (2).

## 4. Erase: carrying lines (mode `lines`, and only if not noisy)

### 4.1 Bands

A band reads up to `BAND` work pixels starting at (sx, sy) and stepping (dx, dy), stopping early at the first position outside the work area (x < 0, y < 0, x ≥ Wd or y ≥ Hd). Let k be the number read. Every pixel read is a known pixel (the work area outside the patch).

- If k < `BAND_MIN_PIXELS` (2) the band is **outside** (k = 0). In particular a band of exactly 1 pixel, at the picture's edge, counts as outside, so the other side is carried flat.
- Otherwise sum_c = the sum of the k values of channel c (all four channels, premultiplied Q12), mean_c = floorDiv(sum_c, k).
- The band is **uneven** (k = −1) if for any of its pixels and any channel |value × k − sum_c| > `EVEN_TOLERANCE` × 4096 × k (`EVEN_TOLERANCE` = 12): a pixel exactly 12 levels from the mean keeps the band even. Otherwise it is even and keeps k.

The work area reaches `BAND` pixels past the patch wherever the picture does, so a band is cut short only by the picture's edge.

### 4.2 Rows and columns

For each patch row yy (0 ≤ yy < ph): the first (left) band from (px0 − 1, py0 + yy) stepping (−1, 0), giving k1 and mean1; the second (right) band from (px0 + pw, py0 + yy) stepping (+1, 0), giving k2 and mean2. For each patch column xx (0 ≤ xx < pw): the first (top) band from (px0 + xx, py0 − 1) stepping (0, −1); the second (bottom) band from (px0 + xx, py0 + ph) stepping (0, +1).

Status of a row or column:

| Condition | Status |
|---|---|
| k1 > 0 and k2 > 0 and max over the 4 channels of \|mean1_c − mean2_c\| ≤ `MATCH_TOLERANCE` × 4096 (10) | 1: both sides |
| k1 > 0 and k2 = 0 | 2: first side only (the box reaches the picture's edge on the other) |
| k1 = 0 and k2 > 0 | 3: second side only |
| anything else (an uneven band, both outside, or both even but not matching) | 0: not carried |

**Limit.** A box spanning the full width of the picture has no row bands, so a horizontal line through it is blended away (columns still carry vertical structure); the same holds for columns in a full-height box.

### 4.3 The carried value

At position p along a patch side of length len (p = xx and len = pw for a row; p = yy and len = ph for a column), for each channel c:

- status 2: mean1_c; status 3: mean2_c.
- status 1: the straight line through the two band centres. With num = 2p + 1 + k1 and den = 2 × len + k1 + k2: value_c = mean1_c + floorDiv((mean2_c − mean1_c) × num, den). **64-bit** (the product).

(The band centres lie at −1 − (k1 − 1)/2 and len + (k2 − 1)/2 along the side; num/den is the pixel's position between them, exact in half pixels.)

The row value at patch pixel (xx, yy) is hv (row yy's value at p = xx); the column value is vv (column xx's value at p = yy).

### 4.4 Conflicts and the trial fill

A **conflict** exists if, for some patch pixel whose row and column both have a non-zero status, hv and vv differ by more than `LINE_WINS_TOLERANCE` × 4096 (16) in some channel. (Search order only decides how soon the search stops.)

If there is a conflict, make a **trial fill**: copy the work buffer, run the membrane solve (section 5) on the copy with the current known/unknown flags (no pixel has been carried yet), and keep the copy as T.

### 4.5 Writing carried pixels

For every patch pixel (order does not matter: decisions read only the bands and T, never other carried pixels):

- Neither status non-zero: skip (it is blended later).
- Row only: value = hv, made **across**. Column only: value = vv, made **down**.
- Both: if hv and vv differ by at most `LINE_WINS_TOLERANCE` × 4096 in every channel, value_c = (hv_c + vv_c) >> 1, made across. Otherwise (then a conflict exists and T was made) dh = Σ_c |hv_c − T_c|, dv = Σ_c |vv_c − T_c| over the 4 channels, T being the trial fill's value at that pixel; if dh ≥ dv (**a tie goes to the row**) the row wins (hv, across), else the column (vv, down). The line that differs more from the plain blend is the line that stands out.
- Store the value in all four channels and mark the pixel **known**.

## 5. Erase: the membrane solve

Every unknown value becomes the mean of its four neighbours (a discrete Laplace equation with the known values fixed; a missing neighbour outside the work area is left out, so the work area's edge reflects). Solved coarse to fine.

### 5.1 The pyramid

Level 0 is the work buffer (Wd × Hd, its known flags). Repeat with the last level f (W × H):

1. If W × H ≤ `COARSE_MAX_PIXELS` (4096), stop.
2. hx = 1 if W ≥ `COARSEN_MIN_SIDE` (8) else 0; hy likewise with H. If both are 0, stop.
3. Record hx, hy on f. The new level has cW = hx ? (W + 1) >> 1 : W, cH = hy ? (H + 1) >> 1 : H.
4. For every **known** pixel (x, y) of f, add its 4 values into coarse cell (x >> hx, y >> hy) and count it. A coarse cell with count > 0 is known, with value_c = floorDiv(sum_c, count); other cells are unknown (value 0).

The coarsest level is the last one made. **It may be level 0 itself** (a work area of at most 4096 pixels, or both sides under 8), and then no level is built and the loop of section 5.3 does nothing. The coarsest level never has more than 4096 pixels (a level with both sides under 8 has at most 49).

### 5.2 Coarsest level

Unknown values start at the mean of the known ones at that level: floorDiv(Σ value_c, number known) per channel (**64-bit** sum: 4096 cells of up to 510 × 4096 pass 2^31; the fixture `strip-white` does), or 0 when nothing is known. Then relax (5.4) with at most `COARSE_SWEEPS` (400) sweeps and ω = `OMEGA_COARSE` (59/32).

### 5.3 Finer levels

From the second-coarsest level down to level 0: for every unknown pixel (x, y) of level f, with c the next coarser level:

- Along each axis, with fine coordinate p, halved flag (f's hx for x, hy for y) and coarse length n: if not halved, (a, b, t) = (p, p, 0). Otherwise q = 2p − 1; if q < 0 then (0, 0, 0); else a = q >> 2, t = q & 3, and if a ≥ n − 1 then a = n − 1, t = 0; b = min(n − 1, a + 1). (t is in quarters.)
- With (ya, yb, ty) and (xa, xb, tx): value_c = ((C[ya][xa] × (4 − tx) + C[ya][xb] × tx) × (4 − ty) + (C[yb][xa] × (4 − tx) + C[yb][xb] × tx) × ty) >> 4, where C[y][x] is channel c of level c's cell (x, y).

Then relax f with at most `REFINE_SWEEPS` (64) sweeps and ω = `OMEGA_REFINE` (51/32). Known pixels are never changed at any level.

### 5.4 Relaxing (red-black over-relaxation)

1. List the level's unknown pixels: first every unknown pixel with (x + y) even, in raster order (row by row, left to right), then every one with (x + y) odd, in raster order. (Within one colour the order does not matter: same-colour pixels are never neighbours.) If the list is empty, nothing happens (no sweep).
2. One **sweep** visits the list once. For pixel (x, y), sum each channel over the neighbours that exist in the level (left if x > 0, right if x < W − 1, up if y > 0, down if y < H − 1) and count them as cnt. If cnt = 0 (a 1 × 1 level), skip it. Otherwise, per channel: d = ((floorDiv(sum_c, cnt) − v_c) × ω_num) >> `OMEGA_SHIFT` (5); v_c ← clamp(v_c + d, VALUE_MIN, VALUE_MAX). Updates happen in place, so later pixels in the sweep see the new values.
3. moved = the largest |d| (before clamping) over all pixels and channels in the sweep.
4. Stop after the sweep in which moved ≤ `STOP_DELTA` (32, 1/128 of a level), or after the maximum number of sweeps.

The clamp is a **safety net**: no fixture reaches it, nor did 56 172 random adversarial cases (stripes, checkerboards and random 0/255 values in all four channels); a port must still apply it exactly as written. (Statistics, not contract: each sweep counts 1 sweep and the list's length in updates, skipped pixels included.)

## 6. Erase: output, alpha and grain

1. Every patch pixel still unknown is made **blended**; if any exists, run the membrane solve (section 5) on the work buffer.
2. grain = (some pixel is blended) and noiseBin ≥ `GRAIN_MIN_BIN` (2).
3. Seed the generator (section 7) with (x0, y0, pw, ph).
4. For every patch pixel in raster order (rows yy from 0, columns xx from 0), with P_c and A its work buffer values:
   1. If grain and the pixel is blended, draw shared = draw(), then for c = R, G, B: own_c = draw(); g_c = floorDiv(noiseBin × `GRAIN_NUM` × (`GRAIN_SHARED` × shared + `GRAIN_OWN` × own_c), `GRAIN_DEN`) with `GRAIN_NUM` = 133 × 4096, `GRAIN_DEN` = 73 900, `GRAIN_SHARED` = 4, `GRAIN_OWN` = 3 (**64-bit**). These 4 draws happen whatever the pixel's alpha.
   2. a = clamp((A + 2048) >> 12, 0, 255). If a = 0 the pixel is (0, 0, 0, 0).
   3. Otherwise (then A ≥ 2048 > 0), for c = R, G, B: s = floorDiv(P_c × 255 × 4096, A) (un-premultiplied, Q12, **64-bit**); add g_c if grain applies to this pixel; byte = clamp((s + 2048) >> 12, 0, 255). Alpha byte = a.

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

Input: picture, box, typeface `interface`, `serif` or `mono` (any other value is `interface`). Output: found, reason, background (RGB), textColour (RGB), ink box (left, right, top, baseline, bottom), capHeight, strokeQ, stroke (= strokeQ / 4096, for display), size, bold, tall, sizeIfLowercase, boldIfLowercase.

It answers only for **one line of text on a plain background**. Anything else is refused: found is false, reason says why, every other field is 0 or false (textColour (0, 0, 0), ink all 0, capHeight 0, strokeQ 0, stroke 0, size 0, bold false, tall false, sizeIfLowercase 0, boldIfLowercase false), and background is (0, 0, 0) unless step 3 read it, in which case it is kept. Nothing ever throws. **Alpha is ignored** throughout: only R, G, B are read.

In the steps, a box pixel at box-relative (x, y) is picture pixel (x0 + x, y0 + y) and has index i = y × w + x; "the box" is the rounded, clipped box of step 2; n = w × h. Where a step counts or takes a median, the order of the pixels does not matter. **Leaving a pixel out** means setting its coverage to 0 and removing it from the mask (step 9); a left-out pixel is not inked.

1. **Input** (reason `invalid`): the picture is missing or not usable (section 0, "Pictures": width, height and data are each read once); the box is missing or not an object; either axis is unusable (section 0, "Reading a box").
2. **Box.** Each edge is rounded half up on its own, as `floor(e + 0.5)` in doubles (section 0: never a built-in round), and clamped in doubles before conversion: x0 = clamp(floor(lo_x + 0.5), 0, SW), x1 = clamp(floor(hi_x + 0.5), 0, SW), y0 = clamp(floor(lo_y + 0.5), 0, SH), y1 = clamp(floor(hi_y + 0.5), 0, SH), where hi = pos + size was formed first (section 0), so x1 is floor((x + w) + 0.5) for a positive w. w = x1 − x0, h = y1 − y0. If w < `TEXT_MIN_SIDE` (4) or h < 4: reason `small` (this includes a box outside the picture). If w × h > `TEXT_MAX_BOX_PIXELS` (250 000): reason `large`.
3. **Background.** The ring: every picture pixel with x0 − 3 ≤ x < x1 + 3 and y0 − 3 ≤ y < y1 + 3, outside the box, inside the picture (`TEXT_RING` = 3). Its size is rn = (min(SW, x1 + 3) − max(0, x0 − 3)) × (min(SH, y1 + 3) − max(0, y0 − 3)) − w × h; if rn < `TEXT_MIN_RING` (8): reason `no-surroundings`. Background = per-channel histogram median of the ring: for each of R, G, B separately, the first level L (from 0 up) at which the number of ring pixels with that channel ≤ L, times 2, is ≥ rn.
4. **A plain background** (reason `busy`). For any pixel, dist = max over R, G, B of |pixel_c − background_c| (0–255). ringNear = the number of ring pixels with dist ≤ `RING_NEAR` (16). If ringNear × `RING_SHARE_DEN` (5) < rn × `RING_SHARE_NUM` (3), that is under 60 % of the ring near the background: reason `busy` (a gradient, a photo, a busy pattern; text on a gradient is refused here rather than guessed).
5. **Flat.** If every box pixel has dist = 0: reason `flat`.
6. **Contrast.** The box pixels with dist ≥ `CONTRAST_MIN` (28), cn of them, and their bounding box B (box-relative). If cn = 0, or cn × `CONTRAST_SHARE` (50) < B's area: reason `low-contrast`. (Measured against the ink's own box, so a single word in a loose box still counts.)
7. **Much of the box is background** (reason `not-text`). If (n − cn) × `BG_SHARE_DEN` (5) < n × `BG_SHARE_NUM` (2), that is under 2/5 of the box within `CONTRAST_MIN` of the background: reason `not-text` (a block, a picture; bold lowercase in a tight box leaves 51 %).
8. **Text colour.** First, for each channel c of R, G, B separately:
   - d_c = |pixel_c − background_c| for every box pixel.
   - top_c: walking levels l from 255 down, the first l where the number of box pixels with d_c ≥ l, times `TOP_SHARE` (500), is ≥ n **and** that number is ≥ `TOP_MIN_PIXELS` (3). (Level 0 always qualifies, as n ≥ 16.)
   - S_c = the box pixels with d_c × `SOLID_DEN` (25) ≥ top_c × `SOLID_NUM` (23) (at least 92 % of the top; never empty); textColour_c = the histogram median (as in step 3) of pixel_c over S_c.

   Per channel, so a colour-fringed edge (one channel inked, the others not, as subpixel anti-aliasing draws it) cannot tint the answer. **Check:** if no box pixel with dist ≥ `CONTRAST_MIN` is within `COLOUR_NEAR` (16) of textColour in every channel, the channels came from different things (grey text and a red dot give (100, 68, 68), which no pixel has). Then let b be the channel whose S_c has the most pixels (on a tie, the first of R, G, B) and textColour = the per-channel histogram medians of all three channels over S_b: the colour of the largest thing.
9. **Coverage and mask.** t = textColour − background (per channel, signed); L2 = t·t, or 1 if that is 0. u_c = textColour_c² − background_c²; M2 = Σ_c u_c², or 1 if that is 0. For **every** box pixel, with p = pixel − background (per channel, signed), dot = p·t and pp = p·p:
   - If 400 × (pp × L2 − dot²) > 49 × L2² (**64-bit**; `PERP_DEN`, `PERP_NUM`), the pixel is **off** the background-to-text line: its coverage is 0 and it is not in the mask.
   - Otherwise the pixel is **on** the line, and both of these hold, independently:
     - its **coverage** is clamp(floorDiv(lin × 4096, M2), 0, 4096) with lin = Σ_c (pixel_c² − background_c²) × u_c (Q12, `COVER_ONE`; **64-bit**). This is computed for every pixel on the line, in the mask or not. (Squared levels are a light model close to how renderers blend, so light text on dark and dark text on light read alike.)
     - it is in the **mask** if 2 × dot ≥ L2 (at least half way along the line).

   A pixel is **inked** if coverage × `AREA_DEN` (20) ≥ `AREA_NUM` (3) × 4096 (15 %).
10. **Pieces.** A piece is a maximal group of inked pixels connected through their 8 neighbours (sides and corners), with its bounding box (x0..x1, y0..y1 inclusive, box-relative), width pw = x1 − x0 + 1, height ph = y1 − y0 + 1, and pixel count. A piece with no mask pixel (a light border, a faint smudge) is left out. If no piece is left: reason `low-contrast`. (The order pieces are found in does not matter: every rule below treats them as a set.)
11. **Frames, rules and carets** (left out), and **frames joined to the letters** (reason `frame`). With the remaining pieces: I = the bounding box of them all (IW × IH). A piece **spans** if pw × `FRAME_SPAN_DEN` (10) ≥ IW × `FRAME_SPAN_NUM` (9) or ph × 10 ≥ IH × 9. K = the bounding box of the pieces that do not span (the letters; KW × KH); if there is none, skip to the joined-frame test. A spanning piece P is left out when any of:
    - **across x**: P.x0 < K.x0 and P.x1 > K.x1 and pw × `FRAME_REACH_DEN` (3) ≥ KW × `FRAME_REACH_NUM` (4), and either P covers K along y (P.y0 ≤ K.y0 and P.y1 ≥ K.y1) or P is thin (ph × `RULE_THIN` (4) ≤ pw): a top or bottom side, or a frame around the letters;
    - **across y**: the same with x and y exchanged: a left or right side;
    - **a rule or caret at an end**: every other piece lies wholly right of it (Q.x0 > P.x1) or every other piece lies wholly left of it (Q.x1 < P.x0), pw × `RULE_THIN` ≤ ph, and P.y1 > K.y1 (it reaches below the letters, as a caret or a column rule does and an "l" does not).

    All such pieces are decided against the same I and K, then left out together. Then the **joined-frame test**, on each remaining piece P that spans I both ways (pw × 10 ≥ IW × 9 and ph × 10 ≥ IH × 9, with I as above) and is at least as wide as tall: if its count × `FRAME_FILL_DEN` (2) ≤ pw × ph × `FRAME_FILL_NUM` (1) (hollow), and its top row y0 or its bottom row y1 holds a run of consecutive pixels of P at least 90 % of pw long (run × 10 ≥ pw × 9), and its left column x0 or its right column x1 holds such a run at least 90 % of ph long: reason `frame` (a border the letters touch cannot be told apart from them).
12. **Counts.** Per row y: rows[y] = mask pixels in the row, inkRows[y] = inked pixels in the row; per column x: cols[x] = mask pixels. A row with inkRows[y] = 0 is **blank** (inked, not mask: a thin stroke at a small size can leave a row of one letter under 50 % coverage everywhere). A **block** is a maximal run of consecutive rows that are not blank; blocks are listed top to bottom, each as its first and last row, and its height is last − first + 1. maxRow = the largest rows[y]. If maxRow = 0: reason `low-contrast`.
13. **The last block** (left out, not refused). If there are at least 2 blocks, and the last block's height × `UNDERLINE_THIN` (4) ≤ (last row of the last block) − (first row of the first block) + 1, the last block is not part of the line: an underline, the top rows of a next line cut by the box, or a mark under the text. Every pixel from the row after the second-to-last block's last row down to row h − 1 is left out; then recompute step 12 (if maxRow is now 0: reason `low-contrast`). *Why left out and not refused:* an underline is common and is not part of the letters, and counting it made the size 26 % too large; left out, the size, weight and ink box read as without it (fixture `underline-regular`). The answer does not say an underline was there. An underline touching the letters (no blank row between) is not told apart from them and counts as ink (pair `underline-gap`); one thicker than a quarter counts too (pair `underline-thin`, exactly at the threshold).
14. **The first block** (left out, not refused). With the blocks after step 13: if there are at least 2, f = the first and s = the second, next = s's height, gap = s's first row − f's last row − 1; if f's height × `FIRST_THIN` (4) ≤ next and gap × `FIRST_GAP` (4) > next, every pixel from row 0 to the row before s's first row is left out; then recompute step 12 (if maxRow is now 0: reason `low-contrast`). This removes the bottom of a line above cut by the box, or a rule above the text (fixtures `cut-line-above`, `rule-above`), and keeps an i's dot or an accent, 1–2 px above its letter (`dots-above`, `accent-above`).
15. **One line** (reason `lines`). tallest = the largest block height. A block is a **line** if its height × `LINE_SHARE_DEN` (2) ≥ tallest × `LINE_SHARE_NUM` (1). If more than one block is a line: reason `lines`.
16. **Ink box** (box-relative). left: the first column from 0 with cols ≥ 1; right: start at w − 1; while right > left and cols[right] < 1, right = right − 1. edgeRow = the largest rows[y] over the rows with rows[y] × `WIDE_DEN` (10) < (right − left + 1) × `WIDE_NUM` (9), or maxRow if there is no such row (a row over 90 % of the ink's width, as a strikethrough or a joined underline, does not set it). thr = max(1, floorDiv(edgeRow × 3 × 2 + 100, 200)) (3 % rounded half up; `ROW_EDGE_NUM`/`ROW_EDGE_DEN`).
    - top: the first row from 0 with rows ≥ thr;
    - base: start at h − 1; while base > top and rows[base] × `BASE_SHARE` (4) < edgeRow, base = base − 1;
    - bottom: start at h − 1; while bottom > base and rows[bottom] < thr, bottom = bottom − 1.
    - Answers (picture coordinates): left = x0 + left, right = x0 + right + 1, top = y0 + top, baseline = y0 + base + 1, bottom = y0 + bottom + 1. capHeight = base − top + 1.
17. **Stroke.** For each inked pixel (pixels left out above are not inked): H = the coverage summed over the maximal run of inked pixels in its row that contains it, V = the same over its column's run (runs end at the box's edge), each then held at most `RUN_MAX_PX` × 4096 (255 px); its thickness = floorDiv(H × V, isqrt(H² + V²)) (**64-bit**; exact for a straight stroke at any angle; H and V are at least 615 for an inked pixel, so the root is never 0). Sort the thicknesses ascending (integers: any correct sort gives the same list); strokeQ = the one at index floorDiv(count × `STROKE_PERCENTILE`, 100) (40th percentile, so the thick spots where strokes join or crowd do not count). With no inked pixel, strokeQ = 0. Samples come only from pieces holding a mask pixel (step 10), so a light border cannot thin a bold label's stroke.
18. **Shape** (reason `shape`). If strokeQ × `SHAPE_DEN` (5) > capHeight × 4096 × `SHAPE_NUM` (3), that is a stroke over 3/5 of the cap height: reason `shape` (letters are thinner than they are tall; a filled square or circle is not; 3/5 leaves room for bold lowercase whose "cap height" is its x-height).
19. **Tall.** For each column x from left to right, its first row y with a mask pixel between top and base (inclusive), if any: ncol counts such columns, and low counts those with (y − top) × `TALL_DEN` (5) > (base − y + 1) × `TALL_NUM` (1) (starting more than a fifth of the rest of the body below the top). tall = low × `TALL_COLUMNS_DEN` (5) ≥ ncol × `TALL_COLUMNS_NUM` (2).
20. **Size and bold.** For a ratio r (per mille): size2(r) = floorDiv(capHeight × 4000 + r, 2 × r) (capHeight ÷ r, in half pixels, rounded half up); bold(r) = 2000 × strokeQ > `BOLD_SLOPE`[typeface] × 4096 × size2(r) + 2000 × `BOLD_OFFSET`[typeface] (**64-bit**), i.e. stroke > slope ÷ 1000 × size + offset ÷ 4096 px, with slope 87, 84, 95 and offset 2432, 2304, 1152 (0.59, 0.56, 0.28 px) for interface, serif, mono. The line between the weights grows with the size and starts above zero because anti-aliasing thickens every stroke by a roughly constant amount.
    - size = size2(c) / 2 and bold = bold(c), with c = `CAP_RATIO`[typeface] (772, 772, 713): capHeight read as the height of capitals, ascenders or digits.
    - If tall: sizeIfLowercase = size, boldIfLowercase = bold. Otherwise sizeIfLowercase = size2(x) / 2 and boldIfLowercase = bold(x), with x = `X_RATIO`[typeface] (495 for all three): capHeight read as the x-height.

found = true, reason `ok`.

**What tall means, and why size stays the capitals' reading.** tall is true when a good share of the columns start well below the ink's top: a lowercase body under a capital or an ascender ("Total"), or capitals with open tops (H, L, U). It is false when nearly every column starts at the top: lowercase with no tall letter ("menu", "save"), **but also** capitals and digits of one height ("240", and on some crops "$240", whose $ does not rise). The pixels cannot tell these apart: on the real crops, letter width over body height overlaps (lowercase 0.83–1.50, digits up to 0.90), and so does the share of flat column tops (lowercase 0.48–0.86, digits 0.00–0.52); capitals have flat tops too. So `size` and `bold` keep the capitals' reading, which is right for capitals and digits, and when tall is false the lowercase reading is given beside them; **the editor should let the user choose** ("Is this lowercase?") when tall is false. Measured on the 96 lowercase crops ("menu", "save", "name"): tall is false on all 96; sizeIfLowercase is within 1 px (mean 0.25 px) and boldIfLowercase wrong on 1 of 96, where size read 5–6 px too small on average (up to 11 px) and bold was wrong on about a third. "Total" is tall on all 72 crops. The low-column share is at most 0.31 on lowercase and at least 0.50 on "Total" (threshold 0.40).

**How the refusal and leave-out thresholds were chosen** (measured on the 240 real crops and the glyph fixtures; every crop is found, and regular/bold on the 144 calibration crops still has 0 errors): ring near share, 100 % on every crop and at least 87 % on the found glyph fixtures, against at most 34 % on the refused gradients, noise and text on a gradient (threshold 60 %); box background share, at least 60.4 % on the calibration crops and 50.9 % on bold lowercase in a tight box (43 % on its fringed copy), against 21 % for a solid square in a tight box (threshold 40 %; a solid square in a looser box is a `shape`); stroke over cap height, at most 0.240 on the calibration crops and 0.455 on the lowercase crops (bold, 11 px, the x-height as cap height), against 0.707 for a solid square (threshold 0.60); one line, every crop is a single block, and two lines of 16 px text are two blocks of equal height. The frame rules leave out a 1 px border on four sides, top and bottom, one side, or rounded, dark or light, around regular and bold text, and a caret and a column rule (fixtures `frame-*`, `caret-after`, `rule-left`); a "$" rising above old-style figures, or merged with them, is not a frame (it is not thin, and does not surround the figures), and only 1 of the 144 calibration analyses changed with these rules (a faint piece left out: strokeQ +0.7 %).

**Calibration, and what it covers.** The cap-height ratios and the bold line were fitted on 144 crops of real text (`test/fixtures/touch/real/`) and are tested on the same set; `X_RATIO` was fitted on 96 more crops of lowercase words and tested on them. They cover one renderer (a browser's canvas, headless) with **greyscale** anti-aliasing; two colour pairs (dark on white, light on a dark blue-grey); the strings "Total", "$240", "menu", "save" and "name"; sizes 11, 14, 18 and 24 px; three typefaces, labelled sans-a, serif-a and mono-a, each asked for at weights 400, 600 and 700 (the lowercase words at 400 and 700 only). Only sans-a has a 600: serif-a and mono-a have none, the renderer drew their 600 with the 700 face, and those crops are byte-identical to the 700 ones, so two of the three faces have effectively two weights. The 144 earlier crops were recaptured byte-identically before the lowercase ones were added. On every calibration crop, regular reads regular and bold reads bold; semibold reads either. The smallest margins between a crop (400 or 700) and the bold line are 21.8 % (interface), 7.6 % (serif) and 9.0 % (mono); on the lowercase crops, read with sizeIfLowercase, the smallest distances to the line are 20.5 %, 10.2 % and 6.9 %, with one crop of the 96 on the wrong side. **Subpixel (colour-fringed) anti-aliasing is not calibrated.** The colour reading is per channel so that it reads fringed black-on-white and white-on-black near neutral (fixtures `fringe-dark`, `fringe-light`, `fringe-bold`; a fringe simulation on all 240 crops reads every colour within 12 levels); but in that simulation size and weight are not held: 3 of the 96 regular and bold calibration crops (small serif regular) read bold, 2 read 1 px smaller, and the fringed 11 px bold serif "menu" reads as a `shape`. **Very thin text** with no fully inked pixel (a stroke under about 1 px) reads lighter than drawn: its median colour is taken over partly covered pixels (measured on the glyph letters: a 0.75 px stroke of grey 20 reads 49; 1 px and wider read 20). Other renderers (other gamma, hinting or subpixel anti-aliasing) need their own crops before their weights can be trusted. The faces used, their versions and their licences are recorded outside the repository by the project owner; the repository names none.

## 9. Edge cases

| Case | Erase | Replace text |
|---|---|---|
| Box partly outside the picture | Clipped (1.3); bands and the ring are read only inside the picture. | Clipped (8.2). |
| Box touching an edge | Rows (columns) read from one side only (status 2 or 3) carry that side's mean flat to the edge; the membrane treats the edge as a mirror, so the fill holds the last known values there (no extrapolation). | The ring is read where it exists. |
| Box beside the picture, not touching it | Empty, `outside`, even within PAD of an edge. | `small` (clipped to nothing). |
| Missing input, w = 0 or h = 0, a size lost to rounding (x + w == x), non-finite values, a picture that is not a byte array or is too short | Empty, `invalid`. | `invalid`. |
| Picture data longer than SW × SH × 4 | Trailing bytes ignored. | The same. |
| Huge negative size | The box's position stays its far edge (section 0). | The same. |
| 1-pixel box | Grown to 5 × 5 (less at an edge), filled normally. | `small`. |
| Box covering the whole picture | The whole picture, fully transparent, `no-surroundings`, no solve. | `no-surroundings`. |
| A picture 1 pixel wide or tall | Handled: missing neighbours and bands are left out. | `small`. |
| Fully transparent surroundings | Fully transparent patch. | Alpha ignored. |
| Semi-transparent surroundings | Premultiplied fill; a flat colour at any alpha comes back exactly. | Alpha ignored. |
| Busy surroundings, gradients | No lines; blended with grain of matching strength, in either mode. | `busy` (8.4). |
| A solid icon, a block | — | `not-text` (8.7) or `shape` (8.18). |
| An outline icon | — | Not refused by design: a ring reads as a letter O (fixture `design-ring`); a square outline or checkbox is a hollow frame, `frame` (`design-square-outline`). The sentence "icons are refused" holds only for solid icons. |
| A border, a frame, a column rule, a caret inside the box | — | Left out when separated from the letters (8.11); refused `frame` when the letters touch a hollow frame. A border touching the letters on one side only is not told apart and counts as ink. The ink's top row still needs only 1 mask pixel: a minimum of 2 was tried and cut the 1-pixel tip and tail of the "$" on many "$240" crops (sizes read up to 4 px too small), so a caret or a separator is left out as a rule (8.11) instead. |
| Text in brackets or parentheses taller than the text | — | A thin bracket or bar reaching past the letters at both ends is left out as a side rule (8.11). |
| A rule or the previous line's descenders above the text | — | Left out (8.14) when short and more than a quarter of the line's height above it. |
| Two lines of text | — | `lines` (8.15). |
| Marks refused or altered by design | — | A lone ":": its lower dot is a thin last block and is left out (8.13), and the upper dot alone is a `shape`. A lone ";", "=": two blocks of like height, `lines`. A lone "-" or "___": `shape`. "___" after a label on its baseline: read as part of the text, the ink box runs to its end (`design-label-blank`). |
| Strikethrough | — | Its row does not set the fullest row (8.16), so the baseline holds; its pixels still count in the stroke. |
| Lowercase with no tall letter ("menu") | — | Not refused. tall is false and sizeIfLowercase, boldIfLowercase give the lowercase reading; size and bold stay the capitals' reading, as the same pixels may be capitals or digits (8.20). |
| Very thin text (no fully inked pixel) | — | Read lighter than drawn (8, Calibration). |
| Underlined text | — | The underline is left out (8.13). |
| Colour-fringed text | — | Colour read per channel (8.8); size and weight not calibrated. |
| Full-width (full-height) strip | No row (column) bands: such lines are blended (4.2). | — |
| Very large box | Refused over 1 000 000 work pixels, `large` (section 10). | Refused over 250 000 box pixels, `large`. |

## 10. Work budget and the caps

**Erase.** Let U be the number of patch pixels. One solve does at most `COARSE_SWEEPS` × 4096 updates on the coarsest level and at most `REFINE_SWEEPS` × (unknown pixels of that level) on each finer level; the unknown pixels of all finer levels together are about 2U at most, because every level halves at least one side (a coarse cell is unknown only when all the fine pixels it covers are; odd sizes add at most one row or column per level). A trial fill can double this. So, as the tests check:

updates ≤ 2 × (400 × 4096 + 64 × 2U)

At the cap (a 1000 × 1000 work area, U ≈ 984 000) that ceiling is 255 million updates. Measured at the cap in Node 24 on the development machine (box 988 × 988 at (6, 6) in a 1000 × 1000 picture):

| Picture, mode | Updates | Time | Peak process memory |
|---|---|---|---|
| Checkerboard of two colours of equal luma (so not noisy) with a horizontal and a vertical line of different colours crossing it, `lines` (a conflict: trial fill and fill, both slow to settle) | 146.4 million | 3.4–4.9 s | 140 MB |
| Busy noise, `smooth` | 75.1 million | 3.5 s | 113 MB |
| Plain checkerboard, either mode | 31.8 million | 0.8 s | 118 MB |
| Gradient, `smooth` | 11.7 million | 0.6 s | 119 MB |

The checkerboard with crossing lines is the worst case found; it is within the ceiling. Peak process memory includes Node itself and the 4 MB test picture (87 MB together, measured with a 1-pixel box), so the engine's own peak is about 55 MB: the work buffer 16 MB (4 × i32 per pixel), flags, luma and lists about 10 MB, the pyramid at most as much again as the buffer, and a trial fill's copy with its pyramid. There is no recursion (the pyramid is a loop) and no allocation proportional to the picture. Several seconds is why the engine must run off the main thread (top of this file).

**Replace text.** At the cap (250 000 box pixels) the analysis is linear in the box plus one sort of at most 250 000 integers: 45 ms in Node for one 400 px line of text in a 500 × 500 box, about 3 MB.

## 11. Fixtures

`test/fixtures/touch/` holds:

- `manifest.json`: `erase`, `text` and `realText` lists, and an `about` line.
- `inputs/<name>.rgba`, `inputs/text-<name>.rgba`: raw RGBA bytes, no header, rows top to bottom (stride width × 4), straight alpha; the size is in the manifest.
- `expected/<name>.<mode>.rgba`: the expected erase patch, raw RGBA, straight alpha, `patch.w × patch.h × 4` bytes (0 bytes for an empty patch).
- `real/<name>.rgba` and `real/crops.json`: the captured real-text crops (inputs, never regenerated) and their truth: the renderer's own ink box and baseline, the colours, the CSS size and weight.
- `.gitattributes` marks `*.rgba` as binary.

**The picture of a case** is given in one of two ways:

- `"input": "<path>"`: the raw file at that path (relative to `test/fixtures/touch/`), exactly width × height × 4 bytes.
- `"generate": { "rgba": [r, g, b, a], "bytes": N }` (no file): a picture of N bytes (`bytes` absent: width × height × 4) whose byte i is `rgba[i mod 4]`. Used where a file would be large (the `large` cases) or must not be a whole picture (`invalid-short-data`, one byte short). A port builds it the same way and passes it with the manifest's width and height.

An erase case: `{ name, what, input | generate, width, height, box, results: [{ mode, expected, patch: {x, y, w, h}, reason, maxError, meanErrorMilli }] }`. maxError and meanErrorMilli (thousandths of a level) compare the expected patch with the picture drawn without the erased object; they describe quality and are not part of the contract.

A text case: `{ name, what, input | generate, width, height, box, typeface, expected, truth }`; a realText case: `{ name, input, width, height, box, typeface, weight, size, expected }`. `expected` is the exact analysis (section 8) a port must reproduce, strokeQ included; `truth` is what was drawn for a case that is one line of text with known geometry, null otherwise (refusals, box-reading cases, threshold cases).

Boxes in the manifest are JSON numbers, some fractional, negative or tiny (`1e-320`, `0.49999999999999994`); parse them as IEEE-754 doubles exactly (any conforming JSON parser does).

The cases cover: flat colour and exact and soft gradients; table lines, a card edge, boundaries, a line crossing, a rounded corner, noise; boxes clipped on each side alone and on two, fractional and negative boxes, a box outside within PAD, 1-pixel boxes and 1-pixel-wide and -tall pictures, the whole picture; transparency, half alpha, an alpha boundary and grain fading to a = 0; the refusals `large` (generated) and `invalid` (data one byte short, generated; a zero width; a width lost to rounding); each threshold on both sides (match 10/11, even 12/13, line-wins 16/17, a dh = dv tie, a 1-pixel band, noise at the first value of bin 2 and just below, 15 and 16 samples); the pyramid (one, two and three coarser levels, odd sizes at every level, a strip halved in x only, a near-white strip whose coarsest sum passes 2^31). For Replace text: glyphs with straight, curved and diagonal strokes in both weights and near the bold line, sparse ink in a loose box, an underline, colour-fringed text; every refusal (`invalid`, `small`, `large` at and over the cap, generated, `no-surroundings`, `busy` for gradients, noise and text on a gradient, `flat`, `low-contrast`, `not-text`, `lines`, `shape`, `frame`); box reading (an edge at 12.5, an edge at 0.49999999999999994, a negative size, a box from x = −2.5, a box past the right and bottom edges, a box outside); every threshold of section 8 on both sides, as `<name>-in` and `<name>-out` pairs (`ring-near`, `ring-share`, `contrast-share`, `bg-share`, `top-share`, `solid`, `colour-near`, `perp`, `area`, `frame-span`, `frame-reach`, `rule-thin`, `frame-fill`, `underline-thin`, `underline-gap`, `first-thin`, `first-gap`, `line-share`, `wide`, `row-edge`, `base-share`, `shape`, `tall-rise`, `tall-columns`; `shape`, `underline-thin`, `tall-rise`, `tall-columns` and `frame-fill` sit exactly at equality, so a port that uses < for ≤ fails them); blocks that are not a second line (`dots-above`, `cut-line-below`); text in borders on four, two and one sides, dark, light and rounded, regular and bold (`frame-*`), a caret, a column rule, strikethroughs, the previous line's descenders, a rule and an accent above the text, grey text with a red and a green dot, and the marks refused or altered by design (`design-*`); and the real-text crops: 144 calibration crops and 96 lowercase words.

`node scripts/touch-fixtures.ts` regenerates everything but the crops from integer drawing code (`test/touch-pictures.ts`); `node scripts/touch-fixtures.ts capture --browser … --sans … --serif … --mono …` recaptures the crops with a headless browser. `test/node-touch-fixtures.test.ts` fails if the checked-in files differ from a fresh generation, and reads every case back from the manifest and files alone, as a port would.

## 12. Porting notes

- **Overflow.** The 64-bit steps are 4.3 (carried value), 5.2 (the coarsest level's mean), 6.4 (grain and un-premultiplying), 8.9 (the off-line test and the coverage), 8.17 (the thickness) and 8.20 (the bold tests). Within the text cap, the counts of 8.4, 8.6, 8.7, 8.8 and 8.11 (at most 250 000 × 500), 8.18's products (strokeQ ≤ 255 × 4096), 8.19's and 8.17's run sums (≤ 255 × 4096 each) fit 32 bits.
- **Division** is always floor division by a positive integer (`div_euclid`), never Rust's `/`, which truncates toward zero and differs for negative values (solver values and differences can be negative).
- **Shifts** on negative values must be arithmetic (`i32 >> s`), never logical.
- **The box** is the only floating-point input: form lo and hi as in section 0 (rejecting lo ≥ hi), floor/ceil (Erase) or floor(e + 0.5) (Replace text) in `f64`, clamp in `f64`, then cast. Never `f64::round`.
- **The picture** is a byte slice with stride SW × 4; check its length against SW × SH × 4 (checked multiply) and ignore any bytes past it.
- **Order** matters in 5.4 (in-place updates: red before black, and the stop test after each full sweep) and 6.4 (the generator's draws, in raster order of blended pixels, 4 per pixel).
- **Medians** are histogram medians (8, steps 3 and 8): no sorting, no averaging of the two middle values. The stroke percentile (8.17) is an index into a sorted list of integers.
- **isqrt** must be the exact floor square root of an integer (Rust `u64::isqrt`), not a float square root rounded.
- **Reasons** are the exact strings: Erase `ok`, `no-surroundings`, `invalid`, `outside`, `large`; Replace text `ok`, `invalid`, `small`, `large`, `no-surroundings`, `busy`, `flat`, `low-contrast`, `not-text`, `lines`, `shape`, `frame`.
