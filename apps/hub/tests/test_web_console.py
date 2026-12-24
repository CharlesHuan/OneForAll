"""Run the parts of the web console that show foreign text and protect secrets, without a browser."""
from fnmatch import fnmatchcase
import json
from pathlib import Path, PurePosixPath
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


# Dialogs of the console with a clock and timers that only move when a test wants it.
DIALOGS = r"""
const assert = require('node:assert/strict');
const listeners = {}, nodes = new Map(), order = [], timers = [];
const listen = target => (type, run) => { (target[type] ||= []).push(run) };
class Event { constructor(type) { this.type = type } preventDefault() { this.stopped = true } stopPropagation() { this.stopped = true } }
const DIALOG_FIELDS = {'dlg-vault': ['vf-name', 'vf-secret-pw', 'vf-passcode'], 'dlg-provision': ['prov-name', 'prov-token-out', 'prov-cfg-out']};
function $(id) {
  if (!nodes.has(id)) {
    const own = {}, form = {elements: [], closest: () => nodes.get(id)};
    nodes.set(id, {id, own, form, open: false, hidden: true, value: '', textContent: '', addEventListener: listen(own), reset() {}, cleaned: 0,
      querySelector: part => part === 'form' ? form : {replaceChildren() {}},
      querySelectorAll: () => form.elements,
      contains: () => false, append() {}, click() { return this.onclick() },
      focus() {}, select() { this.selectionStart = 0; this.selectionEnd = this.value.length },
      showModal() { this.open = true; order.push(this) },
      close() { if (this.open) { this.open = false; order.splice(order.indexOf(this), 1); this.dispatchEvent(new Event('close')) } },
      dispatchEvent(event) {
        event.target = this;
        listeners.close.forEach(run => run(event));
        if (!event.stopped) { this.cleaned++; this.onclose?.() }
      }});
    form.elements.push(...(DIALOG_FIELDS[id] || []).map($));
  }
  return nodes.get(id);
}
const document = {body: $('body'), addEventListener: listen(listeners),
  querySelectorAll: what => what === 'dialog form' ? Object.keys(DIALOG_FIELDS).map(id => $(id).form) : [...order]};
const nodeJobs = new Map(), clearVaultDetail = () => {}, setTimeout = (run, ms) => timers.push({run, ms}), clearTimeout = () => {};
const switchTab = () => {}, pendingHubUpdate = () => false;
let now = 1000;
const Date = {now: () => now};
const state = {tokenSaved: true, tokenPending: false};
const escape = () => { const event = new Event(''); event.key = 'Escape'; listeners.keydown.forEach(run => run(event)); return event.stopped };
"""


def dialog_code(js):
    return (js[js.index("const topDialog ="):js.index("async function api(")]
            + js[js.index("function askConfirm("):js.index("/* ==================== Bootstrap")])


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
        self.run_node(DIALOGS + dialog_code(js) + r"""
const form = $('dlg-vault'), question = $('dlg-confirm');
openForm(form);
assert.ok(!escape(), 'an untouched form closes');
$('vf-name').value = 'typed';
assert.ok(escape());
assert.deepEqual([form.open, question.open], [true, true]);
assert.ok(escape(), 'Escape answers only the question');
assert.deepEqual([form.open, question.open], [true, false]);
const cancel = new Event('cancel');
cancel.target = form;
form.own.cancel[0](cancel);
assert.ok(cancel.stopped && question.open);
question.close();
closeQuestions.set(form, () => []);
assert.ok(escape() && form.open && !question.open, 'no way out while an answer is awaited');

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
enterAuthScreen('login', 'expired');
assert.equal(hidden, 2, 'no secret behind the sign-in page');
""")

    def test_an_expired_session_keeps_forms_out_of_the_page(self):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(DIALOGS + dialog_code(js) + r"""
const form = $('dlg-vault'), name = $('vf-name'), password = $('vf-secret-pw'), passcode = $('vf-passcode');
const expire = () => enterAuthScreen('login', 'expired.');
const type = () => { openForm(form); name.value = 'typed'; password.value = 'secret'; passcode.value = 'admin' };
const page = () => [order.length, name.value, password.value, passcode.value].join();
type();
expire();
assert.equal(page(), '0,,,', 'nothing typed stays in the page');
assert.equal(form.cleaned, 0, 'and nothing is lost');
expire();
assert.match($('login-error').textContent, /^expired\..*10 分钟/, 'the page says so, also after a second answer');
enterWorkspace();
assert.equal(page(), '1,typed,secret,', 'all but the passcode comes back');
form.close();
assert.equal(form.cleaned, 1, 'closing it later cleans up as usual');

name.value = password.value = '';
type();
expire();
assert.equal(timers.at(-1).ms, HOLD_MS);
timers.at(-1).run();
assert.equal(form.cleaned, 2, 'it is cleaned up when the time is over');
assert.match($('login-error').textContent, /已经清除/);
enterWorkspace();
assert.equal(page(), '0,,,');

type();
expire();
now += HOLD_MS;
enterWorkspace();
assert.equal(page(), '0,,,', 'the timer of a sleeping computer is late');
assert.equal(form.cleaned, 3);

openForm(form);
expire();
assert.equal($('login-error').textContent, 'expired.');
enterWorkspace();
assert.deepEqual([order.length, form.cleaned], [0, 4], 'an untouched form does not come back');
type();
enterAuthScreen('login');
enterWorkspace();
assert.deepEqual([order.length, form.cleaned], [0, 5], 'nor does anything after signing out');
""")

    def test_a_new_token_is_neither_shown_nor_lost(self):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(DIALOGS + dialog_code(js) + r"""
let answer, copied = true;
const api = () => new Promise(resolve => { answer = () => resolve({token: 'eva_token'}) });
const provMatrix = {getChecked: () => ({})}, preferredMcp = () => 'url', copyText = async () => copied;
const loadDevices = () => {}, loadOverview = () => {};
""" + js[js.index("const tokenQuestion ="):js.index("const REMOTE_STATES = {")] + r"""
const dialog = $('dlg-provision'), token = $('prov-token-out'), config = $('prov-cfg-out');
const create = () => { $('prov-input-area').hidden = false; $('prov-result-area').hidden = true; openForm(dialog); $('prov-name').value = 'PC'; return $('provision-form').own.submit[0](new Event('submit')) };
const expire = () => enterAuthScreen('login', 'expired');
const copy = (target, from, to) => { Object.assign(target, {selectionStart: from, selectionEnd: to}); $('prov-result-area').own.copy[0]({target}); return state.tokenSaved };
(async () => {
  let created = create();
  answer(); await created;
  expire();
  assert.deepEqual([dialog.open, token.value, config.value], [false, '', ''], 'not on the sign-in page');
  enterWorkspace();
  assert.ok(dialog.open && token.value === 'eva_token' && config.value.includes('eva_token'), 'but after signing in');

  for (const [target, from, to] of [[token, 0, 4], [token, 1, 9], [config, 0, 40], [{}, 0, 0]]) assert.equal(copy(target, from, to), false, 'only a part was copied');
  $('prov-done').onclick();
  assert.ok($('dlg-confirm').open && dialog.open, 'so closing asks');
  $('dlg-confirm').close();
  copied = false;
  await $('prov-copy-token').onclick();
  assert.equal(state.tokenSaved, false);
  assert.equal(copy(token, token.selectionStart, token.selectionEnd), true, 'without access to the clipboard all of it is selected');
  $('prov-done').onclick();
  assert.deepEqual([dialog.open, token.value, config.value], [false, '', '']);

  created = create();
  expire();
  answer(); await created;
  assert.deepEqual([dialog.open, token.value, config.value], [false, '', ''], 'an answer after the end of the session');
  timers.at(-1).run();
  assert.match($('login-error').textContent, /撤销刚创建的设备/);
  enterWorkspace();
  assert.deepEqual([order.length, token.value, state.tokenSaved], [0, '', true]);
})().catch(error => { console.error(error); process.exitCode = 1 });
""")

    def test_a_late_answer_takes_nobody_back(self):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(r"""
const assert = require('node:assert/strict');
const nodes = new Map(), waiting = [], errors = [];
const $ = id => {
  if (!nodes.has(id)) {
    const classes = new Set();
    nodes.set(id, {hidden: true, classList: {add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c)},
      getClientRects: () => [], replaceChildren() {}, append() {}, querySelector: () => null});
  }
  return nodes.get(id);
};
const window = {scrollTo() {}, scrollY: 0}, el = () => ({append() {}}), fmtTime = String;
const COMP_META = {full: {}}, SOURCE_NAMES = {}, UUID_RE = /x/;
const state = {chatSelectedKey: '', chatDetail: null, chatTree: null, chatLoadedMsgs: []};
const api = (path, body) => new Promise((done, fail) => waiting.push({key: body.chat_key, from: body.start_seq, done, fail}));
const showToast = () => {}, showError = error => errors.push(error);
const renderSummaryPane = showToast, renderMessagesPane = showToast, switchReaderTab = showToast;
let chatOpenSeq = 0;
""" + js[js.index("const listScroll = {}"):js.index("function pruneLocalChatTree(")]
            + js[js.index("async function openChatReader("):js.index("/* What people typed")]
            + js[js.index("$('btn-load-more-msgs').onclick"):js.index("function handoffPrompt(")] + r"""
const settle = () => new Promise(resolve => setImmediate(resolve));
const answer = async (request, synced_at = 1) => { request.done({chat_key: request.key, title: request.key, completeness: 'full', synced_at, messages: [], pagination: {next_seq: 61}}); await settle() };
const more = () => { $('btn-load-more-msgs').onclick(); return waiting.pop() };
const open = key => { openChatReader(key); return waiting.pop() };
const shown = () => [state.chatDetail?.chat_key, state.chatSelectedKey, waiting.length].join();
(async () => {
  await answer(open('a'));
  await answer(more());
  assert.equal(shown(), 'a,a,0', 'more of the same conversation');
  await answer(more(), 2);
  assert.equal(shown(), 'a,a,1', 'it has changed and is read again');
  await answer(waiting.pop());

  let late = more(), next = open('b');
  await answer(late, 2);
  assert.equal(shown(), 'a,b,0', 'b has been chosen and stays chosen');
  await answer(next);
  assert.equal(shown(), 'b,b,0');

  late = more();
  showList('chats');
  await answer(late, 2);
  assert.equal(shown(), 'b,b,0', 'back in the list on a phone');
  assert.ok(!isReading('chats', 'b'));

  await answer(open('a'));
  late = more();
  next = open('b');
  late.fail(new Error('late'));
  open('c').fail(new Error('c'));
  await settle();
  assert.deepEqual([shown(), errors.length], ['a,a,0', 1], 'the list marks what is still shown');
  await answer(next);
  assert.equal(shown(), 'a,a,0');

  next = open('b');
  clearChatReader();
  await answer(next);
  assert.equal(shown(), ',,0', 'what was closed stays closed');
})().catch(error => { console.error(error); process.exitCode = 1 });
""")

    def test_a_late_vault_answer_takes_nobody_back(self):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(NODES + r"""
let confirm, waiting = [], lists = 0;
const nodes = new Map();
const $ = id => {
  if (!nodes.has(id)) {
    const node = new Node(id), classes = new Set();
    Object.assign(node, {children: [], getClientRects: () => [], querySelector: () => null, replaceChildren(...kids) { this.kids = kids },
      classList: {add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c)}});
    nodes.set(id, node);
  }
  return nodes.get(id);
};
const el = (tag, cls, text = '') => { const node = new Node(tag); node.append(text); return node };
const button = (text, node = $('vault-detail-body')) => node.onclick && node.kids.includes(text) ? node
  : (node.kids || []).map(kid => button(text, kid)).find(Boolean);
const window = {scrollTo() {}, scrollY: 0}, state = {vaultSelectedId: ''}, POLICY_META = {catalog_only: {}}, fmtTime = String;
const nothing = () => {}, clearVaultReveal = nothing, showToast = nothing, loadOverview = nothing, showError = nothing;
const loadVault = () => { lists++ }, askConfirm = (title, text, danger, run) => { confirm = run };
const api = (path, {id}) => path.endsWith('/detail') ? Promise.resolve({id, name: id, aliases: [], versions: [{version: 1}]})
  : new Promise(done => waiting.push(done));
""" + js[js.index("const listScroll = {}"):js.index("function clearChatReader(")]
            + js[js.index("let vaultOpenSeq = 0;"):js.index("function renderRevealedSecret(")] + r"""
(async () => {
  for (const [what, after] of [['回滚此版本', 'a'], ['删除', '']]) {
    for (const leave of [false, true]) {
      await openVaultDetail('a');
      button(what).onclick();
      const done = confirm();
      if (leave) await openVaultDetail('b');
      lists = 0;
      waiting.pop()({});
      await done;
      assert.equal(state.vaultSelectedId, leave ? 'b' : after, what);
      assert.equal(lists, 1, 'the list shows the change in any case');
    }
  }
})().catch(error => { console.error(error); process.exitCode = 1 });
""")

    def test_conversations_can_be_read_without_the_markdown_script(self):
        js = (WEB / "app.js").read_text("utf-8")
        code = js[js.index("function messageText("):js.index("$('btn-raw-text').onclick")]
        self.run_node(NODES + r"""
const state = {}, el = (tag, cls, text) => { const node = new Node(tag); if (text) node.textContent = text; return node };
""" + code + r"""
assert.equal(messageText('**text**').html, '<pre>**text**</pre>');
""")
        self.show("const state = {}, el = (tag, cls, text) => { const node = new Node(tag); if (text) node.textContent = text; return node };\n"
                  + code + r"""
assert.equal(messageText('**text**').html, '<div><p><strong>text</strong></p></div>');
assert.equal(messageText('**text**', false).html, '<pre>**text**</pre>');
""")

    def test_long_lists_have_an_end(self):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(r"""
const assert = require('node:assert/strict');
const LIST_PAGE = 2, document = {};
let entries = ['a', 'b', 'c', 'd', 'e'], answer = {items: []};
const el = () => ({});
const api = async (path, {limit}) => ({total: entries.length, items: entries.slice(0, limit)});
""" + js[js.index("function showMore("):js.index("let vaultLoadSeq")] + r"""
(async () => {
  const load = async more => { answer = await loadList('/list', {}, answer.items, more); return answer.items.join('') };
  assert.equal(await load(false), 'ab');
  assert.equal(await load(true), 'abcd');
  assert.equal(await load(false), 'abcd', 'a refresh keeps what is open');
  entries = ['new ', ...entries];
  assert.equal(await load(true), 'new abcde', 'an entry added in the meantime is not left out');
  assert.equal(answer.items.length, answer.total);
  entries = entries.filter(id => id !== 'b' && id !== 'c');
  assert.equal(await load(false), 'new ade');

  let button;
  const box = {contains: () => false, replaceChildren(text, node) { button = node }};
  showMore(box, 2, 5, async () => assert.ok(button.disabled));
  await button.onclick();
  assert.ok(!box.hidden && !button.disabled, 'another try is possible after an error');
  showMore(box, 5, 5);
  assert.ok(box.hidden);
})().catch(error => { console.error(error); process.exitCode = 1 });
""")

    def test_the_remote_page_names_only_steps_that_can_be_taken(self):
        js = (WEB / "app.js").read_text("utf-8")
        self.run_node(r"""
const assert = require('node:assert/strict');
""" + js[js.index("function remoteSummary("):js.index("function renderRemote(")] + r"""
const on = [{enabled: false}, {enabled: true}], off = [{enabled: false}], approved = [{status: 'paused'}, {status: 'approved'}], paused = [{status: 'paused'}];
// Routes from a file: there is no button for a new one and none to enable one.
for (const routes of [[], off]) {
  assert.match(remoteSummary(routes, approved, [], [], true), /EVA_HUB_ROUTES_FILE/);
  assert.doesNotMatch(remoteSummary(routes, approved, [], [], true), /「/);
}
assert.match(remoteSummary([], approved, [], [], false), /「\+ 新增线路」/);
assert.match(remoteSummary(off, approved, [], [], false), /「启用」/);
// Only an approved computer has the button for remote control.
assert.match(remoteSummary(on, approved, [], [], false), /「开启远程控制」/);
for (const devices of [paused, []]) assert.match(remoteSummary(on, devices, [], [], false), /「设备网络」/);
assert.match(remoteSummary(on, approved, approved, [], true), /都不在线/);
assert.match(remoteSummary(on, approved, approved, [{}, {}], true), /^2 台电脑在线/);
""")

    def test_the_image_holds_all_files_and_their_licenses(self):
        hub = WEB.parents[1]
        rules = (hub / "Dockerfile.dockerignore").read_text("utf-8").split()
        self.assertEqual(rules.pop(0), "**")
        for file in (path for path in WEB.rglob("*") if path.is_file()):
            name = PurePosixPath("hub") / file.relative_to(hub).as_posix()
            # Docker needs a line for each folder on the way as well. A * ends at the next slash.
            for part in map(str, (name, *list(name.parents)[:-1])):
                self.assertTrue(any(fnmatchcase(part, rule[1:].rstrip("/")) and part.count("/") == rule.rstrip("/").count("/")
                                    for rule in rules), f"{part} is missing in the image")
        for name in ("Ark-Pixel-Font.txt", "Pixelarticons.txt"):
            self.assertEqual((WEB / "licenses" / name).read_bytes(), (hub.parents[1] / "licenses" / name).read_bytes())


if __name__ == "__main__":
    unittest.main()
