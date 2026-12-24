// One icon set for the whole app: monochrome line icons on a 24px grid, drawn with
// currentColor so they follow the text colour and theme. Transport controls (play, pause,
// previous, next, stop) are solid shapes, like the player has always used.
//
//   icon('trash')                      -> decorative SVG string (aria-hidden)
//   icon('trash', { label: 'Delete' }) -> SVG with role="img" and an accessible name
//   <span data-icon="notes"></span>    -> filled in by hydrateIcons() on load

const S = 'fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"';
const F = 'fill="currentColor" stroke="none"';
const line = (d) => `<path d="${d}"/>`;
const dot = (cx, cy, r = 1.6) => `<circle cx="${cx}" cy="${cy}" r="${r}" ${F}/>`;
const CLOUD = 'M7 18.5h10.5a4 4 0 0 0 .7-7.94A6 6 0 0 0 6.6 9.2 4.7 4.7 0 0 0 7 18.5z';
const ARC_BACK = 'M4.6 13.5a7.6 7.6 0 1 0 1.9-6.6M5.6 3.2v4.4H10';
const ARC_FWD = 'M19.4 13.5a7.6 7.6 0 1 1-1.9-6.6M18.4 3.2v4.4H14';

export const ICONS = {
  // modes and navigation
  notes: line('M6 4a1 1 0 0 1 1-1h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1zM14 3v5h5M9 13h6M9 17h4'),
  workouts: '<rect x="5" y="6.5" width="3.2" height="11" rx="1"/><rect x="15.8" y="6.5" width="3.2" height="11" rx="1"/>' + line('M2.75 9.5v5M21.25 9.5v5M8.2 12h7.6'),
  books: line('M4 15v-3a8 8 0 0 1 16 0v3') + '<rect x="3" y="14" width="4.6" height="7" rx="1.6"/><rect x="16.4" y="14" width="4.6" height="7" rx="1.6"/>',
  library: '<rect x="3.5" y="4" width="4.2" height="16" rx="1"/><rect x="9.7" y="4" width="4.2" height="16" rx="1"/>' + line('M16 5.4l3-.8 3 14.8-3 .8z'),
  book: line('M5 5.5A2.5 2.5 0 0 1 7.5 3H19v18H7.5A2.5 2.5 0 0 1 5 18.5zM5 18.5A2.5 2.5 0 0 1 7.5 16H19'),
  notebook: '<rect x="5" y="3" width="14" height="18" rx="2"/>' + line('M9 3v18M12.5 8h3.5M12.5 11.5h3.5'),
  tag: line('M3.5 4.5a1 1 0 0 1 1-1h7l9 9-8 8-9-9z') + '<circle cx="8" cy="8" r="1.4"/>',
  hash: line('M5 9h14M5 15h14M10 4l-2 16M16 4l-2 16'),
  bell: line('M6.3 10.2a5.7 5.7 0 0 1 11.4 0v4.1l1.8 2.9h-15l1.8-2.9z') + line('M10 20.2a2.3 2.3 0 0 0 4 0'),
  pin: line('M9 3.5h6M10 3.5l-.6 5.8L6.5 13h11l-2.9-3.7-.6-5.8M12 13v7.5'),
  trash: line('M4 7h16M10 11v6M14 11v6M6 7l1 12.5a1.5 1.5 0 0 0 1.5 1.5h7a1.5 1.5 0 0 0 1.5-1.5L18 7M9 7V4.5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1V7'),
  plus: line('M12 5v14M5 12h14'),
  minus: line('M5 12h14'),
  search: '<circle cx="11" cy="11" r="6.5"/>' + line('M20 20l-4.4-4.4'),
  menu: line('M4 6.5h16M4 12h16M4 17.5h16'),
  settings: line('M4 7h9M17 7h3M4 17h3M11 17h9') + '<circle cx="15" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/>',
  sun: '<circle cx="12" cy="12" r="4"/>' + line('M12 2.5v2M12 19.5v2M4.6 4.6L6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4'),
  moon: line('M20 14.6A8.2 8.2 0 0 1 9.4 4a8.2 8.2 0 1 0 10.6 10.6z'),
  'theme-auto': '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" ' + F + '/>',
  import: line('M12 15V4M7.5 8.5L12 4l4.5 4.5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4'),
  download: line('M12 4v11M7.5 10.5L12 15l4.5-4.5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4'),
  'check-circle': '<circle cx="12" cy="12" r="8.5"/>' + line('M8.4 12.3l2.5 2.5 4.8-5'),
  backup: line('M12 4v11M7.5 10.5L12 15l4.5-4.5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4'),
  cloud: line(CLOUD),
  'cloud-check': line(CLOUD) + line('M9.3 13.6l2 2 3.6-3.7'),
  'cloud-off': line(CLOUD) + line('M3.5 3.5l17 17'),
  sync: line('M19.5 10.5a7.6 7.6 0 0 0-13.4-3.7L4.5 8.6M4.5 4.2v4.4h4.4M4.5 13.5a7.6 7.6 0 0 0 13.4 3.7l1.6-1.8M19.5 19.8v-4.4h-4.4'),
  alert: line('M10.3 4.4a2 2 0 0 1 3.4 0l7.4 12.8a2 2 0 0 1-1.7 3H4.6a2 2 0 0 1-1.7-3zM12 9.5v4M12 16.8v.2'),
  device: '<rect x="6.5" y="2.5" width="11" height="19" rx="2.2"/>' + line('M10.8 18.3h2.4'),
  server: '<rect x="4" y="4" width="16" height="7" rx="1.6"/><rect x="4" y="13" width="16" height="7" rx="1.6"/>' + line('M8 7.5h.01M8 16.5h.01'),
  key: '<circle cx="8" cy="15.5" r="4"/>' + line('M10.9 12.6L20 3.5M16.2 7.3l2.8 2.8M13.8 9.7l2 2'),
  folder: line('M3.5 7a2 2 0 0 1 2-2h3.8l2.2 2.5h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z'),
  edit: line('M4 20h4.2L19 9.2a2.1 2.1 0 0 0-3-3L5.2 17v3zM14.5 7.7l2.8 2.8'),
  watch: '<rect x="6.5" y="6.5" width="11" height="11" rx="3"/>' + line('M9 6.5l.5-3.5h5l.5 3.5M9 17.5l.5 3.5h5l.5-3.5M12 10v2.2l1.4 1'),
  info: '<circle cx="12" cy="12" r="8.5"/>' + line('M12 11v5.2M12 7.8v.2'),
  more: dot(5, 12, 1.8) + dot(12, 12, 1.8) + dot(19, 12, 1.8),
  'more-vertical': dot(12, 5, 1.8) + dot(12, 12, 1.8) + dot(12, 19, 1.8),
  drag: dot(9, 6) + dot(15, 6) + dot(9, 12) + dot(15, 12) + dot(9, 18) + dot(15, 18),
  close: line('M6 6l12 12M18 6L6 18'),
  back: line('M19 12H5M11 6l-6 6 6 6'),
  'chevron-left': line('M15 5l-7 7 7 7'),
  'chevron-right': line('M9 5l7 7-7 7'),
  'chevron-down': line('M6 9l6 6 6-6'),
  'chevron-up': line('M6 15l6-6 6 6'),
  send: line('M20.5 3.5L10 14M20.5 3.5L14 20.5l-4-6.5-6.5-4z'),
  external: line('M14 4h6v6M20 4l-9 9M17.5 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8.5a2 2 0 0 1 2-2h4.5'),
  check: line('M5 12.5l4.5 4.5L19 7.5'),
  undo: line('M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11'),
  redo: line('M15 14l5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13'),
  restart: line('M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 8.8M4.5 4.4v4.4h4.4'),
  calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/>' + line('M3.5 10h17M8 3v4M16 3v4'),
  history: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/>' + line('M3.5 10h17M8 3v4M16 3v4M8 14h3M8 17h6'),
  clock: '<circle cx="12" cy="12" r="8.5"/>' + line('M12 7.5V12l3 2'),
  timer: '<circle cx="12" cy="13.5" r="7.5"/>' + line('M12 13.5V9.8M10 2.5h4M18.3 6.7l1.5-1.5'),
  routines: line('M9 4H7.5A2.5 2.5 0 0 0 5 6.5v12A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5v-12A2.5 2.5 0 0 0 16.5 4H15M9 11h6M9 15h4') + '<rect x="9" y="2.5" width="6" height="3.2" rx="1"/>',
  // A person pressing a barbell overhead: "the moves", next to the dumbbell that means a workout.
  exercises: '<circle cx="12" cy="8" r="1.6"/>' + line('M3 4h18M4.25 2.25v3.5M19.75 2.25v3.5M5.8 4l4.2 7M18.2 4L14 11M10 11l.5 4.5h3l.5-4.5M10.5 15.5l-2 5.5M13.5 15.5l2 5.5'),
  trophy: line('M7.5 4h9v5.5a4.5 4.5 0 0 1-9 0zM7.5 6.5h-3v1.2a3.3 3.3 0 0 0 3.6 3.3M16.5 6.5h3v1.2a3.3 3.3 0 0 1-3.6 3.3M12 14v4M8 20.5h8M9.5 18h5'),
  list: line('M9 6h11M9 12h11M9 18h11') + dot(4.5, 6, 1.1) + dot(4.5, 12, 1.1) + dot(4.5, 18, 1.1),
  // editor
  bold: '<path d="M7 5h6a3.5 3.5 0 0 1 0 7H7zM7 12h7a3.5 3.5 0 0 1 0 7H7z" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linejoin="round"/>',
  italic: line('M10 5h8M6 19h8M14 5l-4 14'),
  underline: line('M7 4v7a5 5 0 0 0 10 0V4M5 20h14'),
  strike: line('M4.5 12h15M16.5 7.5C16 5.8 14.3 5 12 5 9.2 5 7.5 6.3 7.5 8.3c0 1.4.9 2.4 2.4 3M8 16.5c.6 1.6 2.2 2.5 4.2 2.5 2.8 0 4.6-1.4 4.6-3.4 0-.6-.2-1.2-.5-1.6'),
  heading: line('M6 5v14M18 5v14M6 12h12'),
  text: line('M5 7V5h14v2M12 5v14M9 19h6'),
  paragraph: line('M10 19V5h8M15 5v14M10 12.5a3.75 3.75 0 0 1 0-7.5'),
  quote: line('M4 5.5v13M9 7h11M9 12h11M9 17h7'),
  code: line('M8.5 7l-5 5 5 5M15.5 7l5 5-5 5'),
  'list-bullet': line('M9 6h11M9 12h11M9 18h11') + dot(4.5, 6, 1.1) + dot(4.5, 12, 1.1) + dot(4.5, 18, 1.1),
  'list-numbered': line('M10 6h10M10 12h10M10 18h10M4 4.5h1.4V9M3.8 9h3.2M4 14.4c.4-.6 1-.9 1.6-.9.8 0 1.4.5 1.4 1.2 0 1.2-3 2.1-3 3.8h3'),
  checklist: '<rect x="3.5" y="4" width="5.5" height="5.5" rx="1.2"/>' + line('M4.4 16.6l1.6 1.6 2.8-3M12 6.8h8.5M12 17h8.5'),
  indent: line('M4 5h16M11 10h9M11 14h9M4 19h16M4 9.5l3 2.5-3 2.5'),
  outdent: line('M4 5h16M11 10h9M11 14h9M4 19h16M7 9.5L4 12l3 2.5'),
  link: line('M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'),
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="10" r="1.6"/>' + line('M20.5 15.5l-5-5-9.5 9'),
  attach: line('M20 11.5l-7.8 7.8a5 5 0 0 1-7.1-7.1l8.2-8.2a3.3 3.3 0 0 1 4.7 4.7l-8.2 8.2a1.7 1.7 0 0 1-2.4-2.4l7.5-7.5'),
  table: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/>' + line('M3.5 9.5h17M3.5 14.5h17M9.5 9.5v10M14.5 9.5v10'),
  divider: line('M4 12h16') + '<path d="M8 6.5h8M8 17.5h8" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" opacity=".4"/>',
  highlight: line('M14.5 4.5l5 5-8 8H7v-4.5zM4 20.5h16'),
  'clear-format': line('M5 7V5h12v2M11 5l-3.2 14M6.5 19h3.5M14.5 14l5 5M19.5 14l-5 5'),
  // playback
  play: '<path ' + F + ' d="M8 5.6v12.8a1 1 0 0 0 1.53.85l10.1-6.4a1 1 0 0 0 0-1.7L9.53 4.75A1 1 0 0 0 8 5.6z"/>',
  pause: '<rect ' + F + ' x="6" y="5" width="4.2" height="14" rx="1.2"/><rect ' + F + ' x="13.8" y="5" width="4.2" height="14" rx="1.2"/>',
  stop: '<rect ' + F + ' x="6" y="6" width="12" height="12" rx="2"/>',
  prev: '<rect ' + F + ' x="5" y="5" width="2.4" height="14" rx="1"/><path ' + F + ' d="M19 6.3v11.4a1 1 0 0 1-1.56.83l-8.3-5.7a1 1 0 0 1 0-1.66l8.3-5.7A1 1 0 0 1 19 6.3z"/>',
  next: '<rect ' + F + ' x="16.6" y="5" width="2.4" height="14" rx="1"/><path ' + F + ' d="M5 6.3v11.4a1 1 0 0 0 1.56.83l8.3-5.7a1 1 0 0 0 0-1.66l-8.3-5.7A1 1 0 0 0 5 6.3z"/>',
  'skip-back': line(ARC_BACK),
  'skip-forward': line(ARC_FWD),
  sleep: line('M20 14.6A8.2 8.2 0 0 1 9.4 4a8.2 8.2 0 1 0 10.6 10.6z'),
};

/** Aliases, so callers can use the word that reads best where they are. */
const ALIAS = { dumbbell: 'workouts', headphones: 'books', x: 'close', gear: 'settings', upload: 'import', 'arrow-left': 'back', bullets: 'list-bullet', numbered: 'list-numbered', 'rewind': 'skip-back', forward: 'skip-forward' };

export const iconNames = () => [...Object.keys(ICONS), ...Object.keys(ALIAS)];

/**
 * @param {string} name   key of ICONS (or an alias)
 * @param {{size?: number, label?: string, cls?: string}} [opts]
 * @returns {string} an <svg> string. Decorative (aria-hidden) unless `label` is given.
 */
export function icon(name, { size = 20, label = '', cls = '' } = {}) {
  const body = ICONS[name] || ICONS[ALIAS[name]];
  if (!body) { console.warn(`icon: unknown "${name}"`); return ''; }
  const a11y = label ? `role="img" aria-label="${String(label).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])}"` : 'aria-hidden="true"';
  return `<svg class="icon${cls ? ` ${cls}` : ''}" viewBox="0 0 24 24" width="${size}" height="${size}" ${a11y} focusable="false" ${S}>${body}</svg>`;
}

/** Replace the contents of every `[data-icon]` element under `root` with its SVG. */
export function hydrateIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((el) => {
    if (el.dataset.iconDone === el.dataset.icon) return;
    el.innerHTML = icon(el.dataset.icon, { size: Number(el.dataset.iconSize) || 20, label: el.dataset.iconLabel || '' });
    el.dataset.iconDone = el.dataset.icon;
  });
}
