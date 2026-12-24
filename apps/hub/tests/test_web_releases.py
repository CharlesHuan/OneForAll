"""Exercise the download dialog without Git, a live Hub or a browser profile."""
import json
from pathlib import Path
import re
import shutil
import subprocess
import unittest


WEB = Path(__file__).resolve().parents[1] / "eva_hub" / "web"


class DownloadDialogTests(unittest.TestCase):
    def run_download_dialog(self, checks):
        html = (WEB / "index.html").read_text("utf-8")
        js = (WEB / "app.js").read_text("utf-8")
        dialog = js[js.index("const hubDialog ="):js.index("$('onboard-copy-prompt').onclick")]
        ids = re.findall(r'id="([^"]+)"', html)
        self.assertEqual(len(ids), len(set(ids)))
        links = dict(re.findall(r'<a id="(client-download|android-download)"[^>]+href="([^"]+)"', html))
        self.assertEqual(links, {
            "client-download": "/download/EVA-Hub-Connect.exe",
            "android-download": "/download/eva-remote.apk",
        })
        harness = "const ids = " + json.dumps(ids) + ", links = " + json.dumps(links) + ";\n" + r"""
const assert = require('node:assert/strict');
const document = {hidden: false};
const nodes = new Map();
function $(id) {
  assert.ok(ids.includes(id), id);
  if (!nodes.has(id)) nodes.set(id, {
    hidden: false, open: false, parentElement: {}, dataset: {}, value: '', reset() {},
    getAttribute: attr => attr === 'href' ? links[id] : undefined,
    showModal() { this.open = true }, close() { this.open = false; this.onclose() },
  });
  return nodes.get(id);
}
const syncOnboardViews = () => {}, openForm = dialog => dialog.showModal(), formChanged = () => false, closeQuestions = new Map();
const calls = [], profiles = [];
let response, timer;
function setTimeout(fn) { timer = fn }
function clearTimeout() { timer = undefined }
async function api(path, body) {
  if (path.endsWith('/configure') || path.endsWith('/apply') || path.endsWith('/trust')) profiles.push(body);
  else assert.deepEqual(body, {});
  calls.push(path);
  if (!response) throw Error('network');
  if (response instanceof Error) throw response;
  return typeof response === 'function' ? response(path) : response;
}
"""
        subprocess.run(["node", "-"], input=harness + dialog + checks, encoding="utf-8", check=True, timeout=10)

    @unittest.skipUnless(shutil.which("node"), "requires Node.js")
    def test_node_management_only_polls_active_jobs_and_confirms_upgrade(self):
        js = (WEB / "app.js").read_text("utf8")
        panel = js[js.index("const nodeJobs ="):js.index("function nodeRow(")]
        harness = r"""
const assert = require("node:assert/strict");
const $ = () => ({hidden:false}), document = {hidden:false};
function el(tag, cls, textContent) {
  return {textContent, children:[], append(...items) { this.children.push(...items); }, setAttribute() {}};
}
let approve, title, redraw, toast;
function askConfirm(question, desc, danger, cb) { title = question; approve = cb; }
function showToast(message) { toast = message; }
let ticks = 0;
function setTimeout(fn) { ticks++; if (redraw) redraw(); fn(); }
const calls = [], replies = [];
async function api(path, payload) {
  calls.push([path.split('/').pop(), payload]);
  if (!replies.length) throw Error("no reply");
  const update = replies.shift();
  if (update instanceof Error) throw update;
  return {update};
}
"""
        checks = r"""
(async () => {
  const node = {realm_id:"branch", name:"Branch", update:{version:"1.0.0", state:"idle"}};
  let box = nodeUpdatePanel(node);
  let [check, apply] = box.children[2].children;
  assert.ok(apply.disabled && !check.disabled);
  assert.equal(calls.length, 0);
  const offer = {version:"1.0.0", latest:"1.0.1", state:"available", can_upgrade:true};
  replies.push({state:"checking"}, offer);
  redraw = () => {
    box = nodeUpdatePanel(node);
    [check, apply] = box.children[2].children;
    assert.ok(apply.disabled && check.disabled);
  };
  await check.onclick();
  assert.deepEqual(calls.map(c => c[0]), ["check","status"]);
  assert.ok(!apply.disabled && !check.disabled);
  assert.match(box.children[0].textContent, /v1\.0\.0.*v1\.0\.1/);
  apply.onclick();
  assert.match(title, /Branch.*1\.0\.1/);
  assert.equal(calls.length, 2);
  replies.push({state:"updating", stage:"switching"}, Error("restart"),
               {state:"succeeded", version:"1.0.1", latest:"1.0.1"});
  await approve();
  assert.deepEqual(calls.slice(2).map(c => c[0]), ["upgrade","status","status"]);
  assert.deepEqual(calls[2][1], {realm_id:"branch", confirm:true, version:"1.0.1"});
  assert.ok(apply.disabled && !check.disabled);
  assert.match(toast, /升级成功/);
  assert.equal(ticks, 3);
  for (const state of ["disabled","legacy","failed","rolled_back"]) {
    const row = nodeUpdatePanel({...node, update:{state}});
    assert.ok(row.children[2].children[1].disabled);
    assert.match(row.children[1].textContent, /升级失败|失败|install\.sh upgrade/);
  }
  assert.equal(ticks, 3);
  assert.equal(calls.length, 5);
})().catch(e => { console.error(e); process.exitCode = 1; });
"""
        subprocess.run(["node", "-"], input=harness + panel + checks, encoding="utf8", check=True, timeout=10)

    @unittest.skipUnless(shutil.which("node"), "requires Node.js")
    def test_system_update_requires_a_manual_check_and_confirmation(self):
        self.run_download_dialog(r"""
const store = new Map(), sessionStorage = {
  setItem: (k,v) => store.set(k,v), getItem: k => store.get(k), removeItem: k => store.delete(k)
};
let approve;
function askConfirm(title, desc, danger, cb) { approve = cb; }
(async () => {
  const path = '/api/admin/system-update';
  const apply = $('hub-update-apply'), check = $('hub-update-check');
  response = {enabled:false, current:'1.0.0'};
  $('btn-hub-update').onclick();
  await Promise.resolve();
  assert.deepEqual(calls, [path]);
  assert.ok(check.hidden && apply.hidden && !$('hub-update-setup').hidden);
  response = {...response, enabled:true};
  await loadHubUpdate();
  assert.ok(!check.hidden && apply.hidden && !timer);
  response.checking = true;
  await check.onclick();
  assert.equal(calls.at(-1), path + '/check');
  assert.ok(check.disabled && apply.hidden && timer);
  response = {...response, checking:false, available:true, latest:'1.1.0', tag:'v1', notes:'<test>'};
  await timer();
  assert.equal($('hub-update-notes').textContent, '<test>');
  assert.ok(!apply.hidden);
  apply.onclick();
  assert.equal(calls.at(-1), path);
  response = {id:'abc'};
  await approve();
  assert.deepEqual(profiles, [{version:'1.1.0',tag:'v1'}]);
  assert.equal(calls.at(-1), path + '/apply');
  assert.ok(apply.hidden && pendingHubUpdate() === 'abc');
  response = {enabled:true,current:'1.0.0',job:{id:'abc',state:'running',stage:'backup'}};
  await timer();
  assert.match($('hub-update-state').textContent, /备份/);
  response.job.state = 'rolled_back';
  await timer();
  assert.equal($('hub-update-badge').textContent, '已回滚');
  assert.ok(!pendingHubUpdate() && !timer);
  response.job = {id:'def',state:'succeeded',version:'1.1.0'};
  response.current = '1.1.0';
  await loadHubUpdate();
  assert.equal($('hub-update-badge').textContent, '更新成功');
  assert.equal(calls.filter(p => p.endsWith('/apply')).length, 1);
})();
""")

    @unittest.skipUnless(shutil.which("node"), "requires Node.js")
    def test_hub_source_configuration_trust_and_polling(self):
        self.run_download_dialog(r"""
(async () => {
  const path = '/api/admin/system-update', releases = '/api/admin/releases';
  const check = $('hub-update-check'), apply = $('hub-update-apply');
  const notice = $('hub-update-state'), badge = $('hub-update-badge');
  const missing = {current:'1.0.0',installed:true,enabled:false,setup:'missing'};
  const source = {provider:'github',repository:'demo/releases',server:'https://github.com',
                  fingerprint:'f'.repeat(64),digest:'a'.repeat(64)};
  const confirm = {...missing,setup:'confirm',source};
  const ready = {...confirm,enabled:true,setup:'ready'};
  const submit = () => releaseForm.onsubmit({preventDefault(){}});
  const file = $('release-config-file');
  const importFile = data => {
    file.files = [{size:200,text:async()=>JSON.stringify(data)}];
    return file.onchange({target:file});
  };
  response = missing;
  await openHubUpdate();
  assert.ok(check.hidden && apply.hidden && hubTrust.hidden && !hubConfigure.hidden);
  assert.ok($('hub-update-setup').hidden);
  response = {state:'unconfigured',editable:true};
  await hubConfigure.onclick();
  assert.deepEqual(calls,[path,releases]);
  assert.ok(releaseEditor.open && hubDialog.open && !releaseDialog.open);
  assert.ok($('release-trust').disabled && $('release-trust').value === 'publicKey');
  $('release-config-cancel').onclick();
  assert.ok(!releaseEditor.open && !hubConfigure.disabled);
  response = {...missing,setup:'unsigned'};
  await loadHubUpdate();
  assert.match(notice.textContent,/验签公钥/);
  response = {state:'ready',editable:true,provider:'github',repository:'demo/releases'};
  await hubConfigure.onclick();
  assert.equal($('release-repo-url').value,'https://github.com/demo/releases');
  const repo = {provider:'github',repository:source.repository};
  await importFile({...repo,releaseTag:'v1',manifestSha256:'c'.repeat(64)});
  assert.match($('release-config-error').textContent,/验签公钥/);
  await importFile({...repo,publicKey:Buffer.alloc(32).toString('base64')});
  response = {state:'syncing',configuring:true,editable:true};
  await submit();
  assert.equal(calls.at(-1),releases+'/configure');
  assert.ok(!releaseEditor.open && hubDialog.open && hubConfigure.disabled && timer);
  response = {state:'failed',configuration_failed:true,issue:'verification',editable:true};
  await timer();
  assert.match(notice.textContent,/校验未通过/);
  assert.ok(!hubConfigure.disabled && hubTrust.hidden);
  await hubConfigure.onclick();
  assert.ok(releaseEditor.open);
  response = {state:'syncing',configuring:true,editable:true};
  await submit();
  response = route => route === releases ? {state:'ready',editable:true} : confirm;
  await timer();
  assert.deepEqual(calls.slice(-2),[releases,path]);
  assert.ok(!hubTrust.hidden && check.hidden && apply.hidden && !$('hub-trust-panel').hidden);
  assert.equal($('hub-trust-repo').textContent,'https://github.com/demo/releases');
  assert.equal($('hub-trust-fingerprint').textContent,source.fingerprint);
  assert.ok(!calls.includes(path+'/trust') && !timer);
  response = {id:'t1'};
  await Promise.all([hubTrust.onclick(),hubTrust.onclick()]);
  assert.equal(calls.filter(call=>call.endsWith('/trust')).length,1);
  assert.deepEqual(profiles.at(-1),{digest:source.digest});
  for (const stage of ['queued','trusting']) {
    response = {...confirm,job:{state:'running',stage,id:'t1'}};
    await timer();
    assert.equal(badge.textContent,'正在验证');
    assert.ok(hubTrust.hidden && timer && apply.hidden);
  }
  for (const [stage, message] of [['trust_source',/变化/],['trust_verify',/验签/]]) {
    response = {...confirm,job:{state:'failed',stage,id:'t1'}};
    await loadHubUpdate();
    assert.match(notice.textContent,message);
    assert.ok(!timer && !hubTrust.hidden && !hubTrust.disabled);
  }
  response = {id:'t2'};
  await hubTrust.onclick();
  response = {...ready,job:{state:'succeeded',stage:'trusted',id:'t2'}};
  await timer();
  assert.equal(badge.textContent,'已信任');
  assert.ok(!timer && !check.hidden && !check.disabled && apply.hidden && hubTrust.hidden);
  assert.ok(!calls.includes(path+'/check') && !calls.includes(path+'/apply'));
  response = missing;
  await loadHubUpdate();
  response = {state:'syncing',editable:true};
  await loadDownloads(false, 0, true);
  assert.ok(!timer && !hubConfigure.disabled);
  assert.match(hubConfigure.textContent,/重新读取状态/);
  response = confirm;
  await hubConfigure.onclick();
  assert.equal(calls.at(-1),path);
  assert.ok(!hubTrust.hidden);
  response = {...confirm,source:{...source,digest:''}};
  await loadHubUpdate();
  assert.ok(hubTrust.hidden);
  response = {state:'ready',editable:false};
  await hubConfigure.onclick();
  assert.ok(!releaseEditor.open && hubConfigure.hidden);
  assert.match(notice.textContent,/服务器管理/);
  hubDialog.close();
  response = {state:'unconfigured',editable:true};
  await openDownloads();
  releaseRefresh.onclick();
  assert.ok(releaseEditor.open && !$('release-trust').disabled);
})();
""")

    @unittest.skipUnless(shutil.which("node"), "requires Node.js")
    def test_cached_downloads_and_explicit_refresh(self):
        checks = r"""
(async () => {
  const get = '/api/admin/releases', refresh = get + '/refresh';
  const client = {available: true, version:'1.2.3', size_bytes:2048, download_path:links['client-download']};
  const android = {...client, version_code:42, download_path:links['android-download']};
  const ready = {state:'ready', provider:'gitea', tag:'v1', client, android};
  const click = () => releaseRefresh.onclick();
  const show = () => $('btn-onboard').onclick();
  for (const state of ['unconfigured', 'disabled', 'invalid']) {
    response = {state};
    await show();
    assert.ok(releaseRefresh.disabled && $('client-download').hidden && $('android-download').hidden);
    assert.equal(timer, undefined);
    releaseDialog.close();
  }
  response = {...ready, state:'empty', client:{}, android:{}};
  await show();
  assert.ok(!releaseRefresh.disabled && $('android-download').hidden);
  assert.ok(calls.every(path => path === get));
  response = {...ready, state:'syncing'};
  await click();
  assert.equal(calls.at(-1), refresh);
  assert.ok(releaseRefresh.disabled && timer);
  response = ready;
  timer();
  await Promise.resolve();
  assert.equal(calls.at(-1), get);
  assert.ok(!releaseRefresh.disabled && !timer);
  assert.ok(!$('client-download').hidden && !$('android-download').hidden);
  assert.match($('release-source').textContent, /Gitea.*v1/);
  assert.match($('android-version').textContent, /1\.2\.3.*42.*2 KiB/);
  assert.equal($('release-status').dataset.tone, 'ok');
  for (const state of ['syncing', 'failed']) {
    response = {...ready, state, client:null, android:null};
    if (state === 'syncing') await click();
    else { timer(); await Promise.resolve(); }
    assert.ok(!$('client-download').hidden && !$('android-download').hidden);
  }
  assert.equal($('release-status').dataset.tone, 'error');
  response = {...ready, state:'failed', issue:'missing_metadata'};
  await click();
  assert.match($('release-status').textContent, /clients\.json/);
  assert.ok(!$('client-download').hidden && !$('android-download').hidden);
  response = null;
  await click();
  assert.ok(!$('client-download').hidden);
  response = ready;
  await click();
  assert.equal(calls.at(-1), get);
  response = {...ready, state:'syncing'};
  await click();
  const stale = timer, count = calls.length;
  releaseDialog.close();
  stale();
  assert.equal(timer, undefined);
  assert.equal(calls.length, count);
  response = {...ready, provider:'github', android:{...android, download_path:'/unexpected'}};
  await show();
  assert.match($('release-source').textContent, /GitHub/);
  assert.ok($('android-download').hidden && !$('client-download').hidden);
  response = {...ready, state:'syncing'};
  await loadDownloads(false, 0);
  assert.equal(timer, undefined);
  response = ready;
  await click();
  assert.equal(calls.at(-1), get);
})();
"""
        self.run_download_dialog(checks)

    @unittest.skipUnless(shutil.which("node"), "requires Node.js")
    def test_gitee_profile_manual_import_and_trust(self):
        self.run_download_dialog(r"""
(async () => {
  const publisher = {provider:'gitee',repository:'team/Project'};
  const profile = {...publisher,publicKey:Buffer.alloc(32).toString('base64')};
  assert.deepEqual(releaseRepository('https://gitee.com/team/Project/releases/latest/'), publisher);
  assert.deepEqual(releaseRepository('https://gitee.com/team/Project.git'), publisher);
  assert.deepEqual(readReleaseProfile(profile),profile);
  assert.throws(() => releaseRepository('http://gitee.com/team/Project'));
  assert.throws(() => releaseRepository('https://gitee.com:8443/team/Project'));
  assert.throws(() => readReleaseProfile({...profile,server:'https://example.org'}));
  const source = {...publisher,digest:'d'.repeat(64),fingerprint:'a'.repeat(64)};
  showHubSetup({source,enabled:false,setup:'confirm'},false);
  assert.ok(!hubTrust.hidden);
  assert.equal($('hub-trust-repo').textContent, 'https://gitee.com/team/Project');
  assert.match($('hub-trust-provider').textContent,/Gitee/);
  renderDownloads({...publisher,state:'empty',editable:true},false);
  assert.match($('release-source').textContent, /Gitee.*team\/Project/);
})();
""")

    @unittest.skipUnless(shutil.which("node"), "requires Node.js")
    def test_configure_source_then_refresh_and_retry(self):
        self.run_download_dialog(r"""
(async () => {
  const get = '/api/admin/releases', configure = get + '/configure';
  const submit = () => releaseForm.onsubmit({preventDefault(){}});
  const repo = $('release-repo-url'), trust = $('release-trust');
  const error = $('release-config-error'), status = $('release-status');
  const file = $('release-config-file');
  const importFile = async data => {
    file.files = [{size:200, text:async () => JSON.stringify(data)}];
    await file.onchange({target:file});
  };
  response = {state:'unconfigured', editable:true};
  await openDownloads();
  assert.ok(!releaseRefresh.disabled && releaseConfigure.hidden);
  releaseRefresh.onclick();
  assert.ok(releaseEditor.open && !repo.value);
  $('release-config-cancel').onclick();
  assert.ok(!releaseEditor.open);
  assert.deepEqual(calls, [get]);
  releaseRefresh.onclick();
  const signed = {provider:'github', repository:'org/releases',publicKey:Buffer.alloc(32).toString('base64')};
  await importFile({...signed,extra:'unexpected'});
  assert.ok(error.textContent && !repo.value);
  await importFile(signed);
  assert.ok(!error.textContent && repo.value === 'https://github.com/org/releases');
  assert.equal(trust.value, 'publicKey');
  assert.ok($('release-pin-fields').hidden && !$('release-key-field').hidden);
  for (const url of ['https://user@forge.example.org/org/test','https://github.com/org/repo?extra',
                     'https://github.com/org/repo/releases/tag/v1', 'http://forge.example.org/org/repo',
                     'https://forge.example.org/org/../org/repo', 'file:///org/repo']) {
    repo.value = url;
    await submit();
    assert.ok(error.textContent && releaseEditor.open);
  }
  assert.deepEqual(calls, [get]);
  repo.value = 'https://github.com/org/releases/releases/latest/';
  response = Object.assign(Error('invalid'), {status:400});
  await submit();
  assert.ok(error.textContent && releaseEditor.open && !releaseSubmit.disabled);
  for (const [code, label] of [[403, '服务器配置文件管理'], [409, '刷新正在进行']]) {
    response = Object.assign(Error('blocked'), {status:code});
    await submit();
    assert.ok(error.textContent.includes(label) && releaseEditor.open && !releaseSubmit.disabled);
  }
  response = {state:'syncing',editable:true,configuring:true};
  await Promise.all([submit(),submit()]);
  assert.deepEqual(calls, [get, configure, configure, configure, configure]);
  assert.ok(JSON.stringify(profiles.at(-1)) === JSON.stringify(signed));
  assert.ok(timer && !releaseEditor.open && releaseRefresh.disabled);
  response = {state:'failed',editable:true,configuration_failed:true,issue:'verification'};
  timer();
  await Promise.resolve();
  assert.equal(calls.at(-1),get);
  assert.ok(!releaseRefresh.disabled && !timer);
  assert.match(status.textContent, /配置未保存/);
  releaseRefresh.onclick();
  assert.ok(releaseEditor.open && repo.value === 'https://github.com/org/releases');
  repo.value = 'http://10.1.2.3:3000/demo/binaries/releases';
  trust.value = 'pin';
  trust.onchange();
  assert.ok(!$('release-pin-fields').hidden && $('release-key-field').hidden);
  $('release-tag').value = 'v1.2.3';
  $('release-manifest-sha').value = 'abc';
  await submit();
  assert.ok(error.textContent && releaseEditor.open);
  $('release-manifest-sha').value = 'B'.repeat(64);
  const pinned = {provider:'gitea',repository:'demo/binaries',server:'http://10.1.2.3:3000',
                  releaseTag:'v1.2.3',manifestSha256:'b'.repeat(64)};
  const client = {available:true,version:'1.2.3',size_bytes:123,download_path:links['client-download']};
  const ready = {state:'ready',editable:true,provider:pinned.provider,repository:pinned.repository,
                 server:pinned.server,tag:pinned.releaseTag,client,android:{...client,download_path:links['android-download']}};
  response = ready;
  await submit();
  assert.deepEqual(profiles.at(-1),pinned);
  assert.match(status.textContent, /已保存发布源/);
  assert.ok(!releaseConfigure.hidden && !releaseConfigure.disabled && !releaseEditor.open);
  assert.ok(!calls.includes(get+'/refresh'));
  releaseConfigure.onclick();
  assert.ok(releaseEditor.open && repo.value === 'http://10.1.2.3:3000/demo/binaries');
  await importFile(pinned);
  assert.ok(!error.textContent && trust.value === 'pin');
  await importFile(signed);
  response = {...ready,state:'failed',configuration_failed:true,issue:'source'};
  await submit();
  assert.match(status.textContent, /未切换发布源/);
  assert.match($('release-source').textContent, /Gitea.*demo\/binaries/);
  response = {...ready,editable:false};
  await releaseRefresh.onclick();
  assert.equal(calls.at(-1),get+'/refresh');
  assert.ok(releaseConfigure.hidden && !releaseRefresh.disabled);
  releaseDialog.close();
})();
""")

    @unittest.skipUnless(shutil.which("node"), "requires Node.js")
    def test_install_guides_copy_only_validated_connection_fields(self):
        html = (WEB / "index.html").read_text("utf-8")
        for label in ("Windows 安装后配置", "Android 安装后配置", "一键配置并申请", "重连 Hub", "测试连接", "一键更新",
                      "Linux 安装完成后终端输出", "使用 Linux 安装向导设置的手机账号登录"):
            self.assertIn(label, html)
        js = (WEB / "app.js").read_text("utf-8")
        helpers = js[js.index("function clientHost("):js.index("async function loadAudit(")]
        harness = r"""
const assert = require('node:assert/strict');
const location = {protocol:'https:', hostname:'localhost', port:'18096'};
const state = {};
const releaseDialog = {open:true,addEventListener(){}};
const boxes = new Map();
const $ = id => {
  if (!boxes.has(id)) boxes.set(id,{open:true,scrollIntoView(){},replaceChildren(...children){this.children=children}});
  return boxes.get(id);
};
const el = (tag, cls, textContent) => ({tag, cls, textContent, setAttribute(){}, append(...items){this.children=items}});
let copied, calls = 0;
const copyText = async value => {copied = value; return true};
const cfg = {lan_host:'hub.lab',zerotier_host:'hub-vpn.lab',web_port:18096,mcp_port:18095,cert_sha256:'c'.repeat(64)};
const relay = {realm_id:'main', public_url:'https://relay.lab:9443/', running:true, account:'do-not-copy'};
const routes = [{realm_id:'main',enabled:true,endpoint:'https://relay.lab:9443'}];
const api = async path => {
  calls++;
  assert.equal(path, '/api/admin/remote/overview');
  return {relay, routes};
};
"""
        checks = r"""
(async () => {
  const win = windowsSetup({onboarding:cfg});
  assert.deepEqual(win.hosts, ['hub-vpn.lab','hub.lab']);
  const hosts = ['10.1.1.2','100.64.2.3'];
  assert.deepEqual(windowsSetup({onboarding:{...cfg,private_ips:hosts}}).hosts, hosts);
  const urls = hosts.map(h => 'http://' + h + ':18090');
  const multi = {...relay,public_url:urls[0],private_urls:urls};
  const enabled = urls.map(endpoint => ({...routes[0],endpoint,allow_http:true}));
  assert.deepEqual(androidSetup({relay:multi,routes:enabled}).backups, [urls[1]]);
  assert.deepEqual(androidSetup({relay:multi,routes:enabled.slice(0,1)}).backups, []);
  assert.equal(win.pin, 'C'.repeat(64));
  assert.equal(win.settings, undefined);
  const custom = windowsSetup({onboarding:{...cfg,mcp_port:12003,web_port:12004}});
  assert.deepEqual(JSON.parse(custom.settings),
    {web:'https://hub-vpn.lab:12004',endpoints:['https://hub-vpn.lab:12003/mcp']});
  for (const host of ['localhost','[::1]','0.0.0.0','127.0.0.1','example.invalid','user@hub.lab','host:8080','host/path']) {
    assert.equal(clientHost(host), '');
  }
  assert.ok(windowsSetup({onboarding:{...cfg,lan_host:'',zerotier_host:''}}).error);
  assert.ok(windowsSetup({onboarding:{...cfg,cert_sha256:''}}).error);
  assert.ok(androidSetup({relay, routes:[]}).error.includes('远程管理'));
  assert.ok(androidSetup({relay, routes:[],routes_managed:true}).error.includes('EVA_HUB_ROUTES_FILE'));
  assert.ok(androidSetup({relay:{...relay,realm_id:'other'},routes}).error);
  for (const bad of ['https://relay.lab?a=b','https://relay.lab/path','https://someone@relay.lab',
                     'https://example.org','http://localhost:9080','http://relay.lab']) {
    assert.ok(androidSetup({relay:{...relay,public_url:bad},routes}).error);
  }
  const local = {...relay,public_url:'http://[fd00::10]'};
  const trusted = [{...routes[0], endpoint:'http://[fd00::10]:80/',allow_http:true}];
  assert.ok(androidSetup({relay:local, routes}).error);
  assert.equal(androidSetup({relay:local, routes:trusted}).plain, true);
  state.overview = {onboarding:cfg};
  await showSetup('windows');
  assert.equal(calls, 0);
  await showSetup('android');
  assert.equal(calls, 1);
  const lines = $('android-addresses').children;
  assert.ok(!JSON.stringify(lines).includes(relay.account));
  await lines[0].children[1].onclick();
  assert.equal(copied,'https://relay.lab:9443');
})();
"""
        subprocess.run(["node", "-"], input=harness + helpers + checks,
                       encoding="utf-8", check=True, timeout=10)
