import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, LlmError, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KeypoolCredentialProvider } from '../src/provider.ts'
import type { Config } from '../src/config.ts'

const POOL = credentialRef('POOL')
const stop: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); vi.restoreAllMocks() })

class Adapter extends LlmAdapter {
  constructor(private readonly run: (options: GenerateOptions) => AsyncIterable<StreamChunk>) { super() }
  stream(options: GenerateOptions) { return this.run(options) }
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r }); return { promise, resolve } }

async function boot(run: (ctx: Context, options: GenerateOptions) => AsyncIterable<StreamChunk>, config: Partial<Omit<Config, 'disabled' | 'poolInfo'>> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'keypool-stream-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, '.credentials.yaml'), 'ONE: first-test-key\nTWO: second-test-key\n')
  const ctx = new Context()
  const pool = ctx.plugin(KeypoolCredentialProvider, { path: join(dir, '.credentials.yaml'), watch: false,
    pools: { POOL: { members: ['ONE', 'TWO'] } }, cooldownMs: 100, cooldownMaxMs: 1000, ...config })
  cleanup.push(async () => { await pool.dispose() })
  await pool
  const llm = ctx.plugin(LlmRuntime)
  cleanup.push(async () => { await llm.dispose() })
  await llm
  const unregister = ctx.llm.registerAdapter(['fixture'], new Adapter(options => run(ctx, options)))
  cleanup.push(async () => { unregister() })
  async function collect(model = 'ok', signal?: AbortSignal) {
    const chunks: StreamChunk[] = []
    for await (const chunk of ctx.llm.stream({ provider: 'fixture', model, messages: [], signal })) chunks.push(chunk)
    return chunks
  }
  return { ctx, pool, llm, collect }
}
describe('request-scoped LLM cooldown', () => {
  it('correlates concurrent out-of-order terminal failures to the selected member', async () => {
    const first = deferred(); const second = deferred(); const started = deferred(); const seen: string[] = []
    const { collect } = await boot(async function* (ctx, options) {
      seen.push((await ctx.credentials.resolve(POOL))!.value)
      if (options.model === 'slow') { started.resolve(); await first.promise; throw new LlmError('quota', 'QUOTA') }
      if (options.model === 'fast') { await second.promise; yield stop; return }
      yield stop
    })
    const slow = collect('slow'); await started.promise
    const fast = collect('fast'); second.resolve(); await fast; first.resolve(); await slow
    await collect(); await collect()
    expect(seen).toEqual(['first-test-key', 'second-test-key', 'second-test-key', 'second-test-key'])
  })

  it('returns recoverable feedback when all cool, honors capped retry-after, and admits one expiry probe', async () => {
    let now = 1000; vi.spyOn(Date, 'now').mockImplementation(() => now)
    let mode = 'quota'; let calls = 0; const started = deferred(); const release = deferred()
    const { collect } = await boot(async function* (ctx) {
      await ctx.credentials.resolve(POOL); calls++
      if (mode === 'quota') throw new LlmError('quota', 'QUOTA', { providerRetryAfterMs: 5000 })
      if (mode === 'probe') { started.resolve(); await release.promise }
      yield stop
    }, { pools: { POOL: { members: ['ONE'] } } })
    await collect(); const blocked = await collect()
    expect(blocked).toMatchObject([{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', providerRetryAfterMs: 1000 } } }])
    expect(JSON.stringify(blocked)).not.toContain('first-test-key'); expect(calls).toBe(1)
    now = 2000; mode = 'probe'; const probe = collect(); await started.promise
    const busy = await collect(); expect(busy).toMatchObject([{ reason: { failure: { code: 'RATE_LIMIT' } } }]); expect(calls).toBe(2)
    release.resolve(); await probe; mode = 'ok'; await collect(); expect(calls).toBe(3)
    mode = 'quota'; await collect(); now = 3000; await collect(); expect(calls).toBe(5)
    expect(await collect()).toMatchObject([{ reason: { failure: { code: 'RATE_LIMIT' } } }])
  })

  it.each(['TRANSPORT', 'TIMEOUT', 'AUTH', 'ABORTED'] as const)('does not cool %s errors', async code => {
    let calls = 0
    const { collect } = await boot(async function* (ctx) { await ctx.credentials.resolve(POOL); calls++; throw new LlmError('failure', code) }, { pools: { POOL: { members: ['ONE'] } } })
    await collect(); await collect(); expect(calls).toBe(2)
  })

  it('observes thrown middleware errors and releases the listener on disposal', async () => {
    const { ctx, collect, pool } = await boot(async function* () { yield stop })
    const provider = ctx.credentials
    const remove = ctx.on('llm/stream', async function* () {
      await provider.resolve(POOL); throw new LlmError('quota', 'QUOTA')
    })
    await expect(collect()).rejects.toMatchObject({ code: 'QUOTA' }); remove()
    expect(await provider.resolve(POOL)).toMatchObject({ value: 'second-test-key' })
    await pool.dispose()
    const removeAfter = ctx.on('llm/stream', async function* () { await provider.resolve(POOL); throw new LlmError('quota', 'QUOTA') })
    await expect(collect()).rejects.toMatchObject({ code: 'QUOTA' }); removeAfter()
    // No listener remains: the second member has not been cooled.
    expect(await provider.resolve(POOL)).toMatchObject({ value: 'second-test-key' })
  })

  it('can disable cooling without disabling rotation', async () => {
    let calls = 0
    const { collect } = await boot(async function* (ctx) { await ctx.credentials.resolve(POOL); calls++; throw new LlmError('quota', 'QUOTA') }, { cooldownEnabled: false, pools: { POOL: { members: ['ONE'] } } })
    await collect(); await collect(); expect(calls).toBe(2)
  })
})
