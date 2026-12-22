// An upload is bound to one carrier. Do not replace a healthy connection
// just because a preferred LAN route becomes reachable during a transfer.
let activeBatches = 0

export function hasWorkspaceUpload(): boolean { return activeBatches > 0 }

export async function withWorkspaceUpload<T>(upload: () => Promise<T>): Promise<T> {
  activeBatches++
  try { return await upload() } finally { activeBatches-- }
}
