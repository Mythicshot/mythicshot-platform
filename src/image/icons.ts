// The image editor's icons (Plan 18c), as the approved mockup drew them: SVG redrawn to the shapes of
// the desktop editor's own icons, each in a unit square scaled to 100, stroked in the text colour.
// Fixed markup only: no value from data ever reaches it.

const F = 'fill="currentColor" stroke="none"';
const T = 'stroke-width="6.25"';
const pts = (a: number[][]) => a.map((p) => p.map((n) => +n.toFixed(1)).join(",")).join(" ");

function arc(flip: boolean): string {
  const fx = (x: number) => (flip ? 100 - x : x);
  const p: number[][] = [];
  for (let i = 0; i <= 16; i++) {
    const a = Math.PI * (1 - i / 16);
    p.push([fx(55 - 40 * Math.cos(a)), 62 - 40 * Math.sin(a)]);
  }
  return `<polyline points="${pts(p)}"/><polygon points="${pts([[fx(0), 60], [fx(30), 60], [fx(15), 85]])}" ${F}/>`;
}

const star = (cx: number, cy: number, k: number) =>
  `<polygon points="${pts([[cx, cy - k], [cx + k * 0.25, cy - k * 0.25], [cx + k, cy], [cx + k * 0.25, cy + k * 0.25], [cx, cy + k], [cx - k * 0.25, cy + k * 0.25], [cx - k, cy], [cx - k * 0.25, cy - k * 0.25]])}" ${F}/>`;

function slice(): string {
  const p = [[12, 88]];
  for (let i = 0; i <= 8; i++) {
    const a = ((-80 + (70 * i) / 8) * Math.PI) / 180;
    p.push([12 + 86 * Math.cos(a), 88 + 86 * Math.sin(a)]);
  }
  return `<polygon points="${pts(p)}"/>`;
}

function wave(): string {
  const p: number[][] = [];
  for (let i = 0; i <= 20; i++) {
    const t = i / 20;
    p.push([5 + t * 90, 50 + Math.sin(t * Math.PI * 2 * 1.3) * 30]);
  }
  return `<polyline points="${pts(p)}"/>`;
}

function checker(): string {
  let s = "";
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) if ((i + j) % 2 === 0) s += `<rect x="${i * 25}" y="${j * 25}" width="25" height="25" ${F}/>`;
  return s + `<rect width="100" height="100" ${T}/>`;
}

const SAVE = `<rect x="8" y="8" width="84" height="84" rx="9"/><rect x="28" y="8" width="44" height="28" ${F}/><rect x="25" y="56" width="50" height="36" ${T}/>`;

const ICONS: Record<string, string> = {
  select: '<path d="M20 5V80L40 62L55 95L68 88L53 58L80 55Z"/>',
  freehand: wave(),
  arrow: `<path d="M10 90L72 28"/><polygon points="95,5 50,20 80,50" ${F}/>`,
  line: '<path d="M10 90L90 10"/>',
  circle: '<circle cx="50" cy="50" r="42"/>',
  group: `<rect x="6" y="12" width="88" height="76" ${T} stroke-dasharray="14 9"/><circle cx="36" cy="42" r="9" ${F}/><circle cx="64" cy="42" r="9" ${F}/><path d="M24 72L36 60L48 72M52 72L64 60L76 72"/>`,
  cone: '<path d="M8 50L92 12V88Z"/>',
  rect: '<rect x="5" y="18" width="90" height="64" rx="6"/>',
  ellipse: '<ellipse cx="50" cy="50" rx="46" ry="34"/>',
  text: '<path d="M12 20V8H88V20M50 8V92M32 92H68"/>',
  slice: slice(),
  bubble: '<rect x="5" y="8" width="90" height="60" rx="18"/><path d="M30 68L22 95L50 68"/>',
  step: `<circle cx="50" cy="50" r="48" ${F}/><text x="50" y="53" text-anchor="middle" dominant-baseline="central" font-size="75" font-weight="700" stroke="none" class="ie-step-digit">1</text>`,
  picture: `<rect x="6" y="14" width="88" height="72" rx="9"/><circle cx="70" cy="36" r="8" ${F}/><polygon points="12,80 38,42 64,80" ${F}/><polygon points="50,80 68,58 88,80" ${F}/>`,
  highlight: '<rect x="0" y="62" width="100" height="33" rx="5" fill="rgba(255,220,0,.67)" stroke="none"/><path d="M35 58L60 5L85 18L60 66Z"/>',
  obfuscate: checker(),
  crop: '<path d="M25 0V75H100M0 25H75V100"/>',
  // The touch-up tools (Plan 21), as the approved mockup drew them: an eraser resting on a line, and a dashed box with a T and a text cursor.
  erase: `<polygon points="6,58 46,18 86,58 54,90 38,90"/><polygon points="6,58 24,40 64,80 54,90 38,90" ${F}/><path d="M60 92H98"/>`,
  retext: `<rect x="4" y="16" width="92" height="68" ${T} stroke-dasharray="14 9"/><path d="M26 34H62M44 34V68"/><path d="M76 28V74M68 28H84M68 74H84" stroke-width="6.25"/>`,
  undo: arc(false),
  redo: arc(true),
  save: SAVE,
  saveas: SAVE + '<path d="M62 100L105 55" stroke-width="11.8" class="ie-gold-stroke"/>',
  copy: '<rect x="30" y="30" width="65" height="65" rx="7"/><path d="M15 70H5V5H70V15"/>',
  send: '<path d="M0 45L100 5L62 95L45 60Z"/><path d="M45 60L100 5"/>',
  folder: '<path d="M5 85V15H38L48 28H95V85Z"/>',
  effects: star(42, 55, 42) + star(82, 18, 18),
  fit: '<path d="M0 30V0H30M70 0H100V30M100 70V100H70M30 100H0V70"/>',
  actual: `<text x="50" y="54" text-anchor="middle" dominant-baseline="central" font-size="62" font-weight="700" ${F}>1:1</text>`,
  edittext: '<path d="M10 90L15 68L70 12L88 30L33 85Z"/><path d="M55 95H100"/>',
  front: `<rect width="62" height="62" rx="5" ${T}/><rect x="38" y="38" width="62" height="62" rx="5" ${F}/>`,
  del: '<path d="M5 20H95M35 20V5H65V20M15 20L22 95H78L85 20"/>',
  shadow: '<rect x="25" y="25" width="75" height="75" rx="9" fill="rgba(0,0,0,.78)" stroke="none"/><rect width="75" height="75" rx="9"/>',
  close: '<path d="M12 12L88 88M88 12L12 88"/>',
  warning: `<path d="M50 6L96 90H4Z"/><path d="M50 36V60"/><circle cx="50" cy="75" r="6.5" ${F}/>`,
  // The save dialog's Download image (card I3), the approved mockup's own path.
  download: '<path d="M5 55V95H95V55M50 5V70M25 45L50 70L75 45"/>',
};

/** An icon's SVG markup by name: hidden from a screen reader (its button carries the label). */
export function icon(name: string): string {
  const body = ICONS[name];
  if (body === undefined) throw new Error(`no icon ${name}`);
  // Every element closed by its own end tag, as an HTML parser reads SVG in a page most plainly.
  const closed = body.replace(/<([a-z]+)([^<>]*?)\s*\/>/g, "<$1$2></$1>");
  return `<svg viewBox="0 0 100 100" aria-hidden="true" focusable="false"><g fill="none" stroke="currentColor" stroke-width="9" stroke-linejoin="round">${closed}</g></svg>`;
}

export const ICON_NAMES = Object.keys(ICONS);
