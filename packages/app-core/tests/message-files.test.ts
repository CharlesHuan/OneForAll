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
import { fileHref, fileKey, isFullPath, localFilePath, mentionedFile } from '../src/ui/local-files'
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

  // Web addresses put a slash before the drive, and agents copy that.
  it.each([
    '[下载 Excel](/C:/Projects/表格结果/季度 统计.xlsx)', '[下载 Excel](/C:/Projects/表格结果/季度%20统计.xlsx)', '[下载 Excel](</C:/Projects/表格结果/季度 统计.xlsx>)',
    '[下载 Excel](file:/C:/Projects/表格结果/季度 统计.xlsx)', '[下载 Excel](file:/C:/Projects/表格结果/季度%20统计.xlsx)',
    '[下载 Excel](file://C:/Projects/表格结果/季度 统计.xlsx)', '[下载 Excel](file:///C%3A/Projects/表格结果/季度%20统计.xlsx)',
    '`/C:/Projects/表格结果/季度 统计.xlsx`', '- /C:/Projects/表格结果/季度 统计.xlsx', '已保存到 /C:/Projects/表格结果/季度 统计.xlsx。',
    '已保存到/C:/Projects/表格结果/季度 统计.xlsx里', '见 file:/C:/Projects/表格结果/季度 统计.xlsx', '```\n/C:/Projects/表格结果/季度 统计.xlsx\n```',
  ])('finds the drive in %s', text => { expect(filesIn(text)).toEqual(['C:/Projects/表格结果/季度 统计.xlsx']) })

  describe('with a hyphen behind a blank', () => {
    it.each([
      'C:\\工作区\\月报 -final.xlsx', 'C:/工作区/月报 -final.xlsx', '/Users/me/工作区/月报 -final.xlsx', 'C:\\工作区\\月报 -v2 最终.xlsx', 'C:\\Work\\Report -final (1).xlsx',
      'C:\\Work\\Report -final - Copy.xlsx', 'C:\\Work\\Sales Report -final v2.xlsx', 'C:\\Work\\Report --draft.docx', 'C:\\My Work -old\\Report 1.xlsx', 'C:\\work\\report -final (1).xlsx', 'report -final - copy.xlsx',
      '月报 -final.xlsx', '表格/月报 -final.xlsx', '月报 -final - 副本.xlsx', '月报  -final.xlsx', 'Report -final v2.xlsx', 'Report -v2.pdf',
    ])('%s is the name of a file', path => {
      const wanted = { path: fileKey(path) }
      for (const text of [`\`${path}\``, `- ${path}`, `[下载](${path})`, `[下载](<${path}>)`, `[下载](${path.replaceAll(' ', '%20')})`, `文件：“${path}”`]) {
        expect(filesIn(text).map(found => ({ path: fileKey(found) })), text).toEqual([wanted])
      }
      if (isFullPath(path)) expect(filesIn(`已保存到 ${path}，请查收。`)).toEqual([path])
    })

    it.each([
      'python make.py -o out.xlsx', 'C:\\Python\\python.exe make.py out.xlsx', 'C:\\Tools\\export.exe -final.xlsx', 'C:\\工具\\make.bat -final.xlsx', './导出.sh -final.xlsx',
      'pandoc in.md -o 报告.docx', 'pandoc 说明.md -o 报告.docx', 'C:\\Tools\\pandoc 说明.md -o 报告.docx', 'C:\\Python\\python.exe 生成.py 报告.xlsx',
      'tar -czf 备份.tar.gz', '7z a -tzip 结果.zip', 'soffice --headless --convert-to pdf 报告.docx', 'magick 图.svg -density 300 图.png', 'ffmpeg -i 输入.mp4 输出.mp3',
      'Compress-Archive -Path out -DestinationPath 结果.zip', 'tool --output=报告.xlsx', 'copy a.xlsx b.xlsx', 'cmd /c copy a.xlsx b.xlsx', 'node build.js out.zip', 'npx tsx make.ts out.xlsx',
    ])('%s runs something', command => {
      for (const text of [`\`${command}\``, `- ${command}`, `\`\`\`\n${command}\n\`\`\``]) expect(filesIn(text), text).toEqual([])
    })

    it('tells a command between other words from the files it is about', () => {
      for (const text of ['运行 C:\\Tools\\pandoc in.md -o out.docx 即可', '运行 C:\\Python\\python.exe make.py out.xlsx 即可', '[运行](python make.py -o out.xlsx)',
        '[运行](C:\\Python\\python.exe make.py out.xlsx)', '`/usr/bin/pandoc in.md -o /tmp/报告.docx`', '执行 C:\\dist\\setup.exe /S', '执行 C:\\dist\\setup.exe --silent']) expect(filesIn(text), text).toEqual([])
      expect(filesIn('运行 C:\\Python\\python.exe make.py -o C:\\out\\月报 -final.xlsx')).toEqual(['C:\\out\\月报 -final.xlsx'])
      expect(filesIn('已生成 C:\\dist\\setup.exe 和 C:\\dist\\说明.pdf，运行 C:\\dist\\setup.exe 即可安装 v1.2')).toEqual(['C:\\dist\\setup.exe', 'C:\\dist\\说明.pdf'])
      expect(filesIn('C:\\app\\make.py - 主程序\n\nC:\\app\\a.py C:\\app\\b.py')).toEqual(['C:\\app\\make.py', 'C:\\app\\a.py', 'C:\\app\\b.py'])
      expect(filesIn('`Node.js 入门.pdf` [入门](C:\\docs\\Node.js 入门.pdf)')).toEqual(['Node.js 入门.pdf', 'C:\\docs\\Node.js 入门.pdf'])
      // Nobody links to a full path to say how something is run.
      expect(filesIn('[下载](C:\\work\\sales report -final v2.xlsx)')).toEqual(['C:\\work\\sales report -final v2.xlsx'])
    })
  })

  // `#` starts a place in a file only behind its complete name, and `%23` never does.
  it.each([
    ['[下载](C:/Projects/财务/预算#2.xlsx)', 'C:/Projects/财务/预算#2.xlsx'],
    ['[下载](C:/Projects/财务/预算%232.xlsx)', 'C:/Projects/财务/预算#2.xlsx'],
    ['[下载](C:/Projects/财务/预算 #2.xlsx)', 'C:/Projects/财务/预算 #2.xlsx'],
    ['[下载](C:/Projects/财务/预算%20%232.xlsx)', 'C:/Projects/财务/预算 #2.xlsx'],
    ['[下载](C:\\Projects\\财务\\预算#2.xlsx)', 'C:\\Projects\\财务\\预算#2.xlsx'],
    ['[下载](/C:/Projects/财务/预算 #2.xlsx)', 'C:/Projects/财务/预算 #2.xlsx'],
    ['[下载](file:///C:/Projects/财务/预算%232.xlsx)', 'C:/Projects/财务/预算#2.xlsx'],
    ['`C:\\Projects\\财务\\预算#2.xlsx`', 'C:\\Projects\\财务\\预算#2.xlsx'],
    ['已保存到 C:\\Projects\\财务\\预算#2.xlsx。', 'C:\\Projects\\财务\\预算#2.xlsx'],
    ['[下载](预算#2.xlsx)', '预算#2.xlsx'], ['[下载](./#2.xlsx)', '#2.xlsx'], ['`预算 #2.xlsx`', '预算 #2.xlsx'],
    ['[下载](v1.2#3.xlsx)', 'v1.2#3.xlsx'], ['[下载](C:/a/report.final#2.xlsx)', 'C:/a/report.final#2.xlsx'],
    ['[笔记](C#笔记.md)', 'C#笔记.md'], ['[笔记](笔记 #2.txt#L3)', '笔记 #2.txt'], ['[代码](C:/code/C#/Program.cs)', 'C:/code/C#/Program.cs'], ['[代码](C:/code/C#/Program.cs#L12)', 'C:/code/C#/Program.cs'], ['[代码](C:/my code/C#/Program.cs:12)', 'C:/my code/C#/Program.cs'],
    ['[表](C:/Projects/财务/预算.xlsx#Sheet1)', 'C:/Projects/财务/预算.xlsx'], ['[表](C:/a b/预算.xlsx#Sheet1!A1)', 'C:/a b/预算.xlsx'], ['[表](C:/a/预算#2.xlsx#Sheet1)', 'C:/a/预算#2.xlsx'],
    ['[第三行](C:/a/预算#2.csv#L3)', 'C:/a/预算#2.csv'], ['[第三行](C:/a b/预算#2.csv#L3-L5)', 'C:/a b/预算#2.csv'], ['[第三行](C:/a/预算#2.csv:12)', 'C:/a/预算#2.csv'],
    ['[a.ts](/home/me/app/a.ts#L12)', '/home/me/app/a.ts'], ['[a.ts](src/a.ts#L12-L20)', 'src/a.ts'], ['[说明](README.md#安装)', 'README.md'],
    ['[说明](docs/a.md#section-1.2)', 'docs/a.md'], ['[说明](使用 说明.md#第 1 节)', '使用 说明.md'], ['[构建](Makefile#L3)', 'Makefile'], ['[表](workspace:财务/预算%232.xlsx#L3)', '财务/预算#2.xlsx'],
  ])('%s leads to %s', (text, path) => { expect(filesIn(text)).toEqual([path]) })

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
    ['addresses without scheme', '[月报](www.example.com/月报.xlsx) [月报](www.example.com/季度 月报.xlsx) `www.example.com/月报.xlsx`'],
    ['the path inside an address', 'https://example.com/表格/Users/me/报告.xlsx 与 oss://桶/Users/me/报告.xlsx 与 https://example.com/?f=/C:/a/报告.xlsx'],
    ['a place on this page', '[跳转](#报告.xlsx) [跳转](/#/docs/报告.xlsx)'],
  ])('leaves %s alone', (_name, text) => { expect(filesIn(text)).toEqual([]) })

  it('finds a file behind an address', () => {
    for (const address of ['https://example.com/C:/x.xlsx', 'oss://桶/Users/me/x.xlsx']) expect(filesIn(`见 ${address} 与 ${address} ，文件在 ${report} 里`)).toEqual([report])
  })

  it('keeps a relative path in one piece', () => {
    expect(filesIn('数据/data/报告.xlsx')).toEqual(['数据/data/报告.xlsx'])
  })

  it('stays quick with hostile text', () => {
    const started = Date.now()
    for (const text of ['/Users/'.repeat(9_000), 'C:\\'.repeat(20_000), 'a/'.repeat(30_000), `报告.xlsx${' '.repeat(30_000)}.xlsx`,
      '[a]('.repeat(8_000), `${'“'.repeat(30_000)}.xlsx`, `${'a.xlsx '.repeat(9_000)}`, 'https://a/Users/a.xlsx '.repeat(3_000), `://${'/C:/'.repeat(15_000)}`,
      `[a](C:/${'#'.repeat(900)})`.repeat(60), `[a](C:/a b${'.md#'.repeat(200)})`.repeat(60), `\`a${' -a'.repeat(300)}.xlsx\` `.repeat(60), `\`a${' '.repeat(900)}-a.xlsx\` `.repeat(60),
      `\`${'A.b '.repeat(200)}-c d.xlsx\` `.repeat(60)]) filesIn(text)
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
    for (const href of ['workspace:/etc/passwd', 'workspace:/C:/a.xlsx', 'workspace:C:/a.xlsx']) expect(markdownFilePath(href)).toBeUndefined()
    expect(markdownFilePath('/C:/a/b.xlsx')).toBe('C:/a/b.xlsx')
    expect(markdownFilePath('file://server/share/a.xlsx')).toBeUndefined()
  })

  it('opens the same file that the card below the message saves', () => {
    for (const [href, path, place] of <[string, string, number?][]>[
      ['C:/Projects/财务/预算#2.xlsx', 'C:/Projects/财务/预算#2.xlsx'], ['C:/Projects/财务/预算%232.xlsx', 'C:/Projects/财务/预算#2.xlsx'], ['/C:/Projects/季度%20统计.xlsx', 'C:/Projects/季度 统计.xlsx'],
      ['C:/a/预算#2.csv#L3', 'C:/a/预算#2.csv', 3], ['C:/code/C#/Program.cs#L12', 'C:/code/C#/Program.cs', 12], ['README.md#安装', 'README.md'],
    ]) {
      const link = classifyMarkdownLink(href, '下载')
      expect(link).toMatchObject({ kind: 'workspace', isBlocked: false, filePath: path })
      // What a tap hands on.
      expect(markdownFilePath(link.safeHref!)).toBe(path)
      expect(parseDshFileLink(href)).toEqual({ path, ...(place && { line: place }) })
    }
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
    expect(chooseFileCards(files, { [report]: ok(report), '表格结果/月度 报告.xlsx': ok(report) }, true)).toMatchObject({ cards: [report], rest: [] })
  })

  it('keeps source files and everything after six cards in the quiet list', () => {
    const files = named('[代码](src/app.ts) ' + Array.from({ length: 8 }, (_, index) => `[${index}](out/${index}.xlsx)`).join(' '))
    const cards = [0, 1, 2, 3, 4, 5].map(index => `out/${index}.xlsx`)
    const rest = ['out/6.xlsx', 'out/7.xlsx', 'src/app.ts']
    expect(chooseFileCards(files, {}, true)).toEqual({ cards, rest, wanted: cards })
    // In the open list documents show their size as well. Nobody needs that of source files.
    expect(chooseFileCards(files, {}, true, 20)).toEqual({ cards, rest, wanted: [...cards, 'out/6.xlsx', 'out/7.xlsx'] })
  })

  // Every file stands in a paragraph of its own, so a limit for one paragraph does not help.
  describe.each([
    ['full paths', (index: number) => `C:\\Projects\\表格结果\\报告 ${index}.xlsx`, true],
    ['links', (index: number) => `[报告 ${index}](out/报告%20${index}.xlsx)`, true],
    ['mere names', (index: number) => `报告 ${index}.xlsx`, false],
    ['relative paths', (index: number) => `见 out/报告${index}.xlsx 。`, false],
  ])('in 300 paragraphs with %s', (_kind, words, certain) => {
    const files = named(Array.from({ length: 300 }, (_, index) => words(index)).join('\n\n'))
    /** What is looked up until nothing is left to know. */
    const lookUp = (answer: (path: string) => StatLookupOutcome, listed = 0) => {
      const states: Record<string, StatLookupOutcome> = {}
      for (;;) {
        const chosen = chooseFileCards(files, states, true, listed)
        const next = chosen.wanted.filter(path => states[path] === undefined)
        if (next.length === 0) return { ...chosen, asked: Object.keys(states) }
        for (const path of next) states[path] = answer(path)
      }
    }

    it('asks for the six cards and nothing else', () => {
      expect(files).toHaveLength(300)
      const { cards, rest, asked } = lookUp(ok)
      expect(cards).toEqual(files.slice(0, 6).map(file => file.path))
      expect(asked).toEqual(cards)
      expect([...cards, ...rest].sort()).toEqual(files.map(file => file.path).sort())
    })

    it('stops asking when nothing is there', () => {
      const { cards, rest, asked } = lookUp(() => missing('not-found'))
      expect(asked).toEqual(files.slice(0, certain ? 6 : 12).map(file => file.path))
      expect(cards).toEqual(certain ? asked : [])
      expect(rest).toEqual(files.slice(asked.length).map(file => file.path))
    })

    it('asks for more only as far as the list is open', () => {
      const { asked, rest } = lookUp(ok, 20)
      expect(asked).toEqual(files.slice(0, 26).map(file => file.path))
      expect(rest).toHaveLength(294)
      expect(lookUp(ok, 40).asked).toHaveLength(46)
    })
  })

  it('gives the first places to full paths, wherever they stand', () => {
    const names = Array.from({ length: 40 }, (_, index) => `\`报告 ${index}.xlsx\``).join('\n\n')
    const { cards, wanted } = chooseFileCards(named(`${names}\n\n${report}\n\n[明细](明细.csv)`), {}, true)
    expect(cards).toEqual([report, '明细.csv'])
    expect(wanted).toEqual([report, '明细.csv', ...[0, 1, 2, 3].map(index => `报告 ${index}.xlsx`)].sort((a, b) => wanted.indexOf(a) - wanted.indexOf(b)))
    expect(wanted).toHaveLength(6)
  })

  it('tells a missing file from one that is not allowed', () => {
    expect(fileProblem(missing('not-found'))).toBe('missing')
    expect(fileProblem(missing('outside-root'))).toBe('outside')
    expect([undefined, missing(), missing('io'), ok(report)].map(fileProblem)).toEqual([undefined, undefined, undefined, undefined])
  })
})
