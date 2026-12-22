import { createContext, useContext } from 'react'

/** A user opens transcript detail to read in place instead of following new layout height. */
const TranscriptDisclosureContext = createContext<() => void>(() => undefined)

export const TranscriptDisclosureProvider = TranscriptDisclosureContext.Provider

export function useTranscriptDisclosure(): () => void {
  return useContext(TranscriptDisclosureContext)
}
