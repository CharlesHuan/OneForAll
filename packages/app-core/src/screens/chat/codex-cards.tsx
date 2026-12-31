import { codexApprovalScope, type CodexApprovalRequest } from '@dsh-remote/client-core'
import type { CodexAskedQuestions, CodexDecision, CodexFileChange, CodexQuestion, CodexQuestionAnswer, CodexRequestedAccess } from '@dsh-remote/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Text } from 'react-native'
import { strings } from '../../locales/i18n'
import { browseScope } from '../../services/browse-memory'
import { answersOf, chooseOption, draftFor, isAllowed, useCodexAnswers, writeAnswer, type CodexAnswer } from '../../state/codex-answers'
import { useAppStore } from '../../state/store'
import type { ApprovalActivity, QuestionActivity } from '../../types'
import { Button } from '../../ui/components'
import { Check, HelpCircle, Info, ShieldAlert, X } from '../../ui/icons'
import { Pressable, TextInput, View } from '../../ui/pixel'
import { useTheme } from '../../ui/theme-context'
import { useTranscriptDisclosure } from '../../ui/transcript-disclosure'
import { useThemedStyles } from '../../ui/use-themed-styles'
import { createStyles } from './styles'

/** What CodeX only does if the user agrees. Everything that the user would agree to is on the card. */
export function CodexApprovalCard({ item, request, paused }: { item: ApprovalActivity; request: CodexApprovalRequest; paused?: boolean }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const answerCodex = useAppStore(state => state.answerCodex)
  const sending = useCodexAnswers(state => state.sending[item.approvalId])
  const isReady = useIsReady(item.sessionId) && !paused
  const labels = strings.codexAsks
  if (item.outcome !== undefined) return <Resolved item={item} request={request} />
  const { decisions, command, requested = [], arguments: given = [] } = request
  const refusal = decisions.includes('decline') ? 'decline' : decisions.includes('cancel') ? 'cancel' : undefined
  const scope = codexApprovalScope(request, 'accept')
  const button = (decision: CodexDecision, label: string) => decisions.includes(decision) && <Button
    label={label} variant={decision === 'accept' ? 'inverse' : 'secondary'}
    onPress={() => void answerCodex(item.sessionId, item.approvalId, { decision })}
    loading={sending === decision} disabled={sending !== undefined || !isReady}
  />
  return (
    <View style={styles.permissionCard} accessibilityRole="alert">
      <Header icon={<ShieldAlert size={18} color={colors.warning} strokeWidth={1.9} />} title={titleOf(request)} detail={strings.chat.hostOperation('Codex')} />
      {command !== undefined && <View style={styles.permissionDetail}><Text selectable style={styles.permissionCode}>{command}</Text></View>}
      {request.kind === 'input' && <Text style={styles.permissionScope}>{labels.inputNote}</Text>}
      {request.message !== undefined && <Text selectable style={styles.permissionText}>{request.message}</Text>}
      {request.changes !== undefined && <Changes changes={request.changes} />}
      <Fact label={labels.host} value={request.host && [request.protocol, request.host].filter(Boolean).join('://')} />
      <Fact label={labels.writeFolder} value={request.grantRoot} />
      <Fact label={labels.server} value={request.server} />
      {given.map(({ name, value }, index) => <Fact key={index} label={name} value={value} />)}
      <Fact label={labels.folder} value={request.cwd} />
      <Fact label={labels.environment} value={request.environment} />
      <Fact label={labels.reason} value={request.reason} />
      {requested.length > 0 && <Fact label={request.kind === 'permissions' ? labels.access : labels.alsoAllows} value={requested.map(accessText).join('\n')} />}
      <Text style={styles.permissionScope}>{!decisions.includes('accept') ? labels.onlyOnComputer : request.grantRoot === undefined ? labels.scope[scope] : labels.folderScope}</Text>
      {decisions.includes('acceptForSession') && <Text style={styles.permissionScope}>{request.kind === 'network' ? labels.hostAgain : requested.length > 0 ? labels.accessAgain : labels.commandAgain}</Text>}
      {refusal === 'cancel' && <Text style={styles.permissionScope}>{labels.stopNote}</Text>}
      <View style={styles.permissionActions}>
        {button('accept', labels.allow[scope])}
        {button('acceptForSession', labels.allowAgain)}
        {refusal !== undefined && button(refusal, refusal === 'cancel' ? labels.denyAndStop : strings.chat.deny)}
      </View>
    </View>
  )
}

/** An answer can only be sent when the PC has said what waits in this chat. */
const useIsReady = (sessionId: string): boolean => useAppStore(state => state.connection?.phase === 'connected' && state.codexReadySessionId === sessionId)

function titleOf({ kind, grantRoot, tool, server = '' }: CodexApprovalRequest): string {
  const { title } = strings.codexAsks
  if (kind === 'tool') return tool === undefined ? title.server(server) : title.tool(tool)
  return kind === 'file-change' && grantRoot !== undefined ? title.folder : title[kind]
}

/** One line for each, in words that also say where. */
function accessText(entry: CodexRequestedAccess): string {
  const labels = strings.codexAsks
  if (entry.access === 'network') return labels.network
  if (entry.access === 'other') return entry.text
  return labels[entry.access]('place' in entry ? [labels.places[entry.place], entry.path].filter(Boolean).join('/') : entry.path)
}

/** Every file is named. What changes in them can be long, so the user opens it. */
function Changes({ changes }: { changes: readonly CodexFileChange[] }) {
  const styles = useThemedStyles(createStyles)
  const preserveReadingPosition = useTranscriptDisclosure()
  const [open, setOpen] = useState(false)
  const labels = strings.codexAsks
  const lineOf = ({ kind, path, movedTo }: CodexFileChange) =>
    `${kind === undefined ? '' : `${labels.changes[kind]} `}${path}${movedTo === undefined ? '' : ` → ${movedTo}`}`
  return <>
    <Fact label={labels.files} value={changes.map(lineOf).join('\n')} />
    {changes.some(({ diff }) => diff !== undefined) && <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} hitSlop={8}
      onPress={() => { preserveReadingPosition(); setOpen(!open) }}>
      <Text style={styles.permissionLink}>{open ? labels.hideChanges : labels.showChanges}</Text>
    </Pressable>}
    {open && changes.map((change, index) => change.diff !== undefined && <View key={index} style={styles.permissionDetail}>
      <Text selectable style={styles.permissionCode}>{`${lineOf(change)}\n${change.diff}`}</Text>
    </View>)}
  </>
}

/** It stays in the chat, and says how far the user has gone. */
function Resolved({ item: { outcome, decision }, request }: { item: ApprovalActivity; request: CodexApprovalRequest }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const labels = strings.codexAsks
  const isGiven = decision !== undefined && isAllowed(decision)
  const subject = request.command ?? request.host ?? request.grantRoot ?? request.changes?.map(({ path }) => path).join(', ')
    ?? request.tool ?? request.message ?? request.reason
  return (
    <View style={styles.permissionResolved}>
      {outcome === 'unavailable' ? <Info size={18} color={colors.muted} /> : isGiven ? <Check size={18} color={colors.success} /> : <X size={18} color={colors.danger} />}
      <View style={styles.permissionCopy}>
        <Text style={styles.permissionResolvedText}>{outcome === 'unavailable' ? labels.over
          : isGiven ? labels.allowed[codexApprovalScope(request, decision)] : decision === 'cancel' ? labels.deniedAndStopped : strings.chat.denied}</Text>
        {subject !== undefined && <Text style={styles.permissionScope} numberOfLines={1}>{subject}</Text>}
      </View>
    </View>
  )
}

/**
 * Questions of CodeX. They can only be answered while the PC takes an answer. Otherwise they show what was asked,
 * and what has been answered as far as it is known.
 */
export function CodexQuestionCard({ item, asked, paused }: { item: QuestionActivity; asked: CodexAskedQuestions; paused?: boolean }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const answerCodex = useAppStore(state => state.answerCodex)
  // A moving button pauses submission, but typing only stops when the connection itself is not ready.
  const connected = useIsReady(item.sessionId)
  const isReady = connected && !paused
  const { requestHandle, questions, blocking, startsTurn, server, message } = asked
  // Only a live handle can prefill a form. After the sheet unmounts, recover plain unsent text for display only.
  const scope = useAppStore(browseScope)
  const row = JSON.stringify([scope, item.sessionId, item.id])
  const draft = useCodexAnswers(({ drafts }) => requestHandle !== undefined ? drafts[requestHandle]
    : Object.values(drafts).findLast(entries => entries.some(entry => entry.row === row)))
  const timeLeft = useTimeLeft(requestHandle === undefined ? undefined : asked.endsAt)
  const sending = useCodexAnswers(state => requestHandle === undefined ? undefined : state.sending[requestHandle])
  const labels = strings.codexAsks
  const send = (answer: CodexAnswer) => { if (requestHandle !== undefined) void answerCodex(item.sessionId, requestHandle, answer) }
  const ready = answersOf(asked, draft)
  // A turn can end or begin while the finger is on the button. React Native then calls what was drawn last, even if the
  // button is disabled by then. What it said when the finger went down counts, and the store compares that.
  const pressed = useRef<{ startsTurn?: true }>(undefined)
  const submit = () => {
    const { startsTurn: agreed } = pressed.current ?? { startsTurn }
    pressed.current = undefined
    if (ready !== undefined) send({ answers: ready, ...(agreed ? { newTurn: agreed } : {}) })
  }
  const state = requestHandle !== undefined ? timeLeft !== undefined ? labels.waitsFor(timeLeft) : blocking ? labels.waits : startsTurn ? labels.startsTurn : labels.goesOn
    : item.outcome === 'answered' ? strings.chat.answered : item.outcome === 'cancelled' ? labels.unanswered : labels.readOnly
  return (
    <View style={styles.questionCard} accessibilityRole={requestHandle === undefined ? undefined : 'alert'}>
      <Header icon={item.outcome === 'answered' ? <Check size={18} color={colors.success} /> : <HelpCircle size={18} color={requestHandle === undefined ? colors.muted : colors.warning} strokeWidth={1.9} />}
        title={server === undefined ? labels.question : labels.form(server)} detail={state} />
      {message !== undefined && message.trim() !== '' && <Text selectable style={styles.permissionText}>{message}</Text>}
      {questions.map(question => {
        const answer = asked.answers?.find(({ id }) => id === question.id)
        return <View key={question.id} style={styles.questionBlock}>
          {question.header !== undefined && <Text style={styles.permissionScope}>{question.header}</Text>}
          <Text selectable style={styles.questionText}>{question.question}</Text>
          {requestHandle !== undefined && answer === undefined
            ? <Answer question={question} row={row} requestHandle={requestHandle} given={draftFor(draft, question.id)} disabled={sending !== undefined || (!!question.secret && !connected)} />
            : <Answered question={question} answer={answer} unsent={answer === undefined && !question.secret
              ? draft?.find(entry => entry.id === question.id && !entry.secret)?.custom : undefined} />}
        </View>
      })}
      {requestHandle !== undefined && <View style={styles.permissionActions}>
        <Button label={startsTurn ? labels.answerAndStart : strings.chat.submitAnswer} variant="inverse" onPressIn={() => { pressed.current = { startsTurn } }} onPress={submit}
          loading={sending === 'answers'} disabled={ready === undefined || sending !== undefined || !isReady} />
        {blocking && <Button label={labels.skip} variant="secondary" onPress={() => send({ decision: 'decline' })}
          loading={sending === 'decline'} disabled={sending !== undefined || !isReady} />}
      </View>}
    </View>
  )
}

function Answer({ question, row, requestHandle, given, disabled }: { question: CodexQuestion; row: string; requestHandle: string; given: CodexQuestionAnswer; disabled: boolean }) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  const labels = strings.codexAsks
  const { options, multiple, custom, secret, optional } = question
  const hint = [multiple && labels.several, optional && labels.optional, secret && labels.secret].filter(Boolean).join(' · ')
  return <>
    {hint !== '' && <Text style={styles.permissionScope}>{hint}</Text>}
    {options.map(option => <Option key={option.label} {...option} multiple={multiple} disabled={disabled}
      chosen={given.selected.includes(option.label)} onPress={() => chooseOption(requestHandle, question, option.label)} />)}
    {custom && <TextInput
      style={styles.questionCustom}
      accessibilityLabel={`${question.question} · ${labels.ownAnswer}`}
      placeholder={options.length === 0 ? labels.ownAnswer : labels.orOwnAnswer}
      placeholderTextColor={colors.muted}
      value={given.custom ?? ''}
      onChangeText={text => writeAnswer(requestHandle, question, text, row)}
      editable={!disabled}
      multiline={!secret}
      secureTextEntry={secret}
      autoCorrect={!secret}
      importantForAutofill={secret ? 'no' : 'auto'}
    />}
  </>
}

/** Until the PC goes on without an answer, as minutes and seconds. */
function useTimeLeft(endsAt: number | undefined): string | undefined {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (endsAt === undefined) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [endsAt])
  if (endsAt === undefined) return undefined
  const seconds = Math.max(0, Math.ceil((endsAt - now) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** All that was offered, what was chosen of it, and what the user has written. */
function Answered({ question, answer, unsent }: { question: CodexQuestion; answer: { text?: string } | undefined; unsent: string | undefined }) {
  const styles = useThemedStyles(createStyles)
  const labels = strings.codexAsks
  // The labels that were chosen stand first, each in a line of its own.
  let rest = answer?.text ?? ''
  const chosen = new Set<string>()
  const next = () => question.options.find(({ label }) => !chosen.has(label) && `${rest}\n`.startsWith(`${label}\n`))?.label
  for (let label = next(); label !== undefined; label = next()) {
    chosen.add(label)
    rest = rest.slice(label.length + 1)
  }
  const words = answer !== undefined && answer.text === undefined ? labels.secretGiven : rest.trim() === '' ? undefined : rest
  return <>
    {question.options.map(option => <Option key={option.label} {...option} multiple={question.multiple} disabled chosen={chosen.has(option.label)} />)}
    <Fact label={labels.answer} value={words} />
    <Fact label={labels.unsent} value={unsent?.trim()} />
  </>
}

function Option({ label, description, chosen, multiple, disabled, onPress }: {
  label: string
  description?: string
  chosen: boolean
  multiple?: true
  disabled: boolean
  onPress?: () => void
}) {
  const { colors } = useTheme()
  const styles = useThemedStyles(createStyles)
  // What was not chosen in a question that is over does not look like something to tap.
  const isOver = onPress === undefined && !chosen
  return <Pressable accessibilityRole={multiple ? 'checkbox' : 'radio'} accessibilityState={{ checked: chosen, disabled }} disabled={disabled}
    onPress={onPress} style={[styles.optionRow, chosen && styles.optionChosen, isOver && styles.optionOver]}>
    {isOver ? <View style={styles.optionBullet} />
      : <View style={[styles.optionDot, chosen && styles.optionDotChosen]}>{chosen && <Check size={11} color={colors.onPrimary ?? colors.white} strokeWidth={2.5} />}</View>}
    <View style={styles.permissionCopy}>
      <Text style={[styles.optionLabel, isOver && styles.optionLabelOver]}>{label}</Text>
      {description !== undefined && description.trim() !== '' && <Text style={styles.optionDescription}>{description}</Text>}
    </View>
  </Pressable>
}

function Header({ icon, title, detail }: { icon: ReactNode; title: string; detail: string }) {
  const styles = useThemedStyles(createStyles)
  return <View style={styles.permissionHeader}>
    <View style={styles.permissionIcon}>{icon}</View>
    <View style={styles.permissionHeaderCopy}>
      <Text style={styles.permissionTitle}>{title}</Text>
      <Text style={styles.permissionKind}>{detail}</Text>
    </View>
  </View>
}

function Fact({ label, value }: { label: string; value: string | undefined }) {
  const styles = useThemedStyles(createStyles)
  if (value === undefined || value === '') return null
  return <View>
    <Text style={styles.permissionScope}>{label}</Text>
    <Text selectable style={styles.permissionFact}>{value}</Text>
  </View>
}
