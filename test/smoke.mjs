/**
 * Local smoke test: load the plugin and assert it registers the six action
 * tools plus the approval gate, without booting the harness.
 */
import { apply, name, inject, GITHUB_PR_ACTION_TOOLS } from '../lib/index.js'

const registered = []
const sections = []
const listeners = []
const ctx = {
    get: () => undefined,
    systemPrompt: { section: s => sections.push(s) },
    tools: { register: t => registered.push(t) },
    on: (event, fn) => listeners.push({ event, fn }),
}

apply(ctx, {
    write: true,
    credentialRef: 'GITHUB_TOKEN',
    apiBaseURL: 'https://api.github.com',
    timeoutMs: 30000,
})

const names = registered.map(t => t.name).sort()
console.log('name:', name)
console.log('inject:', JSON.stringify(inject))
console.log('prompt sections:', sections.map(s => s.name))
console.log('tools registered:', names)
console.log('gate listeners:', listeners.map(l => l.event))
console.log('exported set:', [...GITHUB_PR_ACTION_TOOLS].sort())

const expected = [...GITHUB_PR_ACTION_TOOLS].sort()
const ok = JSON.stringify(names) === JSON.stringify(expected)
    && listeners.some(l => l.event === 'tools/pre-execute')
    && sections.some(s => s.name === 'tool:github-pr-actions')

// Every tool must declare a description, parameters, an output renderer, and execute.
for (const tool of registered) {
    if (typeof tool.description !== 'string' || tool.description === '') throw new Error(`${tool.name}: missing description`)
    if (tool.parameters === undefined) throw new Error(`${tool.name}: missing parameters`)
    if (typeof tool.execute !== 'function') throw new Error(`${tool.name}: missing execute`)
    if (tool.output === undefined || typeof tool.output.render !== 'function') throw new Error(`${tool.name}: missing output.render`)
}

// The gate must ask (not deny) for a known action tool and pass through others.
const gate = listeners.find(l => l.event === 'tools/pre-execute').fn
const asked = await gate({ name: 'github_pr_merge', arguments: { repo: 'a/b', number: 1, method: 'squash' } }, () => 'next')
const passthrough = await gate({ name: 'some_other_tool', arguments: {} }, () => 'next')
console.log('gate ask:', JSON.stringify(asked))
console.log('gate passthrough:', passthrough)
if (asked.kind !== 'ask') throw new Error('gate did not ask for github_pr_merge')
if (passthrough !== 'next') throw new Error('gate did not pass through an unrelated tool')

// write:false composes the package with guidance but no tools and no gate.
const offTools = []
const offListeners = []
apply({
    get: () => undefined,
    systemPrompt: { section: () => {} },
    tools: { register: t => offTools.push(t) },
    on: (e, f) => offListeners.push(e),
}, { write: false, credentialRef: 'GITHUB_TOKEN', apiBaseURL: 'https://api.github.com', timeoutMs: 30000 })
console.log('write=false tools:', offTools.length, 'listeners:', offListeners.length)
if (offTools.length !== 0 || offListeners.length !== 0) throw new Error('write=false must not register tools or the gate')

console.log(ok ? 'SMOKE TEST PASSED' : 'SMOKE TEST FAILED')
process.exit(ok ? 0 : 1)
