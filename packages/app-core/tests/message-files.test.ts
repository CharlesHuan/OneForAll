import { describe, expect, it, vi } from 'vitest'

vi.mock('react-native', () => ({
  Linking: { openURL: vi.fn(async () => true) }, ScrollView: 'ScrollView', Text: 'Text',
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 }, Platform: { OS: 'android', select: () => undefined },
}))
vi.mock('../src/ui/pixel', async () => (await import('./mock-pixel')).pixelMock)
// The parts that draw a message. Only what it says is looked at here.
vi.mock('../src/ui/chat-image', () => ({}))
vi.mock('../src/ui/code-block', () => ({}))
vi.mock('../src/ui/dsh-icons', () => ({}))
vi.mock('../src/ui/file-card', () => ({}))
vi.mock('../src/ui/icons', () => ({}))
vi.mock('../src/ui/math-formula', () => ({}))
vi.mock('../src/ui/mermaid/mermaid-block', () => ({}))
vi.mock('../src/ui/quote-preview', () => ({}))
vi.mock('../src/ui/theme-context', () => ({}))

import { chooseFileCards, fileProblem } from '../src/screens/chat/message-file-cards'
import type { StatLookupOutcome } from '../src/services/file-stat-cache'
import { classifyMarkdownLink, createMarkdownParser, markdownFilePath, parseDshFileLink } from '../src/ui/link-helpers'
import { fileHref, isFullPath, localFilePath, mentionedFile } from '../src/ui/local-files'
import { extractReferencedFiles, parseMarkdownBlocks } from '../src/ui/markdown'

const parser = createMarkdownParser()

const named = (text: string) => extractReferencedFiles(parseMarkdownBlocks(text, { current: undefined }))
const filesIn = (text: string) => named(text).map(file => file.path)
/** Text of a message as it is shown, with the links in it. */
function shown(text: string): string {
  return parser.parse(text, {}).flatMap(token => token.children ?? []).map(child =>
    child.type === 'link_open' ? '⟦' : child.type === 'link_close' ? '⟧' : child.type === 'softbreak' ? '\n' : child.content).join('')
}

const report = 'C:\\Projects\\表格结果\\月度 报告.xlsx'

describe('files named by an assistant', () => {
  it.each([
    ['a plain Windows path with a blank', report, [report]],
    ['the same path in a sentence', `文件已保存到 ${report}，请查收。`, [report]],
    ['the path glued to Chinese text', `已保存到${report}里`, [report]],
    ['inline code', '`' + report + '`', [report]],
    ['bold text', `**${report}**`, [report]],
    ['a link with backslashes and a blank', `[下载](${report})`, [report]],
    ['a link in angle brackets', `[下载](<${report}>)`, [report]],
    ['a link with slashes and a blank', '[下载](C:/Projects/表格结果/月度 报告.xlsx)', ['C:/Projects/表格结果/月度 报告.xlsx']],
    ['a standard encoded link', '[下载](C:/Projects/表格结果/月度%20报告.xlsx)', ['C:/Projects/表格结果/月度 报告.xlsx']],
    ['backslashes and %20 in one link', '[下载](C:\\Projects\\表格结果\\月度%20报告.xlsx)', [report]],
    ['a file: link', '[下载](file:///C:/Projects/表格结果/月度%20报告.xlsx)', ['C:/Projects/表格结果/月度 报告.xlsx']],
    ['a bare file: address', '见 file:///C:/Projects/表格结果/月度%20报告.xlsx 。', ['C:/Projects/表格结果/月度 报告.xlsx']],
    ['a relative path in inline code', '`表格结果/月度 报告.xlsx`', ['表格结果/月度 报告.xlsx']],
    ['a relative Windows path in inline code', '`.\\表格结果\\月度 报告.xlsx`', ['表格结果\\月度 报告.xlsx']],
    ['a relative link with a blank', '[下载](表格结果/月度 报告.xlsx)', ['表格结果/月度 报告.xlsx']],
    ['a relative path in a sentence', '结果在 outputs/报告.xlsx 里', ['outputs/报告.xlsx']],
    ['two paths in one line', `${report} 和 D:\\明细\\六月 明细.csv`, [report, 'D:\\明细\\六月 明细.csv']],
    ['two paths in inline code', '生成了 `' + report + '` 和 `明细.csv`', [report, '明细.csv']],
    ['two links', `[报告](${report}) 与 [明细](C:/a/明细.csv)`, [report, 'C:/a/明细.csv']],
    ['a list of names', '已生成：\n\n- 月度 报告.xlsx\n- 明细.csv\n', ['月度 报告.xlsx', '明细.csv']],
    ['names after a label', '**输出文件**：月度 报告.xlsx\n**明细：** 六月 明细.csv', ['月度 报告.xlsx', '六月 明细.csv']],
    ['a table', '| 文件 | 大小 |\n| --- | --- |\n| 月度 报告.xlsx | 12 KB |\n| `明细.csv` | 3 KB |', ['月度 报告.xlsx', '明细.csv']],
    ['a quotation', '已生成“月度 报告.xlsx”和《说明.pdf》。', ['月度 报告.xlsx', '说明.pdf']],
    ['a code block', '```\n' + report + '\n输出: D:\\明细\\六月 明细.csv\n```', [report, 'D:\\明细\\六月 明细.csv']],
    ['a Mac path', '已保存到 /Users/me/表格/月度 报告.xlsx', ['/Users/me/表格/月度 报告.xlsx']],
    ['a Mac path glued to text', '已保存到/Users/me/报告.xlsx里', ['/Users/me/报告.xlsx']],
    ['a Linux link with a line', '[a.ts](/home/me/app/src/a.ts:12)', ['/home/me/app/src/a.ts']],
    ['a Windows link with a line', '[a.ts](C:/app/src/a.ts:12:5)', ['C:/app/src/a.ts']],
    ['a relative link with a line', '[README.md](README.md:12)', ['README.md']],
    ['brackets in a name', `[下载](C:\\表格\\报告 (1).xlsx)`, ['C:\\表格\\报告 (1).xlsx']],
    ['a size behind the name', '月度 报告.xlsx（12 KB）\n\n`明细.csv` - 3 KB', ['月度 报告.xlsx', '明细.csv']],
    ['a size glued to the name', 'C:\\表格\\报告.xlsx共3.5MB', ['C:\\表格\\报告.xlsx']],
    ['a percent sign in a name', '`C:\\表格\\增长50%.xlsx` 与 [链接](C:\\表格\\增长 50%.xlsx)', ['C:\\表格\\增长50%.xlsx', 'C:\\表格\\增长 50%.xlsx']],
    ['names in the order of the text', '一 `一.pdf`、[二](二.docx)、**`三.csv`** 与“四.zip”，out/五.png\n六.mp4：[七](/tmp/七.txt)', ['一.pdf', '二.docx', '三.csv', '四.zip', 'out/五.png', '六.mp4', '/tmp/七.txt']],
  ])('%s', (_name, text, expected) => { expect(filesIn(text)).toEqual(expected) })

  it('names every file once, whatever the slashes', () => {
    expect(filesIn(`${report}\n\n\`${report}\` 与 \`c${report.slice(1).replaceAll('\\', '/')}\``)).toEqual([report])
  })

  // A wrong file is worse than none: what cannot be reached must not become a file of the same name in the workspace.
  it.each([
    ['an https link', '[月度 报告.xlsx](https://example.com/files/月度%20报告.xlsx)'],
    ['a broken https link', '[月度 报告.xlsx](https://example.com/files/月度 报告.xlsx)'],
    ['a bare https address with a blank', 'https://example.com/files/月度 报告.xlsx'],
    ['a bare https address with a blank in a folder', '见 https://example.com/a b/报告.xlsx'],
    ['an address without scheme', '`example.com:8080/报告.xlsx`'],
    ['a sandbox link', '[报告.xlsx](sandbox:/mnt/data/报告.xlsx)'],
    ['a sandbox link with a blank', '[月度 报告.xlsx](sandbox:/mnt/data/月度 报告.xlsx)'],
    ['a sandbox address in the text', 'sandbox:/mnt/data/月度 报告.xlsx'],
    ['a sandbox address with a drive', '[下载](sandbox:/C:/Projects/报告.xlsx)'],
    ['sandbox in inline code', '`sandbox:/mnt/data/报告.xlsx`'],
    ['an encoded sandbox link', '[下载](%73andbox:/mnt/data/报告.xlsx)'],
    ['other schemes', '[a](vscode://file/C:/a/报告.xlsx) `s3://bucket/data/报告.xlsx` oss://桶/data/报告.xlsx'],
    ['a network share', '`\\\\server\\share\\报告.xlsx` 与 [报告](//server/share/报告.xlsx) 与 \\\\server\\share\\报告.xlsx'],
    ['a file: address of another computer', '[报告](file://server/share/报告.xlsx)'],
    ['a home shortcut', '`~/桌面/报告.xlsx`'],
    ['a step out of the folder', '`../别处/报告.xlsx`'],
    ['another file with the same start', 'C:\\表格\\报告.xlsx.bak-old `报告.xlsx.bak` 报告.xlsx-old'],
    ['part of a name in running text', '已生成 月度 报告.xlsx 请查收'],
    ['part of a name next to something else', '`月度` 报告.xlsx\n\n**月度** 报告.xlsx\n\n[月度](https://example.com) 报告.xlsx\n报告.xlsx $x$'],
    ['patterns and types', '`*.xlsx` `.xlsx` 支持 xlsx、.csv 与 `report?.pdf`'],
    ['a command', '`python make.py -o out.xlsx` `C:\\Python\\python.exe make.py out.xlsx`'],
    ['a program', '```python\ndf.to_excel(r"C:\\Projects\\月度 报告.xlsx")\n```'],
    ['source files mentioned by name', '改了 `src/app.ts` 和 `README.md`，接口 `/api/list.json`'],
    ['versions and numbers', 'v1.2.3、3.14、12:30 与 `C:\\工具\\v1.2`'],
  ])('leaves %s alone', (_name, text) => { expect(filesIn(text)).toEqual([]) })

  it('keeps a relative path in one piece', () => {
    expect(filesIn('数据/data/报告.xlsx')).toEqual(['数据/data/报告.xlsx'])
  })

  it('stays quick with hostile text', () => {
    const started = Date.now()
    for (const text of ['/Users/'.repeat(9_000), 'C:\\'.repeat(20_000), 'a/'.repeat(30_000), `报告.xlsx${' '.repeat(30_000)}.xlsx`,
      '[a]('.repeat(8_000), `${'“'.repeat(30_000)}.xlsx`, `${'a.xlsx '.repeat(9_000)}`]) filesIn(text)
    expect(Date.now() - started).toBeLessThan(4_000)
  })
})

describe('local paths in the text', () => {
  it('turns full paths into links and keeps every character', () => {
    expect(shown(`保存到 ${report}。`)).toBe(`保存到 ⟦${report}⟧。`)
    expect(shown('在 C:\\out\\_tmp\\(1)\\报告.xlsx 里')).toBe('在 ⟦C:\\out\\_tmp\\(1)\\报告.xlsx⟧ 里')
    expect(shown('见 /Users/me/app/main.py')).toBe('见 ⟦/Users/me/app/main.py⟧')
    expect(shown('- **C:\\a\\b.xlsx**, D:\\c d\\e.csv')).toBe('⟦C:\\a\\b.xlsx⟧, ⟦D:\\c d\\e.csv⟧')
    expect(shown(`[下载](${report}) 完成`)).toBe('⟦下载⟧ 完成')
    expect(shown('![图](C:\\a\\图 1.png)')).toBe('⟦图⟧')
  })

  it('leaves other text and links untouched', () => {
    for (const text of ['a \\_b\\_ c', '1\\. x', 'and/or, 2026/12/31', '`C:\\a.xlsx`', '接口 /api/users.json', 'https://example.com/C:/a.xlsx']) {
      const plain = shown(text).replace(/[⟦⟧]/gu, '')
      expect(shown(text)).not.toMatch(/⟦[A-Z]:|⟦\/api/u)
      expect(plain.length).toBeGreaterThan(0)
    }
    expect(shown('[a](docs/a.md) 和 [b](报 告.xlsx)')).toBe('⟦a⟧ 和 ⟦b⟧')
    expect(filesIn('[a](docs/a.md) 和 [b](报 告.xlsx) 和 [c](使用 说明.md)')).toEqual(['docs/a.md', '报 告.xlsx', '使用 说明.md'])
    expect(shown('[a](some words here)')).toBe('[a](some words here)')
    expect(shown('[a](docs/a.md "title 1")')).toBe('⟦a⟧')
    expect(shown('[a](C:\\x y\\a.xlsx "title")')).toBe('⟦a⟧')
  })

  it('survives any tail of a streamed message', () => {
    const text = `已生成 [下载](${report})、\`${report}\` 与 ${report}。`
    for (let length = 1; length <= text.length; length += 1) expect(() => filesIn(text.slice(0, length))).not.toThrow()
  })

  it('leads a link to exactly the path it was made from', () => {
    for (const path of [report, 'C:/a/100%25 #1.xlsx', '/Users/me/50% ?.pdf', '表格/a#b%20c.csv']) expect(markdownFilePath(fileHref(path))).toBe(path)
    expect(classifyMarkdownLink(fileHref(report), '下载')).toMatchObject({ kind: 'workspace', isBlocked: false, filePath: report })
  })

  it('leaves the decision about full paths to the Host and still refuses the rest', () => {
    expect(parseDshFileLink('/Users/me/报告.xlsx')).toEqual({ path: '/Users/me/报告.xlsx' })
    for (const href of ['//server/a.xlsx', './/server/a.xlsx', '../a.xlsx', '/a/../../etc/passwd', 'sandbox:/mnt/data/a.xlsx']) {
      expect(classifyMarkdownLink(href, 'a').isBlocked).toBe(true)
    }
    expect(markdownFilePath('workspace:docs/a%20b.xlsx')).toBe('docs/a b.xlsx')
    expect(markdownFilePath('workspace:/etc/passwd')).toBeUndefined()
    expect(markdownFilePath('/C:/a/b.xlsx')).toBe('C:/a/b.xlsx')
    expect(markdownFilePath('file://server/share/a.xlsx')).toBeUndefined()
  })

  it('tells full paths from mere names', () => {
    expect([report, 'd:/a.xlsx', '/home/me/a.xlsx'].every(isFullPath)).toBe(true)
    expect(['a.xlsx', '表格/a.xlsx', '/api/a.xlsx'].some(isFullPath)).toBe(false)
    expect(mentionedFile(' “x” ')).toBeUndefined()
    expect(localFilePath('"C:\\a b\\c.xlsx"')).toBe('C:\\a b\\c.xlsx')
    expect(localFilePath(`C:\\${'a'.repeat(2_000)}.xlsx`)).toBeUndefined()
  })
})

describe('files offered below a message', () => {
  const ok = (absolutePath: string): StatLookupOutcome => ({ status: 'ok', bytes: 1, absolutePath })
  const missing = (reason?: string): StatLookupOutcome => ({ status: 'missing', reason })

  it('shows a link or a full path at once, a mere name only when the computer knows it', () => {
    const files = named(`[明细](明细.csv) 与 ${report}，另有 \`说明.pdf\``)
    expect(chooseFileCards(files, {}, true).cards).toEqual(['明细.csv', report])
    expect(chooseFileCards(files, { '说明.pdf': missing('not-found') }, true).cards).toEqual(['明细.csv', report])
    expect(chooseFileCards(files, { '说明.pdf': ok('C:\\Projects\\说明.pdf') }, true).cards).toEqual(['明细.csv', report, '说明.pdf'])
    // Without a connection nobody can tell, and hiding the name would look like a lost file.
    expect(chooseFileCards(files, {}, false).cards).toEqual(['明细.csv', report, '说明.pdf'])
  })

  it('shows two spellings of one file once', () => {
    const files = named(`${report}\n\n\`表格结果/月度 报告.xlsx\``)
    expect(chooseFileCards(files, { [report]: ok(report), '表格结果/月度 报告.xlsx': ok(report) }, true)).toEqual({ cards: [report], rest: [] })
  })

  it('keeps source files and everything after six cards in the quiet list', () => {
    const files = named('[代码](src/app.ts) ' + Array.from({ length: 8 }, (_, index) => `[${index}](out/${index}.xlsx)`).join(' '))
    expect(chooseFileCards(files, {}, true)).toEqual({
      cards: [0, 1, 2, 3, 4, 5].map(index => `out/${index}.xlsx`), rest: ['out/6.xlsx', 'out/7.xlsx', 'src/app.ts'],
    })
  })

  it('tells a missing file from one that is not allowed', () => {
    expect(fileProblem(missing('not-found'))).toBe('missing')
    expect(fileProblem(missing('outside-root'))).toBe('outside')
    expect([undefined, missing(), missing('io'), ok(report)].map(fileProblem)).toEqual([undefined, undefined, undefined, undefined])
  })
})
