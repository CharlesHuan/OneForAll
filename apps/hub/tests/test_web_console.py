"""Run the parts of the web console that show foreign text and protect secrets, without a browser."""
import json
from pathlib import Path
import shutil
import subprocess
import unittest


WEB = Path(__file__).resolve().parents[1] / "eva_hub" / "web"

# Just enough of a page to see which elements are built. Text can only arrive as text.
NODES = r"""
const assert = require('node:assert/strict');
class Node {
  constructor(tag) { this.tag = tag; this.kids = []; this.dataset = {} }
  append(...items) { for (const item of items) this.kids.push(...(item?.tag === '#' ? item.kids : [item])) }
  set textContent(text) { this.kids = [String(text)] }
  get size() { return this.kids.reduce((sum, kid) => sum + (kid.size || 1), 1) }
  get html() {
    const safe = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const attrs = Object.entries({href: this.href, rel: this.rel, start: this.start, colspan: this.colSpan, label: this.dataset.label})
      .filter(([, value]) => value).map(([name, value]) => ` ${name}="${value}"`).join('');
    const body = this.kids.map(kid => typeof kid === 'string' ? safe(kid) : kid.html).join('');
    return this.tag === '#' ? body : `<${this.tag}${attrs}>${body}</${this.tag}>`;
  }
}
"""


@unittest.skipUnless(shutil.which("node"), "requires Node.js")
class WebConsoleTests(unittest.TestCase):
    def run_node(self, script):
        subprocess.run(["node", "-"], input=script, encoding="utf-8", check=True, timeout=30)

    def show(self, checks):
        page = "const document = {createElement: tag => new Node(tag), createDocumentFragment: () => new Node('#')};\n"
        self.run_node(NODES + page + (WEB / "markdown.js").read_text("utf-8")
                      + "\nconst show = text => renderMarkdown(text).html;\n" + checks)

    def test_markdown_shows_the_usual_blocks(self):
        cases = {
            "## 原因\n\n**重点：**后文 *斜体* ~~删~~ `a|b`": "<h4>原因</h4><p><strong>重点：</strong>后文 <em>斜体</em> <del>删</del> <code>a|b</code></p>",
            "1. 一\n   - 子项\n2. 二": '<ol start="1"><li>一<ul><li>子项</li></ul></li><li>二</li></ol>',
            "- [x] 完成\n- [ ] 没做": "<ul><li>☑ 完成</li><li>☐ 没做</li></ul>",
            "```ts\nconst x = 1 < 2\n\n# 注释\n```\n后": '<pre label="ts"><code>const x = 1 &lt; 2\n\n# 注释</code></pre><p>后</p>',
            "| 方案 | 耗时 |\n|---|---:|\n| `a|b` | 90 ms |": "<div><table><thead><tr><th>方案</th><th>耗时</th></tr></thead>"
                                                            "<tbody><tr><td><code>a|b</code></td><td>90 ms</td></tr></tbody></table></div>",
            "> 引用\n\n---\n第一行\n第二行": "<blockquote><p>引用</p></blockquote><hr></hr><p>第一行<br></br>第二行</p>",
            "snake_case_name 2*3*4 \\*星号\\*": "<p>snake_case_name 2*3*4 *星号*</p>",
        }
        self.show("for (const [text, html] of " + json.dumps(list(cases.items())) + ") assert.equal(show(text), html);")

    def test_markdown_loses_no_text(self):
        cases = {
            "| 命令 | 说明 |\n|---|---|\n| ps | grep node | 进程 |\n| x |":
                "<div><table><thead><tr><th>命令</th><th>说明</th></tr></thead><tbody><tr><td>ps</td><td>grep node | 进程</td></tr>"
                '<tr><td>x</td><td colspan="1"></td></tr></tbody></table></div>',
            "```src/app/server.ts:120\nx\n```": '<pre label="src/app/server.ts:120"><code>x</code></pre>',
            "C:\\Users\\me\\.eva-hub 和 \\\\server\\_share\\*": "<p>C:\\Users\\me\\.eva-hub 和 \\\\server\\_share\\*</p>",
            ".\\.venv\\Scripts 与 ~\\.ssh": "<p>.\\.venv\\Scripts 与 ~\\.ssh</p>",
            "1\\. 不是列表": "<p>1. 不是列表</p>",
        }
        self.show("for (const [text, html] of " + json.dumps(list(cases.items())) + ") assert.equal(show(text), html);")

    def test_markdown_never_builds_foreign_elements(self):
        self.show(r"""
assert.equal(show('<img src=x onerror=alert(1)><script>x</script>'),
  '<p>&lt;img src=x onerror=alert(1)>&lt;script>x&lt;/script></p>');
const link = (url, text) => `<a href="${url}" rel="noopener noreferrer">${text}</a>`;
assert.equal(show('[ok](https://example.org/a_(b)) 见 https://example.org/c。'),
  '<p>' + link('https://example.org/a_(b)', 'ok') + ' 见 ' + link('https://example.org/c', 'https://example.org/c') + '。</p>');
assert.equal(show('![图](https://example.org/p.png)'), '<p>' + link('https://example.org/p.png', '图片：图') + '</p>');
assert.equal(show('[a](https://example.org/a\\_b) https://example.org/a\\_b'),
  '<p>' + link('https://example.org/a_b', 'a') + ' ' + link('https://example.org/a_b', 'https://example.org/a_b') + '</p>');
assert.equal(show('[https://example.org](https://example.net/)'), '<p>' + link('https://example.net/', 'https://example.org') + '</p>');
assert.equal(show('见https://example.org/page查看'), '<p>见' + link('https://example.org/page', 'https://example.org/page') + '查看</p>');
for (const url of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', '//example.org', '/api/logout', 'src/a.ts:12']) {
  assert.equal(show(`[a](${url})`), '<p><span>a</span></p>', url);
}
""")

    def test_markdown_stays_fast_with_long_hostile_text(self):
        self.show(r"""
for (const text of ['**a '.repeat(50000), '['.repeat(200000), '[a](b '.repeat(33000), '>'.repeat(200000), 'a|b\n'.repeat(50000),
  '- a\n\n'.repeat(40000), Array.from({length: 600}, (_, n) => '`'.repeat(n + 1)).join(' '), '**a *b __c ~~d '.repeat(13000),
  '[]'.repeat(100000) + '](', '~'.repeat(199998) + '`', '` ' + 'x'.repeat(199997) + '`', '![a]('.repeat(40000),
  'a|'.repeat(2000) + '\n' + '-|'.repeat(2000) + '\n' + '|\n'.repeat(96000), 'a|'.repeat(50) + '\n' + '-|'.repeat(50) + '\n' + '|\n'.repeat(99800)]) {
  assert.ok(show(text).length >= text.length / 4, text.slice(0, 12));
  assert.ok(renderMarkdown(text).size <= text.length * 2.5, text.slice(0, 12));
}
assert.ok(!show('a|'.repeat(51) + '\n' + '-|'.repeat(51)).includes('<table>'), 'a browser needs long for very wide tables');
""")

    def test_dialogs_and_secrets(self):
        js = (WEB / "app.js").read_text("utf-8")
        parts = js[js.index("const topDialog ="):js.index("async function api(")] + js[js.index("function askConfirm("):js.index("/* ==================== Bootstrap")]
        harness = r"""
const assert = require('node:assert/strict');
const listeners = {}, nodes = new Map(), order = [];
const listen = target => (type, run) => { (target[type] ||= []).push(run) };
function $(id) {
  if (!nodes.has(id)) {
    const own = {}, form = {elements: [{value: ''}], closest: () => nodes.get(id)};
    nodes.set(id, {id, own, form, open: false, hidden: true, addEventListener: listen(own), focus() {}, reset() {}, cleaned: 0,
      querySelector: part => part === 'form' ? form : {replaceChildren() {}},
      contains: () => false, append() {}, click() { return this.onclick() },
      showModal() { this.open = true; order.push(this) },
      close() {
        this.open = false;
        order.splice(order.indexOf(this), 1);
        const event = {target: this, stopPropagation() { this.stopped = true }};
        listeners.close.forEach(run => run(event));
        if (!event.stopped) this.cleaned++;
      }});
  }
  return nodes.get(id);
}
const document = {body: $('body'), addEventListener: listen(listeners),
  querySelectorAll: what => what === 'dialog form' ? ['dlg-vault', 'dlg-provision'].map(id => $(id).form) : [...order]};
const nodeJobs = new Map(), clearVaultDetail = () => {}, setTimeout = () => 1, clearTimeout = () => {};
const switchTab = () => {}, pendingHubUpdate = () => false;
let now = 1000;
const Date = {now: () => now};
const state = {tokenSaved: true};
const escape = () => { const event = {key: 'Escape', preventDefault() { this.stopped = true }}; listeners.keydown.forEach(run => run(event)); return event.stopped };
"""
        checks = r"""
const form = $('dlg-vault'), question = $('dlg-confirm');
openForm(form);
assert.ok(!escape(), 'an untouched form closes');
form.form.elements[0].value = 'typed';
assert.ok(escape());
assert.deepEqual([form.open, question.open], [true, true]);
assert.ok(escape(), 'Escape answers only the question');
assert.deepEqual([form.open, question.open], [true, false]);
const cancel = {target: form, preventDefault() { this.stopped = true }};
form.own.cancel[0](cancel);
assert.ok(cancel.stopped && question.open);

enterAuthScreen('login', 'expired');
assert.deepEqual([order.length, form.cleaned], [0, 0], 'the form waits without losing its content');
enterWorkspace();
assert.deepEqual(order, [form]);
form.close();
assert.equal(form.cleaned, 1, 'closing it later cleans up as usual');
openForm(form);
enterAuthScreen('login', 'expired');
enterWorkspace();
assert.deepEqual([order.length, form.cleaned], [0, 2], 'an untouched form does not come back');
closeQuestions.set(form, () => []);
openForm(form);
assert.ok(escape() && form.open && !question.open, 'no way out while an answer is awaited');
form.close();

let hidden = 0;
state.vaultHide = () => { hidden++ };
state.vaultHideAt = now + REVEAL_MS;
listeners.visibilitychange[0]();
assert.equal(hidden, 0);
now += REVEAL_MS;
listeners.visibilitychange[0]();
listeners.visibilitychange[0]();
assert.equal(hidden, 1, 'an overdue secret goes as soon as the page is looked at');

state.vaultHide = () => { hidden++ };
state.tokenSaved = false;
$('dlg-provision').showModal();
enterAuthScreen('login', 'expired');
assert.equal(hidden, 2, 'no secret behind the sign-in page');
assert.deepEqual(order.map(dialog => dialog.id), ['dlg-provision'], 'an unsaved token stays');
enterWorkspace();
state.tokenSaved = true;
enterAuthScreen('login');
assert.deepEqual(order, []);
"""
        self.run_node(harness + parts + checks)

    def test_long_lists_come_in_pages(self):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(r"""
const assert = require('node:assert/strict');
const LIST_PAGE = 2, document = {}, asked = [];
let entries = ['a', 'b', 'c', 'd', 'e'];
const el = () => ({});
const api = async (path, {limit, offset}) => {
  asked.push(offset);
  return {total: entries.length, items: entries.slice(offset, offset + limit).map(id => ({id}))};
};
""" + js[js.index("function showMore("):js.index("let vaultLoadSeq")] + r"""
(async () => {
  const load = async (shown, more) => {
    asked.length = 0;
    const {items} = await loadPages(shown, more, '/list', {});
    return [items.map(item => item.id).join(''), asked.join()];
  };
  const shown = ids => [...ids].map(id => ({id}));
  assert.deepEqual(await load([], false), ['ab', '0']);
  assert.deepEqual(await load(shown('ab'), true), ['abcd', '2'], 'only the next page is read');
  assert.deepEqual(await load(shown('abcd'), false), ['abcd', '0,2'], 'a refresh keeps the pages that are open');
  entries = ['new', ...entries];
  assert.deepEqual(await load(shown('ab'), true), ['abc', '2'], 'nothing is shown twice');

  let button;
  const box = {contains: () => false, replaceChildren(text, node) { button = node }};
  showMore(box, 2, 5, async () => assert.ok(button.disabled));
  await button.onclick();
  assert.ok(!box.hidden && !button.disabled, 'another try is possible after an error');
})().catch(error => { console.error(error); process.exitCode = 1 });
""")


if __name__ == "__main__":
    unittest.main()
