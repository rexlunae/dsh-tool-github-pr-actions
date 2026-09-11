/**
 * `dsh-tool-github-pr-actions` — GitHub pull-request ACTION tools for DeepSeek
 * Harness.
 *
 * The shipped `dsh-tool-github` suite covers searching, reading, and creating
 * issues/PRs, but it has no tool for the review actions a reviewer actually
 * performs: approving, requesting changes, leaving inline review comments,
 * merging, closing/reopening, or updating a stale branch. This package adds
 * exactly those, as model-facing tools.
 *
 * Every tool talks to the GitHub REST API directly, resolving its token from
 * the credentials seam at call time (so a reconnect or token rotation reaches
 * the next call without a restart) and falling back to the configured
 * environment variable. Writes are approval-gated: each one asks through
 * `tools/pre-execute`, and a denial is a model-visible refusal, never an
 * exception.
 *
 * The credential reference and API base URL default to the same values the
 * `dsh-github-rest` provider uses, so a GitHub account connected through
 * `dsh-github-connect` (Device Flow, stored under `GITHUB_TOKEN`) is reused as
 * is. GitHub Enterprise Server deployments set `apiBaseURL`.
 *
 * NO default export — the dsh Loader drops `inject` from default-exported
 * function plugins.
 * @module dsh-tool-github-pr-actions
 */
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Cordis plugin name. */
export const name = 'tool-github-pr-actions'

/** Required services; the credentials seam stays optional (env fallback). */
export const inject = ['tools', 'systemPrompt']

/** Config schema (see {@link Config} for field semantics). */
export const Config = z.object({
    write: z.boolean().default(true),
    credentialRef: z.string().default('GITHUB_TOKEN'),
    apiBaseURL: z.string().default('https://api.github.com'),
    timeoutMs: z.number().default(30000),
})

/** Model-facing verdict names → GitHub review events. */
const REVIEW_EVENTS = {
    approve: 'APPROVE',
    request_changes: 'REQUEST_CHANGES',
    comment: 'COMMENT',
}
/** Accepted merge strategies. */
const MERGE_METHODS = ['merge', 'squash', 'rebase']
/** Accepted update-branch strategies. */
const UPDATE_METHODS = ['merge', 'rebase']
/** Accepted diff sides for an inline review comment. */
const DIFF_SIDES = ['LEFT', 'RIGHT']
/** The gated tool names, exported so hosts and tests can recognize the set. */
export const GITHUB_PR_ACTION_TOOLS = new Set([
    'github_pr_review',
    'github_pr_review_comment',
    'github_pr_merge',
    'github_pr_close',
    'github_pr_reopen',
    'github_pr_update_branch',
])

/**
 * Parse the model-facing `owner/repo` argument.
 * @param repo - the raw argument.
 * @returns the repo parts.
 */
function parseRepoInput(repo) {
    const match = /^([^/\s]+)\/([^/\s]+)$/.exec(repo.trim())
    if (match === null)
        throw new Error(`repo must be "owner/repo", got "${repo}"`)
    return { owner: match[1], repo: match[2] }
}

/** The `owner/repo` display label of a parsed repo. */
function repoLabel(repo) {
    return `${repo.owner}/${repo.repo}`
}

/** First line of a body, hard-capped for approval prompts and titles. */
function preview(text, max = 120) {
    if (text === undefined || text.trim() === '')
        return ''
    const line = text.trim().split('\n', 1)[0]
    return line.length > max ? `${line.slice(0, max)}…` : line
}

/** Read one string argument defensively (pre-validation raw args). */
function argString(args, key) {
    if (typeof args !== 'object' || args === null)
        return undefined
    const value = args[key]
    return typeof value === 'string' ? value : undefined
}

/** Read one number argument defensively (pre-validation raw args). */
function argNumber(args, key) {
    if (typeof args !== 'object' || args === null)
        return undefined
    const value = args[key]
    return typeof value === 'number' ? value : undefined
}

/**
 * Resolve the GitHub token: the credentials seam first (per call, never
 * cached), then the process environment. Returns undefined while unconfigured.
 * @param ctx - plugin context.
 * @param ref - the credential reference.
 * @returns the token, or undefined.
 */
async function resolveToken(ctx, ref) {
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
        try {
            const resolved = await credentials.resolve(ref)
            if (resolved !== undefined && typeof resolved.value === 'string' && resolved.value !== '')
                return resolved.value
        }
        catch {
            // Fall through to the environment: a seam failure must not mask a
            // perfectly usable env token.
        }
    }
    const env = process.env[ref]
    return typeof env === 'string' && env !== '' ? env : undefined
}

/**
 * Translate a non-2xx GitHub response into the message a model can act on.
 * @param status - the HTTP status.
 * @param headers - the response headers.
 * @param payload - the parsed JSON body, when any.
 * @param path - the request path, for the diagnostic.
 * @returns the error to throw.
 */
function httpError(status, headers, payload, path) {
    const message = typeof payload === 'object' && payload !== null && typeof payload.message === 'string'
        ? payload.message
        : undefined
    if (status === 401)
        return new Error('GitHub credential is missing or was rejected (401). Ask the user to reconnect GitHub in Settings → Plugins (or set the token env var), then retry.')
    if (status === 403 || status === 429) {
        const remaining = headers.get('x-ratelimit-remaining')
        const retryAfter = headers.get('retry-after')
        if (remaining === '0' || retryAfter !== null) {
            const seconds = retryAfter === null ? undefined : Number(retryAfter)
            const wait = seconds === undefined || !Number.isFinite(seconds) ? 'a moment' : `~${Math.max(1, Math.ceil(seconds))}s`
            return new Error(`GitHub rate limit hit. Wait ${wait} and retry.${message === undefined ? '' : ` (${message})`}`)
        }
        return new Error(`GitHub refused the request (403): ${message ?? 'the token may lack the required scope or the repository ruleset blocks this action.'}`)
    }
    if (status === 404)
        return new Error(`GitHub resource not found (404) for ${path}: check the owner/repo and number, or the token may lack access.`)
    if (status === 422) {
        const details = typeof payload === 'object' && payload !== null && Array.isArray(payload.errors)
            ? payload.errors.map(entry => (entry !== null && typeof entry === 'object' && typeof entry.message === 'string' ? entry.message : undefined)).filter(Boolean).join('; ')
            : ''
        return new Error(`GitHub rejected the request (422): ${message ?? 'invalid arguments'}${details === '' ? '' : ` — ${details}`}`)
    }
    return new Error(`GitHub request failed (${status}) for ${path}${message === undefined ? '' : `: ${message}`}`)
}

/**
 * Run one authenticated GitHub REST call.
 * @param ctx - plugin context.
 * @param config - resolved plugin config.
 * @param method - HTTP method.
 * @param path - API path below the configured base URL.
 * @param body - optional JSON body.
 * @param signal - the tool execution signal.
 * @returns the parsed JSON body, or undefined for an empty response.
 */
async function githubRequest(ctx, config, method, path, body, signal) {
    const token = await resolveToken(ctx, config.credentialRef)
    if (token === undefined)
        throw new Error(`GitHub credential "${config.credentialRef}" is not configured. Ask the user to connect GitHub in Settings → Plugins, or set ${config.credentialRef}, then retry.`)
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    if (signal !== undefined) {
        if (signal.aborted)
            controller.abort()
        else
            signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(), config.timeoutMs)
    let response
    try {
        response = await fetch(`${config.apiBaseURL}${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': '2022-11-28',
                'User-Agent': 'dsh-tool-github-pr-actions',
                ...body === undefined ? {} : { 'Content-Type': 'application/json' },
            },
            ...body === undefined ? {} : { body: JSON.stringify(body) },
            signal: controller.signal,
        })
    }
    catch (error) {
        if (controller.signal.aborted)
            throw new Error(`GitHub request to ${path} was aborted (timeout after ${config.timeoutMs}ms, or the turn was cancelled).`)
        throw error
    }
    finally {
        clearTimeout(timer)
        if (signal !== undefined)
            signal.removeEventListener('abort', onAbort)
    }
    const text = await response.text()
    let payload
    try {
        payload = text === '' ? undefined : JSON.parse(text)
    }
    catch {
        payload = undefined
    }
    if (!response.ok)
        throw httpError(response.status, response.headers, payload, path)
    return payload
}

/** Approval reasons per action tool: target, verdict, and body preview. */
const APPROVAL_REASONS = {
    github_pr_review: args => `Submit a ${argString(args, 'event') ?? '?'} review on GitHub PR ${argString(args, 'repo') ?? '?'}#${argNumber(args, 'number') ?? '?'}${preview(argString(args, 'body')) === '' ? '' : `: ${preview(argString(args, 'body'))}`}`,
    github_pr_review_comment: args => `Leave an inline review comment on GitHub PR ${argString(args, 'repo') ?? '?'}#${argNumber(args, 'number') ?? '?'} (${argString(args, 'path') ?? '?'}:${argNumber(args, 'line') ?? '?'}): ${preview(argString(args, 'body'))}`,
    github_pr_merge: args => `Merge GitHub PR ${argString(args, 'repo') ?? '?'}#${argNumber(args, 'number') ?? '?'} (${argString(args, 'method') ?? 'squash'})`,
    github_pr_close: args => `Close GitHub PR ${argString(args, 'repo') ?? '?'}#${argNumber(args, 'number') ?? '?'}`,
    github_pr_reopen: args => `Reopen GitHub PR ${argString(args, 'repo') ?? '?'}#${argNumber(args, 'number') ?? '?'}`,
    github_pr_update_branch: args => `Update branch of GitHub PR ${argString(args, 'repo') ?? '?'}#${argNumber(args, 'number') ?? '?'} from its base`,
}

/**
 * Gate every action tool behind the approval waterfall. The registry resolves
 * `ask` through the optional approval seam: `allowed-once` proceeds, anything
 * else materializes a refusal result the model can read and continue from.
 * @param ctx - the preset's plugin context (listener rides its fiber).
 */
export function installPrActionApprovalGate(ctx) {
    ctx.on('tools/pre-execute', function (exec, next) {
        const reason = APPROVAL_REASONS[exec.name]
        if (reason === undefined)
            return next()
        return Promise.resolve({ kind: 'ask', reason: reason(exec.arguments) })
    })
}

/** Shared text output renderer for the simple action tools. */
function textOutput(properties, text) {
    return {
        schema: {
            type: 'object',
            additionalProperties: false,
            properties,
        },
        render: (_args, value) => [{ type: 'text', text: text(value) }],
    }
}

/**
 * Register the pull-request action tools.
 * @param ctx - context carrying `ctx.tools`.
 * @param config - resolved plugin config.
 */
export function applyGitHubPrActionTools(ctx, config) {
    ctx.tools.register(defineTool({
        name: 'github_pr_review',
        description: 'Submit a review on a GitHub pull request: approve, request changes, or leave a review comment. The user is asked to approve before it is submitted.',
        parameters: {
            repo: { type: 'string', required: true, description: 'Repository as owner/repo.' },
            number: { type: 'integer', required: true, description: 'Pull request number.' },
            event: { type: 'string', required: true, enum: ['approve', 'request_changes', 'comment'], description: 'Review verdict: approve, request_changes, or comment (a review without a verdict).' },
            body: { type: 'string', description: 'Review body (markdown). Required for request_changes and comment.' },
        },
        output: textOutput({
            repo: { type: 'string', required: true },
            number: { type: 'integer', required: true },
            event: { type: 'string', required: true },
            state: { type: 'string' },
            url: { type: 'string' },
        }, value => `Submitted ${value.event} review on ${value.repo}#${value.number}${value.state === undefined ? '' : ` (${value.state})`}${value.url === undefined ? '' : `\n${value.url}`}`),
        timeoutMs: config.timeoutMs,
        async execute(args, exec) {
            const repo = parseRepoInput(args.repo)
            const event = REVIEW_EVENTS[args.event]
            if (event === undefined)
                throw new Error(`event must be one of approve, request_changes, comment; got "${args.event}"`)
            if ((event === 'REQUEST_CHANGES' || event === 'COMMENT') && (args.body === undefined || args.body.trim() === ''))
                throw new Error(`body is required for a ${args.event} review`)
            const review = await githubRequest(ctx, config, 'POST', `/repos/${repo.owner}/${repo.repo}/pulls/${args.number}/reviews`, {
                event,
                ...args.body === undefined ? {} : { body: args.body },
            }, exec.signal)
            return {
                repo: repoLabel(repo),
                number: args.number,
                event: args.event,
                ...review !== null && typeof review === 'object' && typeof review.state === 'string' ? { state: review.state } : {},
                ...review !== null && typeof review === 'object' && typeof review.html_url === 'string' ? { url: review.html_url } : {},
            }
        },
        presentCall: args => ({
            card: 'generic',
            title: `Review GitHub PR ${args.repo}#${args.number}: ${args.event}`,
            kind: 'edit',
            rawInput: args.body,
        }),
    }))

    ctx.tools.register(defineTool({
        name: 'github_pr_review_comment',
        description: 'Leave an inline review comment on a specific file and line of a GitHub pull request diff. The user is asked to approve before it is posted.',
        parameters: {
            repo: { type: 'string', required: true, description: 'Repository as owner/repo.' },
            number: { type: 'integer', required: true, description: 'Pull request number.' },
            body: { type: 'string', required: true, description: 'Comment body (markdown).' },
            path: { type: 'string', required: true, description: 'File path in the repository, relative to the root (no leading slash).' },
            line: { type: 'integer', required: true, description: 'Line number in the file the comment attaches to.' },
            side: { type: 'string', enum: DIFF_SIDES, description: 'Which side of the diff the line refers to: RIGHT (new code, default) or LEFT (old code).' },
            commit_id: { type: 'string', description: 'Commit SHA to anchor the comment to. Defaults to the pull request head.' },
        },
        output: textOutput({
            repo: { type: 'string', required: true },
            number: { type: 'integer', required: true },
            path: { type: 'string', required: true },
            line: { type: 'integer', required: true },
            url: { type: 'string' },
        }, value => `Left an inline review comment on ${value.repo}#${value.number} at ${value.path}:${value.line}${value.url === undefined ? '' : `\n${value.url}`}`),
        timeoutMs: config.timeoutMs,
        async execute(args, exec) {
            const repo = parseRepoInput(args.repo)
            if (args.body.trim() === '')
                throw new Error('body must not be empty')
            const comment = await githubRequest(ctx, config, 'POST', `/repos/${repo.owner}/${repo.repo}/pulls/${args.number}/comments`, {
                body: args.body,
                path: args.path,
                line: args.line,
                side: args.side ?? 'RIGHT',
                ...args.commit_id === undefined ? {} : { commit_id: args.commit_id },
            }, exec.signal)
            return {
                repo: repoLabel(repo),
                number: args.number,
                path: args.path,
                line: args.line,
                ...comment !== null && typeof comment === 'object' && typeof comment.html_url === 'string' ? { url: comment.html_url } : {},
            }
        },
        presentCall: args => ({
            card: 'generic',
            title: `Inline review comment on ${args.repo}#${args.number} ${args.path}:${args.line}`,
            kind: 'edit',
            rawInput: args.body,
        }),
    }))

    ctx.tools.register(defineTool({
        name: 'github_pr_merge',
        description: 'Merge a GitHub pull request with the chosen strategy. The user is asked to approve before it is merged; a merge that GitHub refuses (conflicts, required checks, branch protection) comes back as a readable error.',
        parameters: {
            repo: { type: 'string', required: true, description: 'Repository as owner/repo.' },
            number: { type: 'integer', required: true, description: 'Pull request number.' },
            method: { type: 'string', enum: MERGE_METHODS, description: 'Merge strategy: merge, squash (default), or rebase.' },
            commit_title: { type: 'string', description: 'Title for the merge commit (merge and squash only).' },
            commit_message: { type: 'string', description: 'Extra detail for the merge commit message.' },
        },
        output: textOutput({
            repo: { type: 'string', required: true },
            number: { type: 'integer', required: true },
            merged: { type: 'boolean', required: true },
            method: { type: 'string', required: true },
            sha: { type: 'string' },
            message: { type: 'string' },
        }, value => value.merged
            ? `Merged ${value.repo}#${value.number} with ${value.method}${value.sha === undefined ? '' : ` — ${value.sha}`}`
            : `GitHub did not merge ${value.repo}#${value.number}: ${value.message ?? 'unknown reason'}`),
        timeoutMs: config.timeoutMs,
        async execute(args, exec) {
            const repo = parseRepoInput(args.repo)
            const method = args.method ?? 'squash'
            if (!MERGE_METHODS.includes(method))
                throw new Error(`method must be one of ${MERGE_METHODS.join(', ')}; got "${method}"`)
            const result = await githubRequest(ctx, config, 'PUT', `/repos/${repo.owner}/${repo.repo}/pulls/${args.number}/merge`, {
                merge_method: method,
                ...args.commit_title === undefined ? {} : { commit_title: args.commit_title },
                ...args.commit_message === undefined ? {} : { commit_message: args.commit_message },
            }, exec.signal)
            return {
                repo: repoLabel(repo),
                number: args.number,
                merged: result !== null && typeof result === 'object' && result.merged === true,
                method,
                ...result !== null && typeof result === 'object' && typeof result.sha === 'string' ? { sha: result.sha } : {},
                ...result !== null && typeof result === 'object' && typeof result.message === 'string' ? { message: result.message } : {},
            }
        },
        presentCall: args => ({
            card: 'generic',
            title: `Merge GitHub PR ${args.repo}#${args.number} (${args.method ?? 'squash'})`,
            kind: 'edit',
            rawInput: args,
        }),
    }))

    /** Shared builder for the state-flip tools (close / reopen). */
    const stateTool = (toolName, state, verb) => defineTool({
        name: toolName,
        description: `${verb} a GitHub pull request. The user is asked to approve before the state changes.`,
        parameters: {
            repo: { type: 'string', required: true, description: 'Repository as owner/repo.' },
            number: { type: 'integer', required: true, description: 'Pull request number.' },
        },
        output: textOutput({
            repo: { type: 'string', required: true },
            number: { type: 'integer', required: true },
            state: { type: 'string', required: true },
            url: { type: 'string' },
        }, value => `${value.state === 'closed' ? 'Closed' : 'Reopened'} ${value.repo}#${value.number}${value.url === undefined ? '' : `\n${value.url}`}`),
        timeoutMs: config.timeoutMs,
        async execute(args, exec) {
            const repo = parseRepoInput(args.repo)
            const pullRequest = await githubRequest(ctx, config, 'PATCH', `/repos/${repo.owner}/${repo.repo}/pulls/${args.number}`, { state }, exec.signal)
            return {
                repo: repoLabel(repo),
                number: args.number,
                state,
                ...pullRequest !== null && typeof pullRequest === 'object' && typeof pullRequest.html_url === 'string' ? { url: pullRequest.html_url } : {},
            }
        },
        presentCall: args => ({
            card: 'generic',
            title: `${verb} GitHub PR ${args.repo}#${args.number}`,
            kind: 'edit',
            rawInput: args,
        }),
    })
    ctx.tools.register(stateTool('github_pr_close', 'closed', 'Close'))
    ctx.tools.register(stateTool('github_pr_reopen', 'open', 'Reopen'))

    ctx.tools.register(defineTool({
        name: 'github_pr_update_branch',
        description: 'Update a GitHub pull request branch from its base branch, so a stale PR picks up the latest base commits. The user is asked to approve before it runs.',
        parameters: {
            repo: { type: 'string', required: true, description: 'Repository as owner/repo.' },
            number: { type: 'integer', required: true, description: 'Pull request number.' },
            method: { type: 'string', enum: UPDATE_METHODS, description: 'How to update: merge (default) or rebase, when the repository allows it.' },
        },
        output: textOutput({
            repo: { type: 'string', required: true },
            number: { type: 'integer', required: true },
            message: { type: 'string' },
            url: { type: 'string' },
        }, value => `Updated the branch of ${value.repo}#${value.number}${value.message === undefined ? '' : ` — ${value.message}`}${value.url === undefined ? '' : `\n${value.url}`}`),
        timeoutMs: config.timeoutMs,
        async execute(args, exec) {
            const repo = parseRepoInput(args.repo)
            const result = await githubRequest(ctx, config, 'PUT', `/repos/${repo.owner}/${repo.repo}/pulls/${args.number}/update-branch`, {
                ...args.method === undefined ? {} : { update_method: args.method },
            }, exec.signal)
            return {
                repo: repoLabel(repo),
                number: args.number,
                ...result !== null && typeof result === 'object' && typeof result.message === 'string' ? { message: result.message } : {},
                ...result !== null && typeof result === 'object' && typeof result.url === 'string' ? { url: result.url } : {},
            }
        },
        presentCall: args => ({
            card: 'generic',
            title: `Update branch of GitHub PR ${args.repo}#${args.number}`,
            kind: 'edit',
            rawInput: args,
        }),
    }))
}

/**
 * Register the pull-request action suite: prompt guidance, the action tools
 * (when `write` is on), and their approval gate.
 * @param ctx - plugin context carrying `ctx.tools` and `ctx.systemPrompt`.
 * @param config - resolved plugin config.
 */
export function apply(ctx, config) {
    const resolved = config
    if (!Number.isInteger(resolved.timeoutMs) || resolved.timeoutMs < 1)
        throw new Error('tool-github-pr-actions: timeoutMs must be a positive integer')
    ctx.systemPrompt.section({
        name: 'tool:github-pr-actions',
        order: 116,
        text: 'GitHub pull-request action tools are available: github_pr_review (approve / request_changes / comment), github_pr_review_comment (inline diff comment), github_pr_merge, github_pr_close, github_pr_reopen, and github_pr_update_branch. Each changes state on GitHub and asks the user to approve first; a denial is an answer, not an error. Read the PR and its thread with github_pr_read and github_issue_read before acting on it.',
    })
    if (resolved.write) {
        applyGitHubPrActionTools(ctx, resolved)
        installPrActionApprovalGate(ctx)
    }
}
