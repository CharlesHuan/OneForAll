'use strict';

/* Shows the Markdown of a conversation.
 *
 * The text was written on other devices, by people and by agents. It only ever becomes text nodes: HTML stays
 * visible as text, pictures are not loaded, and only http and https addresses become links. What does not fit
 * into the layout is still shown. The work grows with the length of the text and not faster, so that a long
 * message cannot slow the page down. */
const MARKDOWN_LIMIT = 200000;
const MARKDOWN_DEPTH = 8;
const MARKDOWN_COLUMNS = 50;

function renderMarkdown(source) {
  const out = document.createDocumentFragment();
  mdBlocks(String(source).replace(/\r\n?|[\u2028\u2029]/g, '\n').split('\n'), out, 0);
  return out;
}

function mdNode(parent, tag, cls = '') {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  parent.append(node);
  return node;
}

const mdIndent = line => {
  let n = 0;
  for (const c of line) {
    if (c === ' ') n++;
    else if (c === '\t') n += 4;
    else break;
  }
  return n;
};
function mdOutdent(line, width) {
  let n = 0, i = 0;
  while (i < line.length && n < width) {
    if (line[i] === ' ') n++;
    else if (line[i] === '\t') n += 4;
    else break;
    i++;
  }
  return line.slice(i);
}
const mdFence = line => /^ {0,3}(`{3,}|~{3,}(?!~))([^`]*)$/.exec(line);
const mdHeading = line => /^ {0,3}(#{1,6})[ \t]+(\S.*)$/.exec(line);
const mdItem = line => /^[ \t]*([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/.exec(line);
const mdRule = line => {
  const marks = line.replace(/[ \t]/g, '');
  return marks.length > 2 && '-*_'.includes(marks[0]) && [...marks].every(c => c === marks[0]);
};
const mdQuote = line => /^ {0,3}>/.test(line);

function mdCells(line) {
  const cells = [];
  let cell = '', code = false;
  const text = line.trim().replace(/^\|/, '');
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && text[i + 1] === '|') { cell += '|'; i++; }
    else if (text[i] === '|' && !code) { cells.push(cell.trim()); cell = ''; }
    else {
      if (text[i] === '`') code = !code;
      cell += text[i];
    }
  }
  // An open backtick must not swallow the rest of the row.
  if (code) return text.replace(/\|$/, '').split('|').map(part => part.trim());
  if (cell.trim()) cells.push(cell.trim());
  return cells;
}
function mdColumns(lines, i) {
  if (!lines[i].includes('|') || !lines[i + 1]?.includes('-')) return null;
  const marks = mdCells(lines[i + 1]);
  if (!marks.length || marks.length > MARKDOWN_COLUMNS || !marks.every(mark => /^:?-+:?$/.test(mark))) return null;
  return mdCells(lines[i]).length === marks.length ? marks : null;
}

const mdStartsBlock = (lines, i) => !lines[i].trim() || mdFence(lines[i]) || mdHeading(lines[i]) ||
  mdQuote(lines[i]) || mdRule(lines[i]) || mdItem(lines[i])?.[2] || mdColumns(lines, i);

function mdBlocks(lines, parent, depth) {
  if (depth > MARKDOWN_DEPTH) {
    mdNode(parent, 'p').textContent = lines.join('\n');
    return;
  }
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const fence = mdFence(line);
    if (fence) {
      const body = [], margin = mdIndent(line);
      for (i++; i < lines.length; i++) {
        const end = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
        if (end && end[1][0] === fence[1][0] && end[1].length >= fence[1].length) { i++; break; }
        body.push(mdOutdent(lines[i], margin));
      }
      mdCode(parent, body, fence[2].trim());
      continue;
    }

    if (mdIndent(line) >= 4 && !mdItem(line)) {
      const body = [];
      for (; i < lines.length && (!lines[i].trim() || mdIndent(lines[i]) >= 4); i++) body.push(mdOutdent(lines[i], 4));
      while (!body.at(-1).trim()) body.pop();
      mdCode(parent, body, '');
      continue;
    }

    const heading = mdHeading(line);
    if (heading) {
      // The page has headings of its own, so those of a message start further down.
      const node = mdNode(parent, 'h' + Math.min(6, heading[1].length + 2), 'md-h');
      mdInline(heading[2].trimEnd().replace(/(^|[ \t])#{1,6}$/, ''), node, depth);
      i++;
      continue;
    }
    if (mdRule(line)) { mdNode(parent, 'hr'); i++; continue; }

    if (mdQuote(line)) {
      const body = [];
      for (; i < lines.length && mdQuote(lines[i]); i++) body.push(lines[i].replace(/^ {0,3}> ?/, ''));
      mdBlocks(body, mdNode(parent, 'blockquote'), depth + 1);
      continue;
    }

    const columns = mdColumns(lines, i);
    if (columns) {
      const align = columns.map(mark => mark.endsWith(':') ? (mark.startsWith(':') ? 'md-center' : 'md-right') : '');
      const table = mdNode(mdNode(parent, 'div', 'md-table'), 'table');
      const row = (cells, group, tag) => {
        const tr = mdNode(group, 'tr'), columns = align.length;
        if (cells.length > columns) cells.push(cells.splice(columns - 1).join(' | '));
        cells.forEach((cell, n) => mdInline(cell, mdNode(tr, tag, align[n]), depth));
        // One wide cell stands for all that are missing. Otherwise a short text could ask for millions of them.
        if (cells.length < columns) mdNode(tr, tag).colSpan = columns - cells.length;
      };
      row(mdCells(line), mdNode(table, 'thead'), 'th');
      const body = mdNode(table, 'tbody');
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++) row(mdCells(lines[i]), body, 'td');
      continue;
    }

    if (mdItem(line)) { i = mdList(lines, i, parent, depth); continue; }

    const text = [line];
    for (i++; i < lines.length && !mdStartsBlock(lines, i); i++) text.push(lines[i]);
    mdInline(text.map(part => part.trim()).join('\n'), mdNode(parent, 'p'), depth);
  }
}

function mdCode(parent, body, label) {
  const pre = mdNode(parent, 'pre', 'md-code');
  if (label) pre.dataset.label = label;
  mdNode(pre, 'code').textContent = body.join('\n');
}

function mdList(lines, i, parent, depth) {
  const margin = mdIndent(lines[i]), ordered = /\d/.test(mdItem(lines[i])[1]);
  const list = mdNode(parent, ordered ? 'ol' : 'ul');
  if (ordered) list.start = parseInt(mdItem(lines[i])[1], 10);
  while (i < lines.length) {
    const item = mdItem(lines[i]);
    if (!item || mdIndent(lines[i]) !== margin || /\d/.test(item[1]) !== ordered || mdRule(lines[i])) break;
    const body = [item[2] || ''], width = margin + item[1].length + 1;
    for (i++; i < lines.length; i++) {
      if (!lines[i].trim()) {
        // A blank line belongs to the item only when more of the item follows.
        const next = lines.slice(i, i + 4).find(part => part.trim());
        if (next === undefined || mdIndent(next) <= margin) break;
        body.push('');
      } else if (mdIndent(lines[i]) > margin) body.push(mdOutdent(lines[i], width));
      else if (mdStartsBlock(lines, i) || !lines[i - 1].trim()) break;
      else body.push(lines[i]);
    }
    const node = mdNode(list, 'li');
    const task = /^\[([ xX])\][ \t]+/.exec(body[0]);
    if (task) {
      node.className = 'md-task';
      node.append(task[1] === ' ' ? '☐ ' : '☑ ');
      body[0] = body[0].slice(task[0].length);
    }
    let text = 0;
    while (text < body.length && (text === 0 ? body[0].trim() && !mdBlockLine(body, 0) : !mdStartsBlock(body, text))) text++;
    if (text) mdInline(body.slice(0, text).map(part => part.trim()).join('\n'), node, depth);
    mdBlocks(body.slice(text), node, depth + 1);
    while (i < lines.length && !lines[i].trim() && mdItem(lines[i + 1] || '') && mdIndent(lines[i + 1]) === margin) i++;
  }
  return i;
}
const mdBlockLine = (lines, i) => mdFence(lines[i]) || mdHeading(lines[i]) || mdQuote(lines[i]) || mdColumns(lines, i);

const MD_MARKS = [['***', 'strong'], ['**', 'strong'], ['__', 'strong'], ['~~', 'del'], ['*', 'em'], ['_', 'em']];
const mdWord = c => c !== undefined && /[A-Za-z0-9]/.test(c);
const mdSpace = c => c === undefined || /\s/.test(c);
const mdUnescape = text => text.replace(/\\([!-/:-@[-`{-~])/g, '$1');
// The backslashes of a Windows path are no escapes: C:\app\.env, .\.venv\Scripts, \\server\share.
const MD_PATH = /(?:[A-Za-z]:\\|\.{1,2}\\|\\\\[\w.-])[^\s*`"'<>|?]*/y;
const MD_URL = /(?:\\[!-/:-@[-`{-~]|[^\s<>"'`|\\\u2018-\u201d\u3000-\u303f\uff00-\uffef]){1,2000}/y;
const MD_CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

// Inside the text of a link nothing else becomes a link.
function mdInline(text, parent, depth, linked = false) {
  let plain = '', i = 0, linkAt = text.indexOf('](');
  const flush = () => { if (plain) parent.append(plain); plain = ''; };
  const none = new Set();
  const ticks = new Map();
  for (const run of text.matchAll(/`+/g)) {
    if (!ticks.has(run[0].length)) ticks.set(run[0].length, { at: 0, runs: [] });
    ticks.get(run[0].length).runs.push(run.index);
  }

  while (i < text.length) {
    const c = text[i];
    if (c === '\n') { flush(); mdNode(parent, 'br'); i++; continue; }
    if ((c === '\\' || c === '.' || text[i + 1] === ':') && !mdWord(text[i - 1])) {
      MD_PATH.lastIndex = i;
      const path = MD_PATH.exec(text);
      if (path) { plain += path[0]; i += path[0].length; continue; }
    }
    if (c === '\\' && /[!-/:-@[-`{-~]/.test(text[i + 1] || '')) {
      // Nobody escapes a dot except after a number, where it would start a list.
      plain += text[i + 1] === '.' && !/\d/.test(text[i - 1] || '') ? '\\.' : text[i + 1];
      i += 2;
      continue;
    }

    if (c === '`') {
      let size = 1;
      while (text[i + size] === '`') size++;
      const same = ticks.get(size);
      while (same.runs[same.at] <= i) same.at++;
      const end = same.runs[same.at];
      if (end !== undefined) {
        flush();
        const code = text.slice(i + size, end).replace(/\n/g, ' ');
        mdNode(parent, 'code').textContent = code.startsWith(' ') && code.endsWith(' ') && code.trim() ? code.slice(1, -1) : code;
        i = end + size;
      } else { plain += text.slice(i, i + size); i += size; }
      continue;
    }

    if ((c === '[' && !linked) || (c === '!' && text[i + 1] === '[')) {
      while (linkAt >= 0 && linkAt < i) linkAt = text.indexOf('](', linkAt + 1);
      const link = linkAt < 0 ? null : mdLink(text, c === '!' ? i + 1 : i);
      if (link) {
        flush();
        mdAnchor(parent, link.url, linked, node => {
          if (c === '!') node.append('图片：' + (link.label || '未命名'));
          else if (depth >= MARKDOWN_DEPTH) node.append(link.label);
          else mdInline(link.label, node, depth + 1, true);
        });
        i = link.end;
        continue;
      }
    }

    if (!linked && (c === 'h' || c === '<') && !mdWord(text[i - 1])) {
      const start = c === '<' ? i + 1 : i;
      if (text.startsWith('http://', start) || text.startsWith('https://', start)) {
        MD_URL.lastIndex = start;
        let raw = MD_URL.exec(text)[0];
        const closed = c === '<' && text[start + raw.length] === '>';
        if (!closed) raw = mdTrimUrl(raw);
        const url = mdUnescape(raw);
        if (url.length > 8 && (closed || c === 'h')) {
          flush();
          mdAnchor(parent, url, false, node => node.append(url));
          i = start + raw.length + (closed ? 1 : 0);
          continue;
        }
      }
    }

    const mark = depth < MARKDOWN_DEPTH && MD_MARKS.find(([sign]) => text.startsWith(sign, i));
    if (mark && !none.has(mark[0]) && !mdSpace(text[i + mark[0].length]) && !mdWord(text[i - 1])) {
      const end = mdClosing(text, i + mark[0].length, mark[0]);
      if (end > 0) {
        flush();
        const node = mdNode(parent, mark[1]);
        mdInline(text.slice(i + mark[0].length, end), mark[0] === '***' ? mdNode(node, 'em') : node, depth + 1, linked);
        i = end + mark[0].length;
        continue;
      }
      none.add(mark[0]);
    }
    const width = mark ? mark[0].length : 1;
    plain += text.slice(i, i + width);
    i += width;
  }
  flush();
}

function mdClosing(text, from, sign) {
  for (let at = text.indexOf(sign, from + 1); at > 0; at = text.indexOf(sign, at + 1)) {
    if (mdSpace(text[at - 1]) || mdWord(text[at + sign.length])) continue;
    // One star inside two stars is not the end of a single one.
    if (sign.length === 1 && (text[at + 1] === sign || text[at - 1] === sign)) { at++; continue; }
    return at;
  }
  return -1;
}

function mdLink(text, start) {
  let open = 0, i = start;
  const limit = Math.min(text.length, start + 1000);
  for (; i < limit; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '[' && ++open > MARKDOWN_DEPTH) return null;
    else if (text[i] === ']' && --open === 0) break;
  }
  if (open !== 0 || text[i] !== ']' || text[i + 1] !== '(') return null;
  const target = /^\(\s*(<[^<>\n]*>|(?:[^\s()<>]|\([^\s()<>]*\))+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/.exec(text.slice(i + 1, i + 2001));
  if (!target) return null;
  return { label: text.slice(start + 1, i), url: mdUnescape(target[1].replace(/^<|>$/g, '')), end: i + 1 + target[0].length };
}

function mdTrimUrl(url) {
  // Chinese directly after a letter or a digit is the sentence going on. After a slash it is part of the address.
  const chinese = url.search(MD_CJK);
  let end = chinese > 0 && mdWord(url[chinese - 1]) ? chinese : url.length;
  // A closing bracket belongs to the sentence unless it was opened inside of the address.
  const extra = { ')': 0, ']': 0 };
  for (const c of url.slice(0, end)) {
    if (c === '(') extra[')']--;
    else if (c === '[') extra[']']--;
    else if (c in extra) extra[c]++;
  }
  for (; end; end--) {
    const last = url[end - 1];
    if (last in extra ? extra[last]-- <= 0 : !'.,;:!?*_~\\'.includes(last)) break;
  }
  return url.slice(0, end);
}

function mdAnchor(parent, url, linked, fill) {
  let safe = '';
  if (!linked && /^https?:\/\/[^\\]*$/i.test(url)) {
    try { safe = new URL(url).href; } catch { /* Not an address. Its text is still shown. */ }
  }
  const node = mdNode(parent, safe ? 'a' : 'span', safe ? '' : 'md-ref');
  if (safe) {
    node.href = safe;
    node.target = '_blank';
    node.rel = 'noopener noreferrer';
  }
  node.title = url;
  fill(node);
}
