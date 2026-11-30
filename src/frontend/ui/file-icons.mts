const SVG_NS = 'http://www.w3.org/2000/svg';

interface FileBadgeSpec {
  readonly label: string;
  readonly tone: string;
}

const EXT_BADGES: Record<string, FileBadgeSpec> = {
  ts: { label: 'TS', tone: 'ts' },
  mts: { label: 'TS', tone: 'ts' },
  cts: { label: 'TS', tone: 'ts' },
  tsx: { label: 'TX', tone: 'ts' },
  js: { label: 'JS', tone: 'js' },
  mjs: { label: 'JS', tone: 'js' },
  cjs: { label: 'JS', tone: 'js' },
  jsx: { label: 'JX', tone: 'js' },
  json: { label: '{}', tone: 'json' },
  jsonc: { label: '{}', tone: 'json' },
  css: { label: '#', tone: 'css' },
  scss: { label: '#', tone: 'css' },
  html: { label: '<>', tone: 'html' },
  htm: { label: '<>', tone: 'html' },
  svg: { label: '<>', tone: 'html' },
  md: { label: 'M↓', tone: 'md' },
  markdown: { label: 'M↓', tone: 'md' },
  yml: { label: '!', tone: 'yml' },
  yaml: { label: '!', tone: 'yml' },
  toml: { label: '⚙', tone: 'cfg' },
  ini: { label: '⚙', tone: 'cfg' },
  env: { label: '⚙', tone: 'cfg' },
  py: { label: 'PY', tone: 'py' },
  ps1: { label: '>_', tone: 'sh' },
  sh: { label: '$_', tone: 'sh' },
  bat: { label: '>_', tone: 'sh' },
  cmd: { label: '>_', tone: 'sh' },
  png: { label: '▣', tone: 'img' },
  jpg: { label: '▣', tone: 'img' },
  jpeg: { label: '▣', tone: 'img' },
  webp: { label: '▣', tone: 'img' },
  ico: { label: '▣', tone: 'img' },
  pdf: { label: 'PD', tone: 'doc' },
  docx: { label: 'W', tone: 'ts' },
  txt: { label: '≡', tone: 'txt' },
  log: { label: '≡', tone: 'txt' },
};

const NAME_BADGES: Record<string, FileBadgeSpec> = {
  '.gitignore': { label: 'git', tone: 'git' },
  '.gitattributes': { label: 'git', tone: 'git' },
  '.npmrc': { label: '⚙', tone: 'cfg' },
  'package.json': { label: '{}', tone: 'json' },
  'package-lock.json': { label: '{}', tone: 'json' },
  'tsconfig.json': { label: 'TS', tone: 'ts' },
};

const MUTED_ENTRIES = new Set([
  '.git',
  '.local',
  '.venv',
  'node_modules',
  'dist',
  'build',
  'release',
  '__pycache__',
]);

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

export function isMutedEntry(name: string): boolean {
  return MUTED_ENTRIES.has(name);
}

export function createChevronIcon(): SVGSVGElement {
  const svg = svgEl('svg', { viewBox: '0 0 16 16', class: 'tree-chevron-svg', 'aria-hidden': 'true' });
  svg.append(svgEl('path', { d: 'm6 4 4 4-4 4' }));
  return svg;
}

export function createFolderIcon(): SVGSVGElement {
  const svg = svgEl('svg', { viewBox: '0 0 16 16', class: 'tree-folder-svg', 'aria-hidden': 'true' });
  svg.append(svgEl('path', {
    d: 'M1.5 3.5h4.6l1.4 1.5h7v7.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z',
  }));
  return svg;
}

export function createFileIcon(entryPath: string): HTMLElement | SVGSVGElement {
  const name = (entryPath.split('/').at(-1) ?? entryPath).toLowerCase();
  const ext = name.includes('.') ? name.split('.').at(-1) ?? '' : '';
  const spec = NAME_BADGES[name] ?? EXT_BADGES[ext];

  if (spec) {
    const badge = document.createElement('span');
    badge.className = `tree-file-badge tree-file-badge--${spec.tone}`;
    badge.setAttribute('aria-hidden', 'true');
    badge.textContent = spec.label;
    return badge;
  }

  const svg = svgEl('svg', { viewBox: '0 0 16 16', class: 'tree-file-svg', 'aria-hidden': 'true' });
  svg.append(
    svgEl('path', { d: 'M3.5 2h6l3 3v9h-9z' }),
    svgEl('path', { d: 'M9.5 2v3h3' }),
  );
  return svg;
}
