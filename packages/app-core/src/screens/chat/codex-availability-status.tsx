import { EvaSyncStatusCapsule } from '../../ui/eva-chrome'
import { getEvaThemeSlice } from '../../ui/eva-theme'
import { useTheme } from '../../ui/theme-context'

/** The availability hook owns all checks; this only renders its current status. */
export function CodexAvailabilityStatus({ color, label }: {
  color: 'red' | 'green' | 'yellow'
  label: string
}) {
  const { evaColors } = getEvaThemeSlice(useTheme())
  return (
    <EvaSyncStatusCapsule
      status={color}
      label={label}
      theme={evaColors}
    />
  )
}
