import type MarkdownIt from 'markdown-it'
import type { StateInline, Token } from 'markdown-it'

/** Finished pieces of work people want on the phone. Source files stay in the quiet list. */
const DOCUMENT_TYPES = 'xls[xmb]?|csv|tsv|docx?|pptx?|pdf|rtf|od[tsp]|epub|pages|numbers|key|zip|rar|7z|tar|t?gz'
  + '|png|jpe?g|gif|webp|svg|bmp|heic|tiff?|psd|mp4|mov|m4v|webm|mkv|avi|mp3|wav|m4a|flac|aac|ogg|srt|ics|vcf|apk|exe|msi|dmg|pkg'
const DOCUMENT = new RegExp(`\\.(?:${DOCUMENT_TYPES})$`, 'iu')
/** `报告.xlsx.bak`, `报告.xlsx-old` and `报告.xlsx/` are other files, not `报告.xlsx`. */
const DOCUMENT_END = new RegExp(`\\.(?:${DOCUMENT_TYPES})(?![\\w-]|\\.\\w|[\\\\/])`, 'giu')
const DOCUMENT_HINT = new RegExp(`\\.(?:${DOCUMENT_TYPES})(?!\\w)`, 'iu')
/** `copy a.xlsx b.xlsx` names two files, `报告.xlsx (1).xlsx` is one. */
const NEXT_WORD = new RegExp(`\\.(?:${DOCUMENT_TYPES})\\s+(?![-–—([（【\\s])`, 'iu')
const EXTENSION = /\.(?=\d*[a-z])[a-z\d]{1,10}$/iu
const PROGRAM = /\.(?:exe|cmd|bat|com|ps1|py|sh)$/iu
/** What a program is given: an option, something in quotes, a script or a file of its folder. */
const ARGUMENT = /^\s+(?:["']|--?[a-z]|\/[a-z?](?:\s|$)|(?![a-z]:)(?:[!-~]*\.(?=\d*[a-z])[a-z\d]{1,10}(?![\w.])|[^\s，。；、：！？]*\.(?:py|ps1|bat|cmd|sh|[cm]?[jt]s)(?!\w)))/iu
const DRIVE = /^[a-z]:[\\/]/iu
/** In running text only these folders start a path: `/api/list.json` is a web address. */
const HOME = /^\/(?:Users|home|root|tmp|var|private|opt|mnt|media|srv|data|Volumes|workspaces?)\//u
const LINE = /(?::\d+(?:[:-]\d+)*|#L\d+(?:-L?\d+)?)$/iu
const MAX_PATH = 1024
const MAX_MENTIONS = 24
const MAX_CODE_LINES = 60

/** A file named by a message. Only links carry a name (their label), other mentions may be mere words. */
export interface ReferencedFile { path: string; name?: string }

export const isDocumentFile = (path: string): boolean => DOCUMENT.test(path)
/** A conservative subset of cards for a one-file download. The Host verifies provenance and filesystem identity separately. */
export function isReplyDocument(path: string): boolean {
  const windows = DRIVE.test(path)
  if (path.length > MAX_PATH || !isDocumentFile(path) || /\.(?:key|vcf|apk|exe|msi|dmg|pkg)$/iu.test(path)
    || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(path)) return false
  if (!windows && (!path.startsWith('/') || /^\/(?:etc|proc|sys|dev|boot|run)\//u.test(path))) return false
  const parts = path.slice(windows ? 3 : 1).split(/[\\/]/u)
  return parts.every(part => !!part && !part.startsWith('.') && !/[:*?"<>|]|[. ]$/u.test(part)
    && !/^(?:appdata|programdata|windows|program files(?: \(x86\))?|system volume information|\$recycle\.bin|library|keychains)$/iu.test(part)
    && !(windows && /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(part)))
}
/** A full path on the computer. */
export const isFullPath = (path: string): boolean => DRIVE.test(path) || HOME.test(path)
/** A link or a full path means a file. A bare name or a relative path is only offered once the computer has confirmed it. */
export const isCertainFile = (file: ReferencedFile): boolean => file.name !== undefined || isFullPath(file.path)
/** One spelling per path, for comparison only. */
export const fileKey = (path: string): string => path.replace(/\\/gu, '/').replace(/^[a-z](?=:)/u, drive => drive.toUpperCase())

/** `app.ts:12:5` names a line of `app.ts`. */
export const withoutLine = (path: string): string => /\.[a-z\d]{1,10}(?::\d+(?:[:-]\d+)*|#L\d+(?:-L?\d+)?)$/iu.test(path) ? path.replace(LINE, '') : path

/** A link target that decodes to exactly this path. */
export const fileHref = (path: string): string => path.replace(/[%#?]/gu, char => encodeURIComponent(char))

/**
 * `README.md#安装` and `Makefile#L3` lead to a place in a file, while `预算#2.xlsx` and `C#/Program.cs` are names: a place stands
 * behind a complete name, and is no document. `%23` always belongs to the name, so this looks at a target before it is decoded.
 */
export function splitPlace(target: string): [path: string, place?: string] {
  const cut = (at: number): [string, string] => [target.slice(0, at), target.slice(at + 1)]
  if (DOCUMENT.test(target)) return [target]
  for (let at = target.indexOf('#'); at >= 0; at = target.indexOf('#', at + 1)) {
    if (EXTENSION.test(target.slice(Math.max(0, at - 12), at))) return cut(at)
  }
  const last = target.lastIndexOf('#')
  return last < 0 || EXTENSION.test(target) || /[\\/]/u.test(target.slice(last)) ? [target] : cut(last)
}

/** `file:///C:/a.xlsx`, `file:/home/me/a.xlsx` and `/C:/a.xlsx` are the paths in them. `file://server/a.xlsx` is on another computer. */
export const withoutScheme = (target: string): string =>
  target.replace(/^file:(?:\/\/(?=\/(?!\/))|\/{0,3}(?=[a-z]:[\\/])|(?=\/(?!\/)))/iu, '')
export const withoutDriveSlash = (path: string): string => path.replace(/^\/(?=[a-z]:[\\/])/iu, '')

/** Decode ordinary local Markdown links identically on the phone and the computer. */
export function localLinkTarget(href: string): string | undefined {
  const value = withoutLine(href.trim())
  if (/^(?:\/?#|www\.)/iu.test(value)) return undefined
  try {
    const [target] = splitPlace(withoutScheme(value).split('?', 1)[0]!)
    const path = withoutDriveSlash(decodeURIComponent(target).replace(/^\.\//u, ''))
    // Only a drive letter stands before a colon. No network shares or other URI schemes.
    return path.length === 0 || /^(?:[\\/]{2}|[a-z][a-z\d+.-]+:)/iu.test(path) ? undefined : path
  } catch { return undefined }
}

function decoded(text: string): string {
  try { return decodeURIComponent(text) } catch { return text }
}

/**
 * `C:\tools\python.exe make.py out.xlsx` and `pandoc in.md -o out.docx` run something. `月报 -final.xlsx`, `Report -v2 final.xlsx` and
 * `Node.js 入门.pdf` are names: an option applies to the word behind it, and it belongs to a program, which is written in small letters.
 */
function isCommand(path: string, linked: boolean): boolean {
  const runs = /\.(?:exe|cmd|bat|com|ps1|py|sh)\s/iu.test(path)
  const full = isFullPath(path)
  // Nobody links to a full path to say how something is run.
  if (runs || (linked && full)) return runs
  const name = full ? path.replace(/^.*[\\/]/u, '') : path
  if (NEXT_WORD.test(name) || /\s\S*\.[cm]?[jt]s\s/iu.test(name) || /\s--?[a-z][\w-]*=/iu.test(path)) return true
  const option = /[!-~]\s+--?[a-z][\w-]*\s+(?![-([（【\s])/iu.exec(path)
  return option !== null && !/(?:^|[\\/])[A-Z][A-Za-z\d]+(?:\s[^\\/]*)?$/u.test(path.slice(0, option.index + 1))
}

/**
 * The whole text is the path of one file on the computer, exactly as the agent wrote it.
 * Web addresses, `sandbox:` and every other scheme, network shares, `..`, `~`, patterns and commands are not:
 * a path that cannot be reached must never turn into a file of the workspace that happens to have the same name.
 */
export function localFilePath(text: string, linked = false): string | undefined {
  if (text.length > MAX_PATH) return undefined
  let path = text.trim()
  path = /^(?:"(.+)"|'(.+)'|<(.+)>)$/u.exec(path)?.slice(1).find(Boolean) ?? path
  if (/^file:/iu.test(path)) path = decoded(withoutScheme(path))
  path = withoutLine(withoutDriveSlash(path)).replace(/^(?:\.[\\/])+/u, '')
  const rest = DRIVE.test(path) ? path.slice(2) : path
  if (/[\u0000-\u001f\u007f*?"<>|:]/u.test(rest) || /^(?:\\|\/\/|~)/u.test(DRIVE.test(path) ? '' : rest) || /(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(rest)) return undefined
  if (/^www\./iu.test(path) || !/[^\s.\\/][^\\/]*\.(?=\d*[a-z])[a-z\d]{1,10}$/iu.test(rest)) return undefined
  return isCommand(path, linked) ? undefined : path
}

/** A path that stands on its own: inline code, a quotation, a table cell, a line of its own. */
export function mentionedFile(text: string): string | undefined {
  const path = localFilePath(text)
  return path !== undefined && (DOCUMENT.test(path) || isFullPath(path)) ? path : undefined
}

/** Length of the path at the start of `text`. A name may contain blanks, so a document type ends it; other types end at a blank. */
function pathLength(text: string): number {
  const wide = /^(?:[^\n<>"|?*`，。；！？：:,;]|[,;](?!\s))*/u.exec(text.slice(0, MAX_PATH))![0]
  const tight = /^\S*/u.exec(wide)![0]
  const documents = [...wide.matchAll(DOCUMENT_END)].map(match => match.index + match[0].length)
  const near = documents.find(end => end <= tight.length && !/[\\/]/u.test(tight.slice(end)))
  if (near !== undefined) return near
  const other = /^.*\.(?=\d*[a-z])[a-z\d]{1,10}(?![\w\\/-]|\.\w)/iu.exec(tight)?.[0].length ?? 0
  const far = documents.find(end => end > tight.length) ?? 0
  return other > 0 && !/[\\/]/u.test(wide.slice(other, far)) ? other : far
}

/** Absolute paths inside running text, with their position in it. */
export function findLocalFiles(text: string): { start: number; end: number; path: string }[] {
  const found: { start: number; end: number; path: string }[] = []
  // `https://host/Users/me/a.xlsx` is an address as a whole.
  const addresses = [...text.matchAll(/(file)?:\/\/[^\s"'<>（）【】“”‘’「」『』《》：，。；、！？]*/giu)].filter(match => match[1] === undefined)
  let address = 0
  const starts = /(?:file:\/{0,3})?(?:\/?[a-z]:[\\/](?![\\/])|\/(?=(?:Users|home|root|tmp|var|private|opt|mnt|media|srv|data|Volumes|workspaces?)\/))/giu
  for (let match = starts.exec(text); match !== null; match = starts.exec(text)) {
    while (address < addresses.length && addresses[address]!.index + addresses[address]![0].length <= match.index) address += 1
    if (address < addresses.length && addresses[address]!.index < match.index) continue
    // `sandbox:/mnt/data/a.xlsx` and `host/C:/a.xlsx` name something else, `数据/data/a.xlsx` is one relative path.
    const before = text[match.index - 1] ?? ' '
    if (/[\w.\\/:~%@-]/u.test(before) || (/^\/(?!Users|home|Volumes|[a-z]:)/iu.test(match[0] + text.slice(match.index + 1, match.index + 9))
      && !/[\s([{"'<（【“‘「『《：，。；、！？]/u.test(before))) continue
    const body = match.index + match[0].length
    const length = pathLength(text.slice(body, body + MAX_PATH))
    const path = length === 0 ? undefined : localFilePath(text.slice(match.index, body + length))
    if (path === undefined || !isFullPath(path)) continue
    const end = body + length
    // `C:\Python\python.exe make.py` is about what it does. A full path behind it is a file of its own.
    if (PROGRAM.test(path) && ARGUMENT.test(text.slice(end, end + 200))) continue
    const line = /^:\d+(?:[:-]\d+)*/u.exec(text.slice(end, end + 24))?.[0].length ?? 0
    found.push({ start: match.index, end: end + line, path })
    starts.lastIndex = end + line
  }
  return found
}

type Mention = ReferencedFile & { at: number }

/** Files named in one line of text that has no absolute path any more. Only the computer can tell whether they exist. */
function mentionsInLine(line: string): Mention[] {
  const found: Mention[] = []
  const add = (at: number, text: string) => {
    const path = mentionedFile(text)
    if (path !== undefined) found.push({ at, path })
    return path !== undefined
  }
  for (const quoted of line.matchAll(/“([^“”]{1,300})”|「([^「」]{1,300})」|『([^『』]{1,300})』|《([^《》]{1,300})》|"([^"]{1,300})"/gu)) {
    add(quoted.index, quoted.slice(1).find(Boolean) ?? '')
  }
  for (const { index, 0: part } of line.matchAll(/(?:[^，。；！？：:,;]|[:,;](?!\s))+/gu)) {
    if (part.length <= MAX_PATH && (add(index, part) || add(index, part.replace(/\s*（.*$|\s+(?:[–—(]|-+(?![a-z-])).*$/iu, '')))) continue
    // A blank may belong to a name, so a word on its own is no file: `月度 报告.xlsx` is not `报告.xlsx`.
    for (const match of part.matchAll(/[^\s"'“”‘’「」『』《》<>|?*`()（）[\]【】{}、]+/gu)) {
      const word = match[0].replace(/[.,]+$/u, '')
      if (/[^\\/][\\/]/u.test(word) && !word.includes('://') && !isFullPath(word) && DOCUMENT.test(word)) add(index + match.index, word)
    }
  }
  return found
}

/** Files named in one paragraph, from its first word to its last. The label of a link belongs to its target and never names another file. */
export function mentionedFiles(children: readonly Token[], linkedFile: (href: string) => string | undefined): ReferencedFile[] {
  const inside = (from: number, to: number): ReferencedFile[] => {
    const found: ReferencedFile[] = []
    // A line of text; \u0001 stands for anything else in it, so what touches a link or a formula is no name of its own.
    let line = ''
    let mentions: Mention[] = []
    const add = (files: ReferencedFile[], mark = '\u0001') => {
      mentions.push(...files.map(file => ({ ...file, at: line.length })))
      line += mark
    }
    const flush = () => {
      if (DOCUMENT_HINT.test(line)) mentions.push(...mentionsInLine(line))
      found.push(...mentions.sort((a, b) => a.at - b.at).map(({ at: _, ...file }) => file))
      line = ''
      mentions = []
    }
    for (let index = from; index < to; index += 1) {
      const token = children[index]!
      if (token.type === 'text') line += line.endsWith('\u0001') && children[index - 1]!.markup === 'linkify' ? token.content.trimStart() : token.content
      else if (token.type === 'softbreak' || token.type === 'hardbreak') flush()
      else if (token.nesting === 1) {
        let depth = 1, end = index + 1
        for (; end < to && depth > 0; end += 1) depth += children[end]!.nesting
        // `**文件：** 月度 报告.xlsx`
        const mark = /[：:]$/u.test(children[end - 2]?.content ?? '') ? '：' : '\u0001'
        const path = token.type === 'link_open' ? linkedFile(token.attrGet('href') ?? '') : undefined
        if (token.type !== 'link_open') add(inside(index + 1, end - 1), mark)
        else add(path ? [{ path, name: children.slice(index + 1, end - 1).map(child => child.content).join('') || undefined }] : [], mark)
        index = end - 1
      } else {
        const path = token.type === 'code_inline' ? mentionedFile(token.content) : undefined
        add(path === undefined ? [] : [{ path }])
      }
    }
    flush()
    return found
  }
  let mere = 0
  return inside(0, children.length).filter(file => file.name !== undefined || ++mere <= MAX_MENTIONS)
}

/** Paths printed as lines of a code block. Paths inside program text are not offered. */
export function mentionedFilesInCode(code: string): string[] {
  return code.split('\n', MAX_CODE_LINES).flatMap(line => line.length > MAX_PATH || /^\s*[-+$>#]/u.test(line) ? [] : line.split(/：|:\s/u).map(mentionedFile))
    .filter(path => path !== undefined).slice(0, MAX_MENTIONS)
}

/**
 * Markdown refuses link targets with blanks or `file:` and eats backslashes. Agents on Windows write both all the time:
 * `[下载](C:\表格结果\月度 报告.xlsx)`. Accept them when the target is a local file, and turn absolute paths in running text into links.
 */
export function installLocalFiles(parser: MarkdownIt): void {
  // The published types leave out `linkLevel`, which keeps addresses inside a label from becoming links of their own.
  parser.inline.ruler.before('link', 'local_link', (state: StateInline & { linkLevel?: number }, silent) => {
    const level = state.linkLevel ?? 0
    if (state.src[state.pos] !== '[' || level > 0) return false
    const labelStart = state.pos + 1
    const labelEnd = parser.helpers.parseLinkLabel(state, state.pos, true)
    if (labelEnd < 0 || state.src[labelEnd + 1] !== '(') return false
    const from = labelEnd + 2
    const line = state.src.slice(from, Math.min(state.posMax, from + MAX_PATH)).split('\n', 1)[0]!
    let close = 0
    for (let depth = 0; close < line.length && (line[close] !== ')' || depth > 0); close += 1) {
      depth += line[close] === '(' ? 1 : line[close] === ')' ? -1 : 0
    }
    if (close === line.length) return false
    const target = line.slice(0, close).trim().replace(/\s+(?:"[^"]*"|'[^']*')$/u, '').replace(/^<(.*)>$/u, '$1')
    // Everything else is a regular link.
    if (!/[\s\\]|^file:/iu.test(target)) return false
    const [file] = splitPlace(target)
    const path = localFilePath(/^file:/iu.test(file) ? file : decoded(file), true)
    if (path === undefined) return false
    if (!silent) {
      const { posMax } = state
      if (state.pending.endsWith('!')) state.pending = state.pending.slice(0, -1)
      state.pos = labelStart
      state.posMax = labelEnd
      state.push('link_open', 'a', 1).attrs = [['href', fileHref(path)]]
      state.linkLevel = level + 1
      parser.inline.tokenize(state)
      state.linkLevel = level
      state.push('link_close', 'a', -1)
      state.posMax = posMax
    }
    state.pos = from + close + 1
    return true
  })

  parser.core.ruler.before('linkify', 'local_files', state => {
    for (const block of state.tokens) {
      if (block.type !== 'inline' || block.children === null || !/[a-z]:[\\/]|\/[a-z]+\//iu.test(block.content)) continue
      const children: Token[] = []
      let run: Token[] = [], links = 0
      const flush = () => { children.push(...linkedRun(run, state.Token)); run = [] }
      for (const token of block.children) {
        if (token.type === 'link_open') links += 1
        if (links === 0 && (token.type === 'text' || token.type === 'text_special')) run.push(token)
        else { flush(); children.push(token) }
        if (token.type === 'link_close') links -= 1
      }
      flush()
      block.children = children
    }
  })
}

/** Neighbouring text tokens, with the backslashes Markdown took for escapes put back inside paths. */
function linkedRun(run: Token[], TokenClass: typeof Token): Token[] {
  const raw = run.map(token => token.type === 'text_special' ? token.markup : token.content)
  const files = findLocalFiles(raw.join(''))
  if (files.length === 0) return run
  const out: Token[] = []
  const level = run[0]!.level
  const add = (type: string, tag: string, nesting: -1 | 0 | 1, content = '') => {
    const token = new TokenClass(type, tag, nesting)
    token.content = content
    token.level = level + (nesting === 0 ? 1 : 0)
    out.push(token)
    return token
  }
  const text = raw.join('')
  let offset = 0, next = 0
  run.forEach((token, index) => {
    const end = offset + raw[index]!.length
    let from = offset
    for (; next < files.length && files[next]!.start < end; next += 1) {
      const file = files[next]!
      if (file.start >= offset) {
        if (file.start > from) add('text', '', 0, text.slice(from, file.start)).level = level
        add('link_open', 'a', 1).attrs = [['href', fileHref(file.path)]]
        add('text', '', 0, text.slice(file.start, file.end))
        add('link_close', 'a', -1)
      }
      from = Math.max(from, file.end)
      if (file.end > end) break
    }
    if (from === offset) out.push(token)
    else if (from < end) add('text', '', 0, text.slice(from, end)).level = level
    offset = end
  })
  return out
}
