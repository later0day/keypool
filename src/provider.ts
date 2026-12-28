/**
 * Key-pool credentials provider: a thin rotation over the file-backed provider.
 *
 * A *pool reference* is the name an adapter asks for (for example
 * `QWEN_API_KEY`); its *members* are the concrete stored references the pool
 * rotates over (for example `QWEN_API_KEY_1` … `QWEN_API_KEY_8`), each held in
 * the same `$DSH_HOME/.credentials.yaml` document the base provider owns. On
 * every resolution of a pool reference this provider picks one member by the
 * pool's policy and resolves *that* member through the inherited file backend;
 * everything that is not a declared pool reference — resolution, description,
 * writes, hot reload, disposal — is the base provider's behavior unchanged.
 *
 * Rotation lives here rather than in an LLM adapter because the credentials
 * seam is resolved once per operation: a consumer that re-reads its key at each
 * request automatically sees the next member, with no adapter change and no
 * access to any adapter-private state.
 * @module @deepseek-ai/dsh-credentials-keypool
 */

import type { Context } from '@deepseek-ai/cordis'
import { AsyncLocalStorage } from 'node:async_hooks'
import { LlmError, type LlmFailure, type StreamChunk } from '@deepseek-ai/dsh-llm'
// Type-only: brings the `@deepseek-ai/cordis` Context augmentation
// (`settings: SettingsForms`) into scope so `ctx.settings` type-checks.
import type {} from '@deepseek-ai/dsh-settings'
import { LocalCredentialProvider } from '@deepseek-ai/dsh-credentials-local'
import type { CredentialInfo, CredentialRef, ResolvedCredential } from '@deepseek-ai/dsh-credentials'
import { Config, resolvePools } from './config.ts'
import type { PoolSpec } from './types.ts'
import { pickMember } from './pick.ts'
import { getDisabledMembers } from './host/settings.ts'

interface Cooldown { until: number; probe?: RequestState }
interface Selection { member: CredentialRef; cooldown?: Cooldown }
interface RequestState { selections: Map<CredentialRef, Selection> }

/**
 * Rotating credentials provider. Subclasses the file-backed provider and
 * intercepts only the pool references named in {@link Config.pools}; all other
 * references, and all storage, defer to the base implementation.
 */
export class KeypoolCredentialProvider extends LocalCredentialProvider {
  /** Config schema: the file-backed fields plus the declarative pool map. */
  static override Config = Config

  /** Declared pools keyed by pool reference; empty leaves the provider inert. */
  private readonly pools: Record<string, PoolSpec>
  /** The plugin's resolved Config (stored by the base constructor), read for the volatile `disabled` field at each resolution. */
  declare config: Config
  /**
   * Per-pool round-robin cursor, in memory only. It starts at zero every boot:
   * which member a fresh process begins on carries no meaning, only that
   * successive resolutions advance, so there is nothing to persist.
   */
  private readonly cursors = new Map<string, number>()
  private readonly requests = new AsyncLocalStorage<RequestState>()
  private readonly cooldowns = new Map<CredentialRef, Cooldown>()

  constructor(ctx: Context, config: Config) {
    super(ctx, config)
    this.pools = resolvePools(config.pools)
    if ((config.cooldownMaxMs ?? 3600000) < (config.cooldownMs ?? 60000)) {
      throw new Error('credentials-keypool: cooldownMaxMs must be at least cooldownMs')
    }
    if (config.cooldownEnabled !== false) {
      ctx.inject(['llm'], (child) => {
        child.on('llm/stream', (options, next) => this.observe(next, options.signal))
      })
    }
    ctx.inject(['settings'], (child) => {
      child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
      const poolInfoValue = Object.entries(this.pools).map(([name, spec]) => ({
        name,
        policy: spec.policy,
        memberCount: spec.members.length,
        members: spec.members.map(m => String(m)),
      }))
      void child.settings.update('@deepseek-ai/dsh-credentials-keypool', { poolInfo: poolInfoValue }).catch(() => {})
    })
  }

  /**
   * The declared pool for a reference, or `undefined` when the reference is not
   * a pool and must pass straight through to the base provider.
   * @param ref - the reference an adapter asked for.
   * @returns the pool declaration, or `undefined`.
   */
  private poolFor(ref: CredentialRef): PoolSpec | undefined {
    return Object.prototype.hasOwnProperty.call(this.pools, ref) ? this.pools[ref] : undefined
  }

  /**
   * Pick the next member of a pool and advance its cursor. The picked member is
   * what the base provider then resolves or describes.
   * @param ref - the pool reference.
   * @param spec - its declaration.
   * @returns the chosen member reference.
   */
  private nextMember(ref: CredentialRef, spec: PoolSpec): CredentialRef {
    const request = this.requests.getStore()
    const existing = request?.selections.get(ref)
    if (existing !== undefined) return existing.member
    const cursor = this.cursors.get(ref) ?? 0
    const disabled = getDisabledMembers(this.config)
    const now = Date.now()
    const available = spec.members.filter(member => {
      const state = this.cooldowns.get(member)
      return !disabled.has(member) && (state === undefined
        || (state.until <= now && state.probe === undefined && request !== undefined))
    })
    if (available.length === 0) {
      const delay = Math.max(1, Math.min(...spec.members.map(member =>
        Math.max(1, (this.cooldowns.get(member)?.until ?? now + (this.config.cooldownMs ?? 60000)) - now))))
      throw new LlmError('credentials-keypool: no eligible pool member; retry after the cooldown or enable a member', 'RATE_LIMIT', { providerRetryAfterMs: delay })
    }
    const { ref: member, nextCursor } = pickMember({ ...spec, members: available }, cursor)
    this.cursors.set(ref, nextCursor)
    const cooldown = this.cooldowns.get(member)
    if (request !== undefined) {
      if (cooldown !== undefined) cooldown.probe = request
      request.selections.set(ref, { member, cooldown })
    }
    return member
  }

  private observe(next: () => AsyncIterable<StreamChunk>, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    const request: RequestState = { selections: new Map() }
    const owner = this
    return (async function* () {
      let success = false
      let failure: LlmFailure | undefined
      // Async generators execute lazily: scope creation AND every iterator step.
      let iterator: AsyncIterator<StreamChunk> | undefined
      try {
        iterator = owner.requests.run(request, () => next()[Symbol.asyncIterator]())
        while (true) {
          const activeIterator = iterator
          const item = await owner.requests.run(request, () => activeIterator.next())
          if (item.done) break
          if (item.value.type === 'finish') {
            const reason = item.value.reason
            if (reason.kind === 'error') failure = reason.failure
            else if (reason.kind !== 'aborted') success = true
          }
          // Apply feedback before exposing a terminal chunk to an early-returning consumer.
          if (failure !== undefined && !signal?.aborted) owner.cool(request, failure)
          yield item.value
        }
      } catch (error) {
        success = false
        if (error instanceof LlmError && !signal?.aborted) owner.cool(request, error.failure)
        throw error
      } finally {
        try {
          const activeIterator = iterator
          await owner.requests.run(request, () => activeIterator?.return?.())
        } finally {
          for (const selection of request.selections.values()) {
            const state = owner.cooldowns.get(selection.member)
            if (state !== selection.cooldown || state?.probe !== request) continue
            if (success && failure === undefined && !signal?.aborted) owner.cooldowns.delete(selection.member)
            else state.probe = undefined
          }
        }
      }
    })()
  }

  private cool(request: RequestState, failure: LlmFailure): void {
    if (failure.code !== 'QUOTA' && failure.code !== 'RATE_LIMIT') return
    // Multiple distinct credentials in one stream have ambiguous attribution.
    const members = new Set([...request.selections.values()].map(selection => selection.member))
    if (members.size !== 1) return
    const duration = Math.min(this.config.cooldownMaxMs ?? 3600000,
      Math.max(this.config.cooldownMs ?? 60000, failure.providerRetryAfterMs ?? 0))
    for (const member of members) {
      const until = Math.max(this.cooldowns.get(member)?.until ?? 0, Date.now() + duration)
      this.cooldowns.set(member, { until })
    }
  }

  override resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    const spec = this.poolFor(ref)
    if (spec === undefined) return super.resolve(ref)
    return super.resolve(this.nextMember(ref, spec))
  }

  override describe(ref: CredentialRef): Promise<CredentialInfo> {
    const spec = this.poolFor(ref)
    if (spec === undefined) return super.describe(ref)
    return this.describePool(spec)
  }

  /**
   * Describe a pool without advancing its cursor: the pool is configured when
   * any member is, sourced from the first configured member, and never
   * writable — a pool reference maps to no single stored slot, so
   * {@link set}/{@link unset} reject it and `writable` reports that. Member
   * topology is not surfaced through {@link CredentialInfo}; a configuration
   * surface inspects individual member references directly.
   * @param spec - the pool declaration.
   * @returns the aggregate description.
   */
  private async describePool(spec: PoolSpec): Promise<CredentialInfo> {
    // One base describe per member, bounded by the declared member count. The
    // aggregate is the first configured member's source; a pool reference maps
    // to no single stored slot, so it is never writable.
    const members = await Promise.all(spec.members.map(member => super.describe(member)))
    const firstConfigured = members.find(info => info.configured)
    if (firstConfigured === undefined) return { configured: false, writable: false }
    return {
      configured: true,
      ...firstConfigured.source === undefined ? {} : { source: firstConfigured.source },
      writable: false,
    }
  }

  override set(ref: CredentialRef, value: string): Promise<void> {
    if (this.poolFor(ref) !== undefined) {
      return Promise.reject(new Error(
        `credentials-keypool: "${ref}" is a rotation pool, not a stored key; set its members instead`,
      ))
    }
    return super.set(ref, value)
  }

  override unset(ref: CredentialRef): Promise<void> {
    if (this.poolFor(ref) !== undefined) {
      return Promise.reject(new Error(
        `credentials-keypool: "${ref}" is a rotation pool, not a stored key; unset its members instead`,
      ))
    }
    return super.unset(ref)
  }
}

export default KeypoolCredentialProvider
