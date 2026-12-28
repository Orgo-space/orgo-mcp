/**
 * The design format of Orgo's email editor (`format: "orgo-1"`): the block
 * vocabulary an agent composes from, and a check of a design against it.
 *
 * The website's vocabulary is fetched from the tenant; the API has no such
 * endpoint for newsletters, so this is a copy of what
 * api/src/Service/Newsletter/NewsletterDesignRenderer.php reads. Change it with
 * that class. The renderer stays the authority: it refuses a wrong shape, but
 * replaces a wrong value with its default without a word, and that silence is
 * what checkDesign() is for. Its findings are warnings; they never stop a save.
 */

import { randomBytes } from 'node:crypto';

export type Json = Record<string, unknown>;

interface Prop {
  kind: 'text' | 'html' | 'url' | 'picture' | 'number' | 'color' | 'choice' | 'boolean' | 'list' | 'cells' | 'group';
  /** Longest text, most items, or highest number. */
  max?: number;
  min?: number;
  values?: readonly string[];
  default?: unknown;
  /** The fields of a list's items or of a group. */
  fields?: Record<string, Prop>;
  note?: string;
}

interface Block {
  use: string;
  props: Record<string, Prop>;
  example: Json;
}

export const FORMAT = 'orgo-1';
export const MAX_ROWS = 100;
export const MAX_BLOCKS = 300;

/** Columns per layout. */
export const LAYOUTS: Record<string, number> = { '1': 1, '1-1': 2, '1-2': 2, '2-1': 2, '1-3': 2, '3-1': 2, '1-1-1': 3, '1-1-1-1': 4 };

export const FONTS = [
  'system', 'arial', 'verdana', 'tahoma', 'trebuchet', 'georgia', 'times', 'courier',
  'helvetica', 'palatino', 'garamond', 'lucida', 'centuryGothic',
] as const;

const NETWORKS = ['facebook', 'instagram', 'linkedin', 'x', 'youtube', 'tiktok', 'threads', 'bluesky', 'mastodon', 'whatsapp', 'website'] as const;

const text = (max: number, note?: string): Prop => ({ kind: 'text', max, ...(note ? { note } : {}) });
const number = (min: number, max: number, def?: number, note?: string): Prop => ({ kind: 'number', min, max, ...(def === undefined ? {} : { default: def }), ...(note ? { note } : {}) });
const color = (def: string): Prop => ({ kind: 'color', default: def });
const align = (def: string): Prop => ({ kind: 'choice', values: ['left', 'center', 'right'], default: def });
const url = (note?: string): Prop => ({ kind: 'url', ...(note ? { note } : {}) });
const picture = (note?: string): Prop => ({ kind: 'picture', ...(note ? { note } : {}) });
const source: Record<string, Prop> = {
  sourceWidth: number(1, 100000, undefined, 'width of the picture file, from newsletter_add_photo'),
  sourceHeight: number(1, 100000, undefined, 'height of the picture file, from newsletter_add_photo'),
};
const font: Prop = { kind: 'choice', values: FONTS, note: "its own font; the section's or the email's when left out" };
const phone: Prop = { kind: 'group', fields: { size: number(12, 40), align: align('') }, note: 'on phones only' };
const calendar = { label: text(100, 'the link to the event page; empty hides it'), calendarLabel: text(100, 'the add-to-calendar link; empty hides it') };

export const SETTINGS: Record<string, Prop> = {
  width: number(480, 700, 600),
  background: color('#f4f5f7'),
  contentBackground: color('#ffffff'),
  fontFamily: { kind: 'choice', values: FONTS, default: 'system' },
  textColor: color('#1f2937'),
  linkColor: { ...color('#2563eb'), note: 'events too, and buttons when there is no brandColor' },
  headingFont: { kind: 'choice', values: FONTS, note: "for headings; the email's font when left out" },
  brandColor: { kind: 'color', note: 'buttons and polls that have no colour of their own' },
  accentColor: { kind: 'color', note: 'dividers, and a light tint of it behind callouts, that have no colour of their own' },
  spacing: { kind: 'choice', values: ['small', 'large'], note: "scales every section's paddingTop and paddingBottom by 0.5 or 1.5; left out is normal" },
  preheader: text(200, 'the line inboxes show after the subject'),
};

export const ROW_STYLE: Record<string, Prop> = {
  background: { kind: 'color', note: 'set it and textColor together' },
  backgroundTo: { kind: 'color', note: 'background blends into it; Outlook on Windows shows background alone. Not with backgroundImage' },
  blendAngle: number(0, 180, 90, 'degrees: 90 left to right, 180 top to bottom'),
  blendShare: number(10, 90, 50, "background's share of the blend, percent"),
  backgroundImage: picture('Outlook on Windows shows background in its place, so set both'),
  textColor: { kind: 'color', note: 'also colours the links in the section' },
  fontFamily: { kind: 'choice', values: FONTS },
  paddingTop: number(0, 80, 8),
  paddingBottom: number(0, 80, 8),
  paddingX: number(0, 80, 0, 'at both sides of the section'),
};

export const BLOCKS: Record<string, Block> = {
  heading: {
    use: 'A title. Level 1 is 30px (once, at the top), 2 is 22px, 3 is 18px.',
    props: { text: text(300, 'the plain words'), html: { kind: 'html', max: 5000, note: 'optional, shown in place of text: the same words with a, strong, em, u, s, span or br. Change both together' }, level: number(1, 3, 2), size: number(14, 72, undefined, "the level's when left out; over 36 it is shown at 36 on phones unless phone.size is set"), align: align('left'), color: { kind: 'color', note: "the section's or the email's text colour when left out" }, fontFamily: font, phone },
    example: { text: 'Spring at Riverside', level: 1 },
  },
  text: {
    use: 'Paragraphs and lists. HTML with p, h1-h3, ul, ol, li, a, strong, em, u, s, br, span and simple inline styles; anything else is dropped.',
    props: { html: { kind: 'html', max: 50000 }, size: number(12, 24, 16), lineHeight: number(1.2, 2, 1.6), align: align('left'), fontFamily: font, phone },
    example: { html: '<p>Dear {firstName},</p><p>The garden opens on <strong>4 May</strong>. <a href="https://example.org/garden">See the plan</a>.</p>' },
  },
  image: {
    use: 'A picture. At width 100 it runs edge to edge of its column.',
    props: { src: picture('src from newsletter_add_photo'), alt: text(300, 'what it shows, for people who cannot see it'), link: url('optional'), width: number(10, 100, 100, 'percent'), align: align('center'), radius: number(0, 40, 0, 'rounded corners'), ...source },
    example: { src: 'https://example.org/garden.jpg', alt: 'Volunteers planting beds', sourceWidth: 1200, sourceHeight: 800 },
  },
  button: {
    use: 'The action you want readers to take. One main button per email.',
    props: { label: text(100), url: url(), background: { ...color(''), note: "the email's brandColor, else linkColor, when left out" }, color: { kind: 'color', note: 'dark or white, whichever reads better, when left out' }, radius: number(0, 40, 6), fullWidth: { kind: 'boolean', default: false }, align: align('center'), fontFamily: font },
    example: { label: 'Register', url: 'https://example.org/register' },
  },
  divider: { use: 'A line between parts.', props: { color: { kind: 'color', note: "the email's accentColor, else light grey, when left out" }, thickness: number(1, 10, 1), width: number(10, 100, 100, 'percent'), align: align('center') }, example: { thickness: 1 } },
  spacer: { use: 'Empty height. Prefer the section paddings.', props: { height: number(4, 120, 24) }, example: { height: 24 } },
  social: {
    use: 'Links to social profiles, as words.',
    props: { links: { kind: 'list', max: 11, fields: { network: { kind: 'choice', values: NETWORKS }, url: url() } }, align: align('center') },
    example: { links: [{ network: 'instagram', url: 'https://instagram.com/riverside' }] },
  },
  menu: {
    use: 'A row of text links.',
    props: { items: { kind: 'list', max: 10, fields: { label: text(60), url: url() } }, align: align('center'), fontFamily: font },
    example: { items: [{ label: 'Events', url: 'https://example.org/events' }] },
  },
  video: {
    use: 'A cover picture that opens the video; no inbox plays one. newsletter_add_photo with video brings the cover.',
    props: { url: url(), cover: picture(), alt: text(300), label: text(100, 'the link under the cover'), fontFamily: font, ...source },
    example: { url: 'https://youtu.be/abc123', cover: 'https://example.org/cover.jpg', alt: 'Our year in three minutes', label: 'Watch the video' },
  },
  table: {
    use: 'Short facts in rows, such as a schedule. Up to 50 rows of 4 cells, every cell a string of up to 500 characters.',
    props: { hasHeader: { kind: 'boolean', default: true }, rows: { kind: 'cells', max: 50 }, fontFamily: font },
    example: { hasHeader: true, rows: [['Day', 'Place'], ['Monday', 'Main hall']] },
  },
  callout: {
    use: 'One highlighted message, or a quote with who said it. Plain text.',
    props: { text: text(2000), by: text(300), style: { kind: 'choice', values: ['highlight', 'quote'], default: 'highlight' }, background: { kind: 'color', note: "a tint of the email's accentColor, else light blue, when left out" }, color: color('#1b2333'), fontFamily: font },
    example: { style: 'quote', text: 'I came for a day and stayed for a year.', by: 'Ana, volunteer' },
  },
  logos: {
    use: 'Partner or sponsor logos in a grid.',
    props: { perRow: number(2, 4, 3), items: { kind: 'list', max: 12, fields: { src: picture(), name: text(100, 'read out in place of the logo'), url: url('optional') } } },
    example: { perRow: 3, items: [{ src: 'https://example.org/partner.png', name: 'City Library' }] },
  },
  footer: {
    use: 'The last block of every email: who sends it and why. The unsubscribe and preferences links are added by themselves. Plain text; line breaks are kept.',
    props: { text: text(1000), align: align('center'), fontFamily: font },
    example: { text: 'Riverside Club\n1 River Street\nYou get this email because you are a member.' },
  },
  event: {
    use: 'One Orgo event, by its numeric id: name, date, place and links are read when the email is sent. Only a published event shows.',
    props: { eventId: { kind: 'number', min: 1 }, eventName: text(300, 'shown in the editor only'), src: picture('optional picture above it'), alt: text(300), ...calendar, fontFamily: font, ...source },
    example: { eventId: 123, label: 'See the event', calendarLabel: 'Add to calendar' },
  },
  events: {
    use: 'The next public events, read when the email is sent.',
    props: { count: number(1, 6, 3), ...calendar, empty: text(300, 'shown when there are none'), fontFamily: font },
    example: { count: 3, label: 'See the event', calendarLabel: 'Add to calendar', empty: 'No upcoming events right now.' },
  },
  news: {
    use: "The latest articles of the organisation's Orgo website, read when the email is sent. Empty without a live website.",
    props: { count: number(1, 6, 3), readMore: text(60, 'the link under each; empty hides it'), empty: text(300, 'shown when there are none'), fontFamily: font },
    example: { count: 3, readMore: 'Read more' },
  },
  poll: {
    use: 'One question with two to six answers, each a button. Answers are counted by option id (newsletter_results), so keep the ids once a poll is sent.',
    props: { question: text(300), options: { kind: 'list', max: 6, fields: { id: text(40), label: text(100) } }, thanks: text(300, 'shown after answering'), fontFamily: font },
    example: { question: 'Will you join us?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], thanks: 'Thank you for answering.' },
  },
  html: {
    use: 'Raw HTML with inline styles. Only a workspace administrator may add or change one, and many inboxes show it differently: use the other blocks.',
    props: { code: { kind: 'html', max: 50000 } },
    example: { code: '<table width="100%"><tr><td align="center">Hello</td></tr></table>' },
  },
};

const HIDE: Prop = { kind: 'choice', values: ['phone', 'desktop'], note: 'hides the block there' };

/** The room around a block, on every type but the spacer. */
const PADDING: Record<string, Prop> = {
  paddingTop: number(0, 60, undefined, '8 to 12 by type when left out'),
  paddingBottom: number(0, 60, undefined, '8 to 12 by type when left out'),
  paddingLeft: number(0, 80, undefined, '20 when left out; 0 on an image of width 100'),
  paddingRight: number(0, 80, undefined, '20 when left out; 0 on an image of width 100'),
};

function propsOf(type: string): Record<string, Prop> {
  return { ...BLOCKS[type].props, ...(type === 'spacer' ? {} : PADDING), ...(type === 'footer' ? {} : { hide: HIDE }) };
}

const theme = (headingFont: string, fontFamily: string, textColor: string, brandColor: string, accentColor: string, background: string) =>
  ({ ...(headingFont ? { headingFont } : {}), fontFamily, textColor, brandColor, linkColor: brandColor, accentColor, background, contentBackground: '#ffffff' });

/** Looks for a whole email, as settings to merge in: the editor's own themes (client NewsletterEditor/design.js EMAIL_THEMES). */
export const THEMES: Record<string, Json> = {
  standard: theme('', 'system', '#1f2937', '#2563eb', '#c7d2fe', '#f4f5f7'),
  editorial: theme('georgia', 'helvetica', '#16181d', '#16181d', '#a9c4e8', '#faf9f7'),
  campaign: theme('helvetica', 'georgia', '#1a1a1a', '#e03e2f', '#111111', '#f2f2f2'),
  institution: theme('georgia', 'arial', '#1c2733', '#1c3557', '#9b2033', '#f5f7fa'),
  community: theme('trebuchet', 'arial', '#3b2a22', '#c95a3c', '#e0a458', '#fdf8f4'),
  minimal: theme('', 'helvetica', '#3a3733', '#3a3733', '#a98a6d', '#f3f0ea'),
  modern: theme('centuryGothic', 'arial', '#1f2433', '#3d4fa1', '#2a9d8f', '#f7f8fc'),
  heritage: theme('garamond', 'georgia', '#2e1f2a', '#6b2d5c', '#d4715a', '#fdf6f7'),
  studio: theme('trebuchet', 'lucida', '#1f2a33', '#3f97c8', '#f0866b', '#fef8f0'),
  fresh: theme('tahoma', 'verdana', '#1e2b24', '#2e7d5b', '#c8a44d', '#f6f9f5'),
};

/** The colours a saved palette holds, as design settings. */
export const PALETTE_KEYS = ['background', 'contentBackground', 'textColor', 'linkColor'];

/** Blocks in full, for composing: use, fields with their limits, one example. */
export function describeBlocks(types: string[]): Json {
  return Object.fromEntries(types.map((type) => [type, { ...BLOCKS[type], props: propsOf(type) }]));
}

export function isOrgoDesign(design: unknown): design is Json {
  return isMap(design) && design.format === FORMAT;
}

/** The blocks of a design in reading order. Skips what has no block shape. */
function* blocksOf(design: Json): Generator<Json> {
  for (const row of maps(design.rows)) for (const column of maps(row.columns)) yield* maps(column.blocks);
}

/**
 * A copy ready to save: the format named, and an id given to every section,
 * column, block and poll option without one. Ids already there stay: saves,
 * live editing and poll answers go by them. New ones are random, so a new
 * block never takes the id, and the answers, of one removed earlier.
 */
export function withIds(design: Json): Json {
  const copy = structuredClone(design);
  copy.format ??= FORMAT;
  copy.settings ??= {};
  const nodes: [Json, string][] = [];
  for (const row of maps(copy.rows)) {
    nodes.push([row, 'r']);
    for (const column of maps(row.columns)) {
      nodes.push([column, 'c']);
      column.blocks ??= [];
    }
  }
  for (const block of blocksOf(copy)) nodes.push([block, 'b']);
  giveIds(nodes);
  for (const block of blocksOf(copy)) {
    if (block.type === 'poll' && isMap(block.props)) giveIds(maps(block.props.options).map((option) => [option, 'o']));
  }
  return copy;
}

function giveIds(nodes: [Json, string][]): void {
  for (const [node, prefix] of nodes) {
    if (node.id === undefined || node.id === null || node.id === '') node.id = prefix + randomBytes(5).toString('hex');
  }
}

/**
 * What the email would leave out or replace without saying so. Shape errors are the server's to refuse.
 * `isPart`: a saved section or palette, which needs no footer.
 */
export function checkDesign(design: Json, isPart = false): string[] {
  const warnings: string[] = [];
  checkProps(design.settings, SETTINGS, 'settings', warnings);
  for (const row of maps(design.rows)) checkProps(row.style, ROW_STYLE, `section ${row.id} style`, warnings);
  // Orgo's own starters write the unsubscribe link into a text block instead.
  let hasFooter = JSON.stringify(design).includes('{unsubscribeUrl}');
  for (const block of blocksOf(design)) {
    const type = String(block.type);
    if (!Object.hasOwn(BLOCKS, type)) continue;
    hasFooter ||= type === 'footer';
    const stray = Object.keys(block).filter((key) => !['id', 'type', 'props'].includes(key));
    if (stray.length) warnings.push(`block ${block.id} (${type}): ${stray.join(', ')} must be inside "props"; ignored where it is.`);
    checkProps(block.props, propsOf(type), `block ${block.id} (${type})`, warnings);
  }
  if (!hasFooter && !isPart) warnings.push('There is no footer block: end the email with one, saying who sends it and why.');
  return warnings;
}

function checkProps(value: unknown, fields: Record<string, Prop>, where: string, warnings: string[]): void {
  if (value === undefined || value === null || isEmptyList(value)) return;
  if (!isMap(value)) {
    warnings.push(`${where}: must be an object; ignored.`);
    return;
  }
  for (const [key, given] of Object.entries(value)) {
    const prop = Object.hasOwn(fields, key) ? fields[key] : undefined;
    const at = `${where}: ${key}`;
    if (!prop) {
      warnings.push(`${at} is not a field here; ignored. Fields: ${Object.keys(fields).join(', ')}.`);
    } else if (given !== null && given !== '') {
      checkValue(given, prop, at, warnings);
    }
  }
}

function checkValue(value: unknown, prop: Prop, at: string, warnings: string[]): void {
  const fallback = prop.default ? `the default (${prop.default}) is used` : 'ignored';
  switch (prop.kind) {
    case 'text':
    case 'html':
    case 'url':
    case 'picture':
      if (typeof value !== 'string') warnings.push(`${at} must be text; ignored.`);
      else if (prop.max && [...value.trim()].length > prop.max) warnings.push(`${at} is cut at ${prop.max} characters.`);
      return;
    case 'number':
      if (typeof value !== 'number') warnings.push(`${at} must be a number; ${fallback}.`);
      else if ((prop.min !== undefined && value < prop.min) || (prop.max !== undefined && value > prop.max)) warnings.push(`${at} must be from ${prop.min} to ${prop.max ?? 'any'}; the nearest is used.`);
      return;
    case 'color':
      if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) warnings.push(`${at} must be a colour like #1a2b3c; ${fallback}.`);
      return;
    case 'choice':
      if (!prop.values!.includes(value as string)) warnings.push(`${at} must be one of ${prop.values!.join(', ')}; ${fallback}.`);
      return;
    case 'boolean':
      if (typeof value !== 'boolean') warnings.push(`${at} must be true or false; ${fallback}.`);
      return;
    case 'group':
      checkProps(value, prop.fields!, at, warnings);
      return;
    case 'list':
    case 'cells':
      if (!Array.isArray(value)) {
        warnings.push(`${at} must be a list; ignored.`);
        return;
      }
      if (value.length > prop.max!) warnings.push(`${at} keeps the first ${prop.max}; the rest is left out.`);
      if (prop.kind === 'list') value.forEach((item, i) => checkProps(item, prop.fields!, `${at}[${i}]`, warnings));
      else if (value.some((row) => !Array.isArray(row) || row.length > 4 || row.some((cell) => typeof cell !== 'string'))) {
        warnings.push(`${at}: each row is a list of up to 4 strings; other cells are left out.`);
      }
  }
}

function isMap(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** PHP stores an empty object as an empty list. */
function isEmptyList(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

function maps(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isMap) : [];
}
