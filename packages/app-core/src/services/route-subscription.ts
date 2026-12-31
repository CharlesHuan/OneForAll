import { randomChallenge } from '@dsh-remote/crypto'
import { readHubProfile, reviewRequired } from './route-file'
import { backupUrls, expandsCredentialScope, type RouteSettings } from './server-route'

/** Refresh via the already registered primary. No endpoint from the downloaded
 * profile is contacted here. Changed login scopes need an explicit file import. */
export async function refreshSubscribedRoutes(
  current: RouteSettings, request: (nonce: string) => Promise<unknown>,
): Promise<RouteSettings> {
  if (!current.subscription) return current
  const nonce = randomChallenge()
  const next = readHubProfile(await request(nonce), current, nonce)
  if (next.baseUrl !== current.baseUrl ||
      [current.baseUrl, ...backupUrls(current)].some(url => expandsCredentialScope(current, next, url)) ||
      next.paths!.some(path => current.paths?.some(old => old.url === path.url && old.realm !== path.realm))) {
    reviewRequired()
  }
  return JSON.stringify(next) === JSON.stringify(current) ? current : next
}
