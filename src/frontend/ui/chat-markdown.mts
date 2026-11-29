const fence = /^ {0,3}(`{3,}|~{3,})([^`~]*)$/;
const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*$/;
const listItem = /^ {0,3}(?:([-+*])|([0-9]{1,9})[.)])[ \t]+(.+)$/;

type OpenLink = (url: string) => void;
const highlight = (globalThis as typeof globalThis & {
  hljs?: { getLanguage(name: string): unknown; highlightElement(element: HTMLElement): void };
}).hljs;

function inline(target: HTMLElement, source: string, openLink?: OpenLink, depth = 0): void {
  if (depth >= 4) { target.append(source); return; }
  const tokens = /(?<!`)(`{1,8})([^`\n]+)\1(?!`)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)|(?<!\*)\*([^*\n]+)\*(?!\*)|(?<![\p{L}\p{N}_])_([^_\n]+)_(?![\p{L}\p{N}_])/gu;
  let offset = 0;
  for (const match of source.matchAll(tokens)) {
    if (match[5]) {
      if (!openLink || depth) continue;
      try {
        const url = new URL(match[6]!);
        if (url.username || url.password || url.href.length > 2048) continue;
        const link = target.ownerDocument.createElement('button');
        link.type = 'button';
        link.className = 'markdown-link';
        link.setAttribute('role', 'link');
        link.textContent = match[5];
        link.title = url.href;
        link.onclick = () => openLink(url.href);
        target.append(source.slice(offset, match.index), link);
        offset = match.index + match[0].length;
      } catch { /* Display malformed links as source text. */ }
      continue;
    }
    target.append(source.slice(offset, match.index));
    const token = target.ownerDocument.createElement(match[1] ? 'code' : match[3] || match[4] ? 'strong' : 'em');
    if (match[1]) token.textContent = match[2] ?? '';
    else inline(token, match[3] ?? match[4] ?? match[7] ?? match[8] ?? '', openLink, depth + 1);
    target.append(token);
    offset = match.index + match[0].length;
  }
  target.append(source.slice(offset));
}

function cells(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll('\\|', '|'));
}

export function renderChatMarkdown(target: HTMLElement, source: string, openLink?: OpenLink, depth = 0): void {
  const document = target.ownerDocument;
  const fragment = document.createDocumentFragment();
  const lines = source.split(/\r\n?|\n/);
  let index = 0;
  let paragraph: string[] = [];
  function flushParagraph(): void {
    if (!paragraph.length) return;
    const element = document.createElement('p');
    inline(element, paragraph.join('\n'), openLink);
    fragment.append(element);
    paragraph = [];
  }

  while (index < lines.length) {
    const line = lines[index++]!;
    const openFence = fence.exec(line);
    const marker = openFence?.[1];
    const title = heading.exec(line);
    const item = listItem.exec(line);
    const separator = lines[index];
    if (marker) {
      flushParagraph();
      const close = new RegExp('^ {0,3}' + marker[0] + '{' + marker.length + ',}[ \\t]*$');
      const start = index;
      while (index < lines.length && !close.test(lines[index]!)) index++;
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      const language = openFence?.[2]?.trim().split(/\s+/, 1)[0];
      pre.dataset.language = language && /^[\w+#.-]{1,35}$/.test(language) ? language : 'Plain text';
      code.setAttribute('aria-label', pre.dataset.language + ' code');
      code.textContent = lines.slice(start, index).join('\n');
      const known = pre.dataset.language.toLowerCase();
      if (highlight?.getLanguage(known)) {
        code.classList.add('language-' + known);
        highlight.highlightElement(code);
      }
      pre.append(code);
      fragment.append(pre);
      index++;
    } else if (title) {
      flushParagraph();
      const element = document.createElement(`h${title[1]!.length}`);
      inline(element, title[2]!, openLink);
      fragment.append(element);
    } else if (depth < 5 && /^ {0,3}>/.test(line)) {
      flushParagraph();
      const quote = document.createElement('blockquote');
      const quoted = [line.replace(/^ {0,3}> ?/, '')];
      while (/^ {0,3}>/.test(lines[index] ?? '')) quoted.push(lines[index++]!.replace(/^ {0,3}> ?/, ''));
      renderChatMarkdown(quote, quoted.join('\n'), openLink, depth + 1);
      fragment.append(quote);
    } else if (item) {
      flushParagraph();
      const ordered = item[2] !== undefined;
      const list = ordered ? document.createElement('ol') : document.createElement('ul');
      if (ordered) list.setAttribute('start', item[2]!);
      let next: RegExpExecArray | null = item;
      do {
        const entry = document.createElement('li');
        inline(entry, next[3]!, openLink);
        list.append(entry);
        next = listItem.exec(lines[index] ?? '');
        if (!next || (next[2] !== undefined) !== ordered) break;
        index++;
      } while (next);
      fragment.append(list);
    } else if (line.includes('|') && separator?.includes('|') &&
        cells(separator).length === cells(line).length && cells(separator).every((cell) => /^:?-{3,}:?$/.test(cell))) {
      flushParagraph();
      const headers = cells(line);
      const wrapper = document.createElement('div');
      wrapper.className = 'message-table';
      const table = document.createElement('table');
      const row = table.createTHead().insertRow();
      for (const header of headers) {
        const th = document.createElement('th');
        th.scope = 'col';
        inline(th, header, openLink);
        row.append(th);
      }
      const body = table.createTBody();
      index++;
      while (lines[index]?.includes('|') && !fence.test(lines[index]!) && !heading.test(lines[index]!) && !listItem.test(lines[index]!)) {
        const values = cells(lines[index++]!);
        const row = body.insertRow();
        for (const value of values.slice(0, headers.length)) inline(row.insertCell(), value, openLink);
      }
      wrapper.append(table);
      fragment.append(wrapper);
    } else if (line.trim()) {
      paragraph.push(line);
    } else {
      flushParagraph();
    }
  }
  flushParagraph();
  target.replaceChildren(fragment);
}
