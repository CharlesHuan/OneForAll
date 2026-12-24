import { describe, expect, it, vi } from 'vitest'

vi.mock('react-native', () => ({}))
vi.mock('react-native-svg', () => ({ default: 'Svg', Path: 'Path' }))
vi.mock('../src/ui/pixel', async () => (await import('./mock-pixel')).pixelMock)

import { DARK_COLORS as colors } from '../src/ui/eva-theme'
import { StatusMark, type StatusMarkState } from '../src/ui/status-mark'

type Element = { type: unknown; props: Record<string, any> }
const render = (state: StatusMarkState) => (StatusMark as unknown as { type: (props: object) => Element }).type({ state, colors })

describe('StatusMark', () => {
  it.each([
    ['done', colors.success],
    ['failed', colors.danger],
    ['stopped', colors.muted],
    ['idle', colors.muted],
  ] as const)('draws %s in its colour', (state, color) => {
    const mark = render(state)
    expect(mark.type).toBe('Svg')
    expect(mark.props.children.props.fill).toBe(color)
  })

  it.each([
    ['busy', colors.primary],
    ['waiting', colors.muted],
  ] as const)('turns the ring while %s', (state, color) => {
    const mark = render(state)
    expect(mark.type).toBe('ActivityIndicator')
    expect(mark.props.color).toBe(color)
  })

  it('gives every state its own shape', () => {
    const shapes = (['done', 'failed', 'stopped', 'idle'] as const).map(state => render(state).props.children.props.d)
    expect(new Set(shapes).size).toBe(4)
  })
})
