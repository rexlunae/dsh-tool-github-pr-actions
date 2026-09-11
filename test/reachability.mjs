/**
 * Reachability test: exercise the real REST path and error mapping without
 * changing anything on GitHub. Every call here is designed to fail safely
 * (a nonexistent PR number, or local validation), so no state is touched.
 * The token is taken from the environment and never printed.
 */
import { apply } from '../lib/index.js'

function makeCtx() {
    const tools = {}
    apply({
        get: () => undefined,
        systemPrompt: { section() {} },
        tools: { register: t => { tools[t.name] = t } },
        on() {},
    }, { write: true, credentialRef: 'GITHUB_TOKEN', apiBaseURL: 'https://api.github.com', timeoutMs: 15000 })
    return tools
}

const tools = makeCtx()
const exec = { signal: undefined }

// 1) Local validation must reject a bad verdict before any network call.
try {
    await tools.github_pr_review.execute({ repo: 'rexlunae/simple-endian-rs', number: 1, event: 'bogus' }, exec)
    console.log('FAIL: bogus event was accepted')
    process.exit(1)
}
catch (error) {
    console.log('local validation (bad event):', error.message)
}

// 2) request_changes without a body must be rejected locally.
try {
    await tools.github_pr_review.execute({ repo: 'rexlunae/simple-endian-rs', number: 1, event: 'request_changes' }, exec)
    console.log('FAIL: request_changes without body was accepted')
    process.exit(1)
}
catch (error) {
    console.log('local validation (missing body):', error.message)
}

// 3) A nonexistent PR must map to the readable not-found message (no side effect).
try {
    await tools.github_pr_close.execute({ repo: 'rexlunae/simple-endian-rs', number: 999999 }, exec)
    console.log('FAIL: closing a nonexistent PR reported success')
    process.exit(1)
}
catch (error) {
    console.log('live 404 mapping:', error.message)
    if (!/not found/i.test(error.message)) {
        console.log('FAIL: 404 was not mapped to the not-found message')
        process.exit(1)
    }
}

// 4) A repository the token cannot see must also map cleanly.
try {
    await tools.github_pr_merge.execute({ repo: 'this-owner-does-not-exist-xyz/nope', number: 1, method: 'squash' }, exec)
    console.log('FAIL: merging a nonexistent repo reported success')
    process.exit(1)
}
catch (error) {
    console.log('live missing-repo mapping:', error.message)
}

console.log('REACHABILITY TEST PASSED')
