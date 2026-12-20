/**
 * Which public commit a live service runs, so anyone can tie it to reviewed code on GitHub. Railway and
 * Vercel build from github.com/qwoopfun/qwoop and say which commit and which repository they built.
 * A build from anywhere else (the private repository, a fork, a local build) shows nothing: a commit
 * that is not in the public repository would be a dead link at best and a private id at worst.
 */

/** The public repository the live services are built from. */
export const PUBLIC_REPO = { owner: 'qwoopfun', name: 'qwoop' } as const

/** A commit's page in the public repository. */
export const publicCommitUrl = (sha: string): string => `https://github.com/${PUBLIC_REPO.owner}/${PUBLIC_REPO.name}/commit/${sha}`

/** Whether `v` is a full commit id (40 lowercase hex). */
export const isCommitSha = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v)

/**
 * The public commit a build says it is, or undefined: the commit must be a full id and the repository
 * qwoopfun/qwoop (its owner and name as the host gives them, case ignored).
 */
export function publicCommit(sha: string | undefined, owner: string | undefined, repo: string | undefined): string | undefined {
  const s = (sha ?? '').trim().toLowerCase()
  if (!isCommitSha(s)) return undefined
  if ((owner ?? '').trim().toLowerCase() !== PUBLIC_REPO.owner || (repo ?? '').trim().toLowerCase() !== PUBLIC_REPO.name) return undefined
  return s
}

/** The public commit of a Railway build (the API, the indexer). */
export const railwayCommit = (env: Record<string, string | undefined>): string | undefined => publicCommit(env.RAILWAY_GIT_COMMIT_SHA, env.RAILWAY_GIT_REPO_OWNER, env.RAILWAY_GIT_REPO_NAME)

/** The public commit of a Vercel build (the site). */
export const vercelCommit = (env: Record<string, string | undefined>): string | undefined => publicCommit(env.VERCEL_GIT_COMMIT_SHA, env.VERCEL_GIT_REPO_OWNER, env.VERCEL_GIT_REPO_SLUG)
