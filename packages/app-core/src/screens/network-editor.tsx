import { useState, type ReactNode } from 'react'
import { Alert, KeyboardAvoidingView, Modal, NativeModules, ScrollView, Text } from 'react-native'
import { Check, ChevronDown, ChevronUp, X } from '../ui/icons'
import { getActiveLanguage, strings } from '../locales/i18n'
import { useAppStore } from '../state/store'
import { normalizeServerUrl } from '../lib/server-url'
import { droppedRoutes, exportRouteFile, pickRouteFile, RouteConflict } from '../services/route-file'
import { EMPTY_ROUTES, MAX_ROUTES, normalizeRoutes, orderedPaths, realmUrl, withPaths, type RoutePath, type RouteSettings } from '../services/server-route'
import type { ZeroTierStatus, ZeroTierModule } from '../services/zero-tier'
import { Button, Field, GroupRow, IconButton } from '../ui/components'
import { Toggle } from '../ui/toggle'
import { useTheme } from '../ui/theme-context'
import { radius, spacing, type } from '../ui/theme'
import { useResponsiveLayout } from '../ui/responsive'
import { Pressable, View } from '../ui/pixel'
import { UNIT } from '../ui/pixel-grid'

const MAX_MOONS = 4

export function networkText() {
  return getActiveLanguage().startsWith('zh') ? {
    more: '自定义多线路与优先级', addServer: '添加独立服务器', addAlias: '添加同域地址', makeMain: '设为主服务',
    up: '优先', down: '后移', server: '服务器地址', alias: '同域地址', sharedWith: '共享登录 · ',
    direct: '允许 WebRTC 直连', overlayRoute: 'IPv4 走内置 ZeroTier',
    pathHint: '按顺序尝试，关闭自动切换时仅使用主地址。同域地址共享登录，新增后需重新授权。独立服务器需分别登录。默认仅中继，直连会向对端提供网络地址。',
    guide: '先填写服务器地址，再登录账号', title: '服务器与线路', prompt: '请先配置 Remote 地址', manual: '点此手动填写地址',
    scan: '扫码更省事。在另一台设备上打开 OneForAll 网页后台的「远程管理」，找到电脑，点「手机扫码连接」，再用这部手机的系统相机扫码，核对后地址会自动填好。',
    baseUrl: 'Remote 主地址', lanUrl: '局域网地址', backupUrl: '备用 Remote',
    auto: '自动切换线路', options: '可选线路', test: '测试连接', testing: '测试中…', ok: '连接成功',
    unreachable: '连接或校验失败，请检查地址、网络和证书。', clear: '清空', save: '保存', network: '选填，用 ZeroTier 组网时再设置',
    roots: '网络 ID 与根节点', defaultRoot: '默认使用 ZeroTier 官方根节点', custom: '已导入', none: '未导入',
    restore: '恢复官方根节点', remove: '移除', load: '导入', addMoon: '追加', clearMoons: '清空全部 moon',
    invalid: '请填写非零的 16 位十六进制 ID。',
    trust: '只导入可信来源的二进制 planet 或 .moon 文件（最多 4 个 moon），可单独或组合使用。不要选择私钥。',
    failed: '操作未完成，请检查网络 ID 或文件。', updateLogin: '请先登录 Remote 主服务并授权此设备，再检查更新。',
    shared: '仅添加同一服务的可信别名。每个别名会共享所属服务器的登录凭据。',
    backup: '备用服务使用独立凭据。登录后在设置中授权。支持填写 ZeroTier IPv4 地址。',
    hint: '推荐 HTTPS，局域网或 ZeroTier 内网 HTTP 会明文传输登录信息。更改或清空主地址会退出当前账号。',
    note: '优先尝试局域网，主线路失败后切到已授权的备用服务。关闭后仅使用主地址。',
    overlay: '开启后，主地址和备用 Remote 的 IPv4 地址经内置 ZeroTier 连接；域名和局域网地址走系统网络。请先保存虚拟地址再测试。',
    importFile: '导入线路文件', exportFile: '导出已保存的线路', exported: '线路文件已保存',
    follow: '跟随 Hub 更新线路', managed: '由 Hub 管理',
    followHint: '登录和连接时同步子节点，失败时保留已有线路。新增独立节点需单独登录。要修改托管线路，请先停止跟随。',
    stop: '停止跟随，保留现有线路', resume: '恢复跟随请重新导入 Hub 导出的文件。',
    current: '已同步', offline: '上次同步失败，正在使用已保存的线路',
    reviewRoutes: '有线路需要你核对后才能更新。请从 Hub 重新导出，核对后导入。',
    conflict: 'Hub 的线路和手机上添加的地址主机、端口相同，只能保留一个。请移除或修改手机上的地址并保存，',
    tooMany: '合并后超过 16 条线路。请移除手机上不需要的地址并保存，或在 Hub 停用线路，',
    thenSync: '之后会自动重新同步。', thenImport: '再重新导入。', unchanged: '目前的线路和登录没有改变。',
    onPhone: '手机', onHub: 'Hub',
    dropped: '保存后会移除手机上添加的这些地址，它们不会转给其他服务器。仍需要时，请先在 Hub 添加为线路，再重新导出。',
    importHint: '在 Hub 后台的「远程管理」点「导出手机线路」。只导入来自自己 Hub 的文件。',
    fileNote: '手机导出的是静态线路，不含同步设置。文件为明文，请妥善保管。',
    invalidFile: '无法读取线路，请检查文件签名、地址和大小（最多 256 KB），合并后最多 16 条线路。',
    exportFailed: '导出失败，请检查文件夹权限和可用空间。',
    review: '已填入草稿，请核对地址后保存。更换主地址或导入新的局域网别名需重新登录。',
    hub: '已按优先级导入各服务的可用线路。保留原自动切换设置，不导入证书。',
    reviewTitle: '确认服务器、共享登录范围与线路',
    optional: '选填', change: '替换', clearAll: '清空全部地址', active: '连接此网络',
  } : {
    more: 'Customize routes and priority', addServer: 'Add independent server', addAlias: 'Add alias', makeMain: 'Make primary',
    up: 'Move up', down: 'Move down', server: 'Server URL', alias: 'Alias', sharedWith: 'Shares sign-in with ',
    direct: 'Allow direct WebRTC', overlayRoute: 'Route IPv4 over built-in ZeroTier',
    pathHint: 'Automatic switching follows this order. Turning it off uses only the primary URL. Adding an alias requires signing in again. Independent servers need separate sign-in. Direct WebRTC shares network addresses with the peer and is off by default.',
    guide: 'Enter the server address, then sign in', title: 'Servers and routes', prompt: 'Set up Remote', manual: 'Tap to enter the address',
    scan: 'Scanning is easier. On another device, open 「远程管理」 (remote management) in the OneForAll web console, find your computer, choose 「手机扫码连接」 (scan to connect), and scan the code with the camera app of this phone. It fills in the address.',
    baseUrl: 'Remote URL', lanUrl: 'LAN alias', backupUrl: 'Backup Remote',
    auto: 'Automatic switching', options: 'Optional routes', test: 'Test', testing: 'Testing…', ok: 'Verified',
    unreachable: 'Check the URL, network and certificate.', clear: 'Clear', save: 'Save', network: 'Optional, only for ZeroTier networks',
    roots: 'Network ID and roots', defaultRoot: 'Official ZeroTier roots', custom: 'Imported', none: 'Not imported',
    restore: 'Restore official roots', remove: 'Remove', load: 'Import', addMoon: 'Add', clearMoons: 'Clear all moons',
    invalid: 'Enter a nonzero 16-digit hexadecimal ID.',
    trust: 'Select trusted binary planet and/or up to 4 .moon files only. Never select a private key.',
    failed: 'Could not apply this change. Check the ID or root file.', updateLogin: 'Sign in to the primary Remote server and authorize this device before checking for updates.',
    shared: 'Only add trusted aliases of the same service. Each alias shares its server’s credentials.',
    backup: 'Authorize this service with a separate password in Settings after sign-in. ZeroTier IPv4 literals are supported.',
    hint: 'Prefer HTTPS. Local or ZeroTier HTTP sends login data in cleartext. Changing or clearing the primary URL signs you out.',
    note: 'Try LAN first, then Remote, then an authorized backup. Switch off to use Remote only.',
    overlay: 'When enabled, primary and backup IPv4 literals use ZeroTier. Hostnames and LAN use the system network. Save virtual addresses before testing.',
    importFile: 'Import routes', exportFile: 'Export saved routes', exported: 'Routes exported',
    follow: 'Follow Hub routes', managed: 'Managed by Hub',
    followHint: 'Sync nodes on sign-in and connection. Saved routes work offline. Sign in separately on new nodes. Stop following before editing managed routes.',
    stop: 'Stop following and keep routes', resume: 'Import the Hub file again to resume syncing.',
    current: 'Up to date', offline: 'Last sync failed. Using saved routes.',
    reviewRoutes: 'Some routes need your review before they can update. Export a new file from Hub and review it before importing.',
    conflict: 'A Hub route and an address added on this phone use the same host and port. Only one can stay. Remove or change the address on the phone and save, ',
    tooMany: 'Together there would be more than 16 routes. Remove addresses you do not need on the phone and save, or disable routes in the Hub, ',
    thenSync: 'and the phone syncs again by itself. ', thenImport: 'then import the file again. ', unchanged: 'Your routes and sign-ins have not changed.',
    onPhone: 'Phone', onHub: 'Hub',
    dropped: 'Saving removes these addresses that were added on the phone. They are not passed on to another server. If you still need one, add it as a route in the Hub first, then export again.',
    importHint: 'In Remote management, choose Export mobile routes. Only import files from your own Hub.',
    fileNote: 'Phone exports are static and omit sync settings. Keep the plain-text file private.',
    invalidFile: 'Check the signature, URLs and file size (up to 256 KB). The combined list can contain up to 16 routes.',
    exportFailed: 'Check folder access and available space.',
    review: 'Review the draft before saving. Changing the primary or importing a new LAN alias requires signing in again.',
    hub: 'Imported enabled routes in priority order. Your switching preference is unchanged. No certificates imported.',
    reviewTitle: 'Confirm servers, shared sign-ins and routes',
    optional: 'Optional', change: 'Replace', clearAll: 'Clear all URLs', active: 'Connect to this network',
  }
}

function Editor({ title, busy, close, children, footer }: {
  title: string; busy: boolean; close: () => void; children: ReactNode; footer: ReactNode
}) {
  const { colors } = useTheme()
  const { sheetMaxHeight } = useResponsiveLayout()
  return <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={() => { if (!busy) close() }}>
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1, justifyContent: 'center', padding: spacing.md, backgroundColor: colors.modalBackdrop }}>
      <View accessibilityViewIsModal style={{ width: '100%', maxWidth: 540, maxHeight: sheetMaxHeight, flexShrink: 1,
        alignSelf: 'center', backgroundColor: colors.surface, borderWidth: UNIT, borderColor: colors.frame, padding: spacing.lg, borderRadius: radius.lg, gap: spacing.sm }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingBottom: spacing.xs }}>
          <Text accessibilityRole="header" style={{ ...type.heading, color: colors.ink, flex: 1 }}>{title}</Text>
          <IconButton icon={X} label={strings.common.close} disabled={busy} onPress={close} />
        </View>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator
          persistentScrollbar
          style={{ flexShrink: 1 }}
          contentContainerStyle={{ gap: spacing.md, paddingBottom: spacing.md, paddingRight: 4 }}
        >
          {children}
        </ScrollView>
        <View style={{
          gap: spacing.sm,
          paddingTop: spacing.sm,
          borderTopWidth: UNIT,
          borderTopColor: colors.border,
        }}>
          {footer}
        </View>
      </View>
    </KeyboardAvoidingView>
  </Modal>
}

export function RouteEditor({ onClose, onSaved }: { onClose: () => void; onSaved: (saved: RouteSettings) => void }) {
  const { colors } = useTheme()
  const t = networkText()
  const saved = useAppStore(s => s.routes)
  const syncStatus = useAppStore(s => s.routeSyncStatus)
  const save = useAppStore(s => s.saveRoutes)
  const [draft, setDraft] = useState(saved)
  const [imported, setImported] = useState<'hub' | 'mobile'>()
  const [advanced, setAdvanced] = useState(!!(saved.paths || saved.lanUrl || saved.backupUrl))
  const [error, setError] = useState('')
  const [refused, setRefused] = useState<RouteConflict>()
  const [pending, setPending] = useState('')
  type Address = 'baseUrl' | 'lanUrl' | 'backupUrl'
  const [results, setResults] = useState<Partial<Record<string, boolean>>>({})
  const busy = !!pending
  const note = { color: colors.muted, fontSize: 13, lineHeight: 19 }
  const conflict = refused ?? (!imported && syncStatus instanceof RouteConflict ? syncStatus : undefined)
  async function transfer(action: 'import' | 'export') {
    setError('')
    setRefused(undefined)
    setPending(action)
    try {
      if (action === 'export') {
        if (await exportRouteFile(saved)) Alert.alert(t.exported)
      } else {
        const picked = await pickRouteFile(saved)
        if (!picked) return
        setDraft(picked.routes)
        setAdvanced(true)
        setResults({})
        setImported(picked.hub ? 'hub' : 'mobile')
      }
    } catch (error) {
      if (error instanceof RouteConflict) setRefused(error)
      else setError(action === 'import' ? t.invalidFile : t.exportFailed)
    } finally { setPending('') }
  }

  function review() {
    if (!imported && !draft.paths) return void commit()
    const rows = draft.paths ? draft.paths.map((row, index) =>
      (index + 1) + ' · ' + (row.anchor ? row.realm === 'main' ? t.baseUrl : t.backupUrl : t.alias)
      + (row.overlay ? ' · ZeroTier' : '') + (row.direct ? ' · ' + t.direct : '') + '\n' + row.url
      + (row.anchor ? '' : '\n' + t.sharedWith + realmUrl(draft, row.realm)))
      : (['baseUrl', 'lanUrl', 'backupUrl'] as const).map(key => t[key] + '\n' + (draft[key] || '—'))
    if (draft.lanUrl || draft.paths?.some(row => !row.anchor)) rows.push(t.shared)
    if (draft.subscription) rows.unshift(t.follow + '\n' + t.followHint)
    const dropped = imported === 'hub' ? droppedRoutes(saved, draft) : []
    if (dropped.length) rows.unshift([t.dropped, ...dropped].join('\n'))
    Alert.alert(t.reviewTitle, rows.join('\n\n'), [
      { text: strings.common.cancel, style: 'cancel' },
      { text: t.save, onPress: () => void commit() },
    ])
  }

  async function commit() {
    setError('')
    setPending('save')
    try {
      const result = await save(normalizeRoutes(draft), imported ? 'file' : undefined)
      if (result) onSaved(result)
      else setError(useAppStore.getState().error ?? t.failed)
    } catch (e) { setError(e instanceof Error ? e.message : t.failed) }
    finally { setPending('') }
  }
  async function test(key: string, path?: RoutePath) {
    setPending(key)
    setError('')
    try {
      const url = normalizeServerUrl(path ? path.url : draft[key as Address])
      const previous = orderedPaths(saved).find(row => row.url === url)
      const virtual = path ? path.overlay !== (previous?.overlay ?? false)
        : key !== 'lanUrl' && url !== saved[key as Address]
      if (virtual &&
          /^\d+\.\d+\.\d+\.\d+$/.test(new URL(url).hostname) && (await NativeModules.EvaZeroTier.getStatus()).enabled) {
        setError(t.overlay)
        return
      }
      // Test only this explicitly entered URL. Never send login credentials.
      const ok = await NativeModules.EvaUpdates.testAddress(url)
      setResults(prev => ({ ...prev, [key]: ok === true }))
    } catch { setResults(prev => ({ ...prev, [key]: false })) }
    finally { setPending('') }
  }
  function address(key: Address, hint?: string) {
    const edit = (value: string) => {
      setDraft(prev => ({
        ...prev,
        ...(key === 'baseUrl' && prev.baseUrl === saved.baseUrl && saved.baseUrl
          ? { lanUrl: '', backupUrl: '' } : {}),
        [key]: value,
      }))
      setResults(prev => key === 'baseUrl' ? {} : { ...prev, [key]: undefined })
      setError('')
    }
    const label = t[key]
    return <View style={{ gap: 3 }}>
      <Field label={label} value={draft[key]} onChangeText={edit} hint={hint} editable={!busy}
        autoCorrect={false} autoComplete="off" autoCapitalize="none" keyboardType="url"
        placeholder={key === 'baseUrl' ? 'https://remote.example.org' : t.optional} />
      {!!draft[key] && <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
        <Pressable accessibilityRole="button" accessibilityLabel={label + ' · ' + t.test} disabled={busy}
          style={{ justifyContent: 'center', minHeight: 40 }} onPress={() => void test(key)}>
          <Text style={{ color: colors.primary, fontWeight: '600' }}>{pending === key ? t.testing : t.test}</Text>
        </Pressable>
        <View style={{ flex: 1 }}>{pending !== key && results[key] !== undefined &&
          <Text accessibilityLiveRegion="polite" style={{ ...note, color: results[key] ? colors.ink : colors.danger }}>
            {results[key] ? t.ok : t.unreachable}
          </Text>}</View>
        <Pressable accessibilityRole="button" disabled={busy} hitSlop={8} accessibilityLabel={label + ' · ' + t.clear}
          onPress={() => edit('')}><Text style={note}>{t.clear}</Text></Pressable>
      </View>}
    </View>
  }
  function updatePaths(paths: RoutePath[]) {
    setDraft({ ...withPaths(draft, paths), subscription: draft.subscription })
    setResults({})
    setError('')
  }

  function pathEditor(paths: RoutePath[]) {
    const edit = (index: number, patch: Partial<RoutePath>) =>
      updatePaths(paths.map((path, i) => i === index ? { ...path, ...patch } : path))
    const move = (index: number, offset: number) => {
      const next = [...paths]
      next.splice(index + offset, 0, ...next.splice(index, 1))
      updatePaths(next)
    }
    const add = (realm?: string) => {
      let i = 1
      while (paths.some(row => row.realm === 'r' + i)) ++i
      updatePaths([...paths, { realm: realm ?? 'r' + i, url: '', anchor: !realm, overlay: false, direct: false }])
    }
    const makeMain = (realm: string) => updatePaths(paths.map(path => ({
      ...path, realm: path.realm === realm ? 'main' : path.realm === 'main' ? realm : path.realm,
    })))
    return <>
      <Text style={note}>{t.pathHint}</Text>
      {paths.map((path, index) => {
        const main = path.realm === 'main'
        const managed = index < (draft.subscription?.managed.length ?? 0)
        const key = 'path-' + index
        const title = (index + 1) + ' · ' + (path.anchor ? main ? t.baseUrl : t.backupUrl : t.alias)
        const anchor = paths.find(entry => entry.realm === path.realm && entry.anchor)
        return <View key={key} style={{ borderColor: colors.border, borderWidth: UNIT,
          padding: spacing.md, borderRadius: radius.md, gap: spacing.sm }}>
          <View style={{ flexDirection: 'row', alignItems: 'center' }}>
            <Text style={{ color: colors.ink, fontWeight: '600', flex: 1 }}>{title}</Text>
            {managed && <Text style={note}>{t.managed}</Text>}
            {!draft.subscription && <>
              <IconButton dense icon={ChevronUp} label={title + ' · ' + t.up} disabled={busy || index === 0} onPress={() => move(index, -1)} />
              <IconButton dense icon={ChevronDown} label={title + ' · ' + t.down} disabled={busy || index + 1 === paths.length} onPress={() => move(index, 1)} />
            </>}
            {!managed && (!main || !path.anchor) && <IconButton dense icon={X} label={title + ' · ' + t.remove} disabled={busy}
              onPress={() => updatePaths(paths.filter(entry => path.anchor ? entry.realm !== path.realm : entry !== path))} />}
          </View>
          <Field label={path.anchor ? t.server : t.sharedWith + (anchor?.url || t.server)} editable={!busy && !managed} value={path.url}
            autoCorrect={false} autoComplete="off" autoCapitalize="none" keyboardType="url"
            placeholder="https://remote.example.org" onChangeText={url => edit(index, { url })} />
          <GroupRow first label={t.overlayRoute} accessory={<Toggle value={path.overlay} disabled={busy || managed}
            accessibilityLabel={title + ' · ' + t.overlayRoute} onValueChange={overlay => edit(index, { overlay })} />} />
          <GroupRow first label={t.direct} accessory={<Toggle value={path.direct} disabled={busy}
            accessibilityLabel={title + ' · ' + t.direct} onValueChange={direct => edit(index, { direct })} />} />
          <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.md }}>
            <Pressable accessibilityRole="button" disabled={busy || !path.url} style={{ minHeight: 40, justifyContent: 'center' }}
              onPress={() => void test(key, path)}>
              <Text style={{ color: colors.primary }}>{pending === key ? t.testing : t.test}</Text>
            </Pressable>
            {!managed && path.anchor && paths.length < MAX_ROUTES && <Pressable accessibilityRole="button" disabled={busy}
              style={{ minHeight: 40, justifyContent: 'center' }} onPress={() => add(path.realm)}>
              <Text style={{ color: colors.primary }}>{t.addAlias}</Text>
            </Pressable>}
            {!draft.subscription && path.anchor && !main && <Pressable accessibilityRole="button" disabled={busy}
              style={{ minHeight: 40, justifyContent: 'center' }} onPress={() => makeMain(path.realm)}>
              <Text style={{ color: colors.primary }}>{t.makeMain}</Text>
            </Pressable>}
          </View>
          {results[key] !== undefined && <Text accessibilityLiveRegion="polite" style={{ ...note, color: results[key] ? colors.ink : colors.danger }}>
            {results[key] ? t.ok : t.unreachable}
          </Text>}
        </View>
      })}
      {paths.length < MAX_ROUTES && <Button label={t.addServer} variant="secondary" disabled={busy} onPress={() => add()} />}
    </>
  }
  return <Editor title={t.title} busy={busy} close={onClose} footer={<>
    {!!error && <Text accessibilityRole="alert" style={{ color: colors.danger }}>{error}</Text>}
    {imported && <Text style={note} accessibilityLiveRegion="polite">{t.review}</Text>}
    <Button label={t.save} icon={Check} loading={pending === 'save'} disabled={busy} onPress={review} />
  </>}>
    <Button label={t.importFile} variant="secondary" disabled={busy} loading={pending === 'import'} onPress={() => void transfer('import')} />
    {conflict && <Text accessibilityRole="alert" style={{ color: colors.danger, lineHeight: 20 }}>{[
      (conflict.pairs.length ? t.conflict : t.tooMany) + (refused ? t.thenImport : t.thenSync) + t.unchanged,
      ...conflict.pairs.map(([phone, hub]) => t.onPhone + ' ' + phone + '\n' + t.onHub + ' ' + hub),
    ].join('\n')}</Text>}
    {draft.subscription ? <>
      <GroupRow first label={t.follow} detail={imported || !syncStatus ? draft.baseUrl :
        syncStatus === 'review' ? t.reviewRoutes : syncStatus === 'current' ? t.current : t.offline} />
      <Text style={note}>{t.followHint}</Text>
      <Button label={t.stop} variant="quiet" disabled={busy}
        onPress={() => setDraft(prev => ({ ...prev, subscription: undefined }))} />
    </> : <Text style={note}>{saved.subscription ? t.resume : t.importHint}</Text>}
    {imported === 'hub' && <Text style={note}>{t.hub}</Text>}
    {draft.paths ? <>
      <GroupRow first label={t.baseUrl} detail={draft.baseUrl || t.prompt} />
      <Text style={note}>{t.hint}</Text>
    </> : address('baseUrl', t.hint)}
    <GroupRow first label={t.options} disabled={busy} onPress={() => setAdvanced(!advanced)}
      accessory={advanced ? <ChevronUp size={18} color={colors.muted} /> : <ChevronDown size={18} color={colors.muted} />} />
    {advanced && <>
      {draft.paths ? pathEditor(draft.paths) : <>
        {address('lanUrl', t.shared)}
        {address('backupUrl', t.backup)}
        <Button label={t.more} variant="secondary" disabled={busy} onPress={() => {
          const paths = orderedPaths(draft)
          if (!draft.baseUrl) paths.unshift({ url: '', realm: 'main', anchor: true, overlay: false, direct: false })
          updatePaths(paths)
        }} />
      </>}
      <GroupRow first label={t.auto} accessory={<Toggle value={draft.autoSwitch} disabled={busy} accessibilityLabel={t.auto}
        onValueChange={autoSwitch => setDraft(prev => ({ ...prev, autoSwitch }))} />} />
      {!draft.paths && <Text style={note}>{t.note}</Text>}
      {!draft.paths && <Text style={note}>{t.overlay}</Text>}
      {saved.baseUrl !== '' && <>
        <Button label={t.exportFile} variant="secondary" disabled={busy} loading={pending === 'export'} onPress={() => void transfer('export')} />
        <Text style={note}>{t.fileNote}</Text>
      </>}
      <Button label={t.clearAll} variant="quiet" disabled={busy} onPress={() => { setDraft(EMPTY_ROUTES); setResults({}); setError(''); setImported(undefined) }} />
    </>}
  </Editor>
}

export function ZeroTierEditor({ status, native, saving, change, onClose }: {
  status: ZeroTierStatus; native: ZeroTierModule; saving: boolean
  change: (action: () => Promise<ZeroTierStatus>) => Promise<boolean>
  onClose: () => void
}) {
  const t = networkText()
  const { colors } = useTheme()
  const [id, setId] = useState(status.networkId)
  const [error, setError] = useState('')
  const normalized = id.trim().toLowerCase()
  const dirty = normalized !== status.networkId
  const invalid = !!normalized && (!/^[0-9a-f]{16}$/.test(normalized) || /^0+$/.test(normalized))
  const note = { color: colors.muted, fontSize: 13, lineHeight: 19 }
  const moonIds = status.moonIds ?? []
  const moonCount = status.moonCount ?? (status.hasMoon ? Math.max(1, moonIds.length) : 0)

  async function apply(action: () => Promise<ZeroTierStatus>, close = false) {
    setError('')
    if (!(await change(action))) setError(t.failed)
    else if (close) onClose()
  }

  return <Editor title={strings.settings.zeroTier.title} busy={saving} close={onClose} footer={<>
    {!!error && <Text accessibilityRole="alert" style={{ color: colors.danger }}>{error}</Text>}
    <Button label={dirty ? t.save : strings.common.close} loading={saving} disabled={invalid}
      onPress={() => dirty ? void apply(() => native.setNetworkId(normalized), true) : onClose()} />
  </>}>
    <Field label="Network ID" value={id} onChangeText={setId} autoCapitalize="none" autoCorrect={false}
      autoComplete="off" editable={!saving} error={invalid ? t.invalid : undefined} placeholder="16 HEX" />
    <GroupRow first label={t.active} detail={dirty ? t.save + ' Network ID' : strings.settings.zeroTier[status.state]}
      accessory={<Toggle value={status.enabled} disabled={dirty || saving || !normalized} accessibilityLabel={t.active}
        onValueChange={v => void apply(() => native.setEnabled(v))} />} />
    <Text style={note}>{t.overlay}</Text>
    <Text style={note}>{t.trust}</Text>

    <View style={{ gap: spacing.xs }}>
      <Text style={{ color: colors.ink, fontWeight: '600' }}>
        planet · {status.hasPlanet ? t.custom : t.defaultRoot}
      </Text>
      <View style={{ flexDirection: 'row', gap: spacing.sm }}>
        <View style={{ flex: 1 }}>
          <Button label={(status.hasPlanet ? t.change : t.load) + ' planet'} variant="secondary"
            disabled={saving} onPress={() => void apply(() => native.importRoot('planet'))} />
        </View>
        {status.hasPlanet && <Button variant="quiet" label={t.remove} disabled={saving}
          onPress={() => void apply(() => native.removeRoot('planet'))} />}
      </View>
    </View>

    <View style={{ gap: spacing.xs }}>
      <Text style={{ color: colors.ink, fontWeight: '600' }}>
        moon · {moonCount > 0 ? `${t.custom} (${moonCount}/${MAX_MOONS})` : t.none}
      </Text>
      {moonIds.map(moonId => (
        <View key={moonId} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 2 }}>
          <Text style={{ color: colors.muted, fontSize: 13 }}>ID: {moonId}</Text>
          <Pressable accessibilityRole="button" disabled={saving} hitSlop={8}
            onPress={() => void apply(() => native.removeRoot(`moon:${moonId}`))}>
            <Text style={{ color: colors.danger, fontSize: 13, fontWeight: '600' }}>{t.remove}</Text>
          </Pressable>
        </View>
      ))}
      <View style={{ flexDirection: 'row', gap: spacing.sm }}>
        <View style={{ flex: 1 }}>
          <Button
            label={(moonCount > 0 ? t.addMoon : t.load) + ' moon'}
            variant="secondary"
            disabled={saving || moonCount >= MAX_MOONS}
            onPress={() => void apply(() => native.importRoot('moon'))}
          />
        </View>
        {moonCount > 0 && <Button variant="quiet" label={moonCount > 1 ? t.clearMoons : t.remove} disabled={saving}
          onPress={() => void apply(() => native.removeRoot('moon'))} />}
      </View>
    </View>

    {(status.hasPlanet || moonCount > 0) && <Button label={t.restore} variant="quiet" disabled={saving}
      onPress={() => void apply(() => native.removeRoot('all'))} />}
  </Editor>
}
