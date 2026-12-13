import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { Scope } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { TestSessionDataService } from './session-data.ts'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { BetterGlobConfig } from '../src/index.ts'
import { apply } from '../src/index.ts'

/** A stand-in for the built-in `glob` registration: same name, same section name, none of the behavior. */
const BASE_GLOB: ToolDefinition = {
  name: 'glob',
  description: 'built-in glob',
  parameters: { type: 'object', properties: {} },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  },
  execute: () => Promise.resolve('built-in'),
}

/** Mount the real registry (with its systemPrompt dependency) on a fresh context. */
async function mount(): Promise<Context> {
  const ctx = new Context()
  // dsh 0.3.0: SessionProjectionRegistry injects `sessionData`; without a
  // provider it never activates, SystemPrompt stays pending, and `ctx.tools`
  // never exists. Mount the in-memory provider first.
  new TestSessionDataService(ctx)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  // 0.2.2-rc.1: prompt assembly selects a tool executor, so one must be mounted.
  await ctx.plugin(NativeToolExecutor)
  return ctx
}

/** Mint a scope whose key doubles as a minimal Agent object (the key carries the scope's context, as a real Agent does). */
async function mintAgentScope(ctx: Context, name: string): Promise<{ scope: Scope; key: Agent }> {
  const key = { id: `${name}` as SessionId } as Agent
  let scope!: Scope
  await ctx.plugin(Object.assign((inner: Context) => {
    scope = createScope(inner, key)
  }, { inject: ['tools', 'systemPrompt'] }))
  ;(key as { ctx?: Context }).ctx = scope.ctx
  return { scope, key }
}

/**
 * Mount better-glob as a real fiber so its effects can be torn down. The module's
 * own inject list is not declared here: this harness has no subprocess or
 * workingDirectory service, and only the per-agent registration lifetime is
 * under test.
 */
function mountBetterGlob(ctx: Context, config: BetterGlobConfig = {}) {
  return ctx.plugin({
    name: 'better-glob',
    inject: ['tools', 'systemPrompt', 'agents'],
    apply: (inner: Context, cfg: BetterGlobConfig) => apply(inner, cfg),
  }, config)
}

/** Register the fake built-in tool and prompt section at the host plane. */
function installBase(ctx: Context): void {
  ctx.tools.register(BASE_GLOB)
  ctx.systemPrompt.section({ name: 'tool:glob', order: 1400, text: 'BUILTIN GLOB SECTION' })
}

describe('better-glob shadow (real ToolRuntime composition)', () => {
  it('shadows the built-in glob for an agent after agent/created, leaving the global view intact', async () => {
    const ctx = await mount()
    installBase(ctx)
    ctx.provide('agents', { list: () => [] })
    apply(ctx, {})
    const { scope, key } = await mintAgentScope(ctx, 'a')
    ctx.emit('agent/created', { agent: key, source: 'startup' })

    expect(ctx.tools.get('glob', key)?.description).toContain('include')
    expect(ctx.tools.get('glob', key)?.description).not.toBe('built-in glob')
    expect(ctx.tools.get('glob')?.description).toBe('built-in glob')
    expect(ctx.tools.getAll(key).filter(t => t.name === 'glob')).toHaveLength(1)

    const scoped = await ctx.systemPrompt.assemble({ scope: key })
    expect(scoped.sections.find(s => s.name === 'tool:glob')?.text).toContain('include')
    const global = await ctx.systemPrompt.assemble()
    expect(global.sections.find(s => s.name === 'tool:glob')?.text).toBe('BUILTIN GLOB SECTION')

    await scope.dispose()
    expect(ctx.tools.get('glob', key)?.description).toBe('built-in glob')
  })

  it('does not leak the shadow to agents that never started', async () => {
    const ctx = await mount()
    installBase(ctx)
    ctx.provide('agents', { list: () => [] })
    apply(ctx, {})
    const { scope, key } = await mintAgentScope(ctx, 'started')
    const other = await mintAgentScope(ctx, 'other')
    ctx.emit('agent/created', { agent: key, source: 'startup' })

    expect(ctx.tools.get('glob', key)?.description).toContain('include')
    expect(ctx.tools.get('glob', other.key)?.description).toBe('built-in glob')
    await scope.dispose()
    await other.scope.dispose()
  })

  it('re-firing agent/created stays idempotent', async () => {
    const ctx = await mount()
    installBase(ctx)
    ctx.provide('agents', { list: () => [] })
    apply(ctx, {})
    const { scope, key } = await mintAgentScope(ctx, 'a')
    ctx.emit('agent/created', { agent: key, source: 'startup' })
    ctx.emit('agent/created', { agent: key, source: 'clear' })
    ctx.emit('agent/created', { agent: key, source: 'compact' })

    expect(ctx.tools.getAll(key).filter(t => t.name === 'glob')).toHaveLength(1)
    await scope.dispose()
  })

  it('resyncs live agents on reload: a fresh apply replaces the previous shadow with the new config', async () => {
    const ctx = await mount()
    installBase(ctx)
    const { scope, key } = await mintAgentScope(ctx, 'a')
    ctx.provide('agents', { list: () => [key] })

    apply(ctx, { globMaxResults: 100 })
    expect(ctx.tools.get('glob', key)?.description).toContain('Up to 100 paths')

    apply(ctx, { globMaxResults: 55 })
    expect(ctx.tools.get('glob', key)?.description).toContain('Up to 55 paths')
    expect(ctx.tools.getAll(key).filter(t => t.name === 'glob')).toHaveLength(1)
    await scope.dispose()
  })

  it('withdraws every shadow when the plugin fiber unloads, leaving the agent on the built-in tool', async () => {
    const ctx = await mount()
    installBase(ctx)
    const { scope, key } = await mintAgentScope(ctx, 'a')
    ctx.provide('agents', { list: () => [key] })
    const fiber = mountBetterGlob(ctx, {})
    await fiber

    expect(ctx.tools.get('glob', key)?.description).toContain('include')
    const scoped = await ctx.systemPrompt.assemble({ scope: key })
    expect(scoped.sections.find(s => s.name === 'tool:glob')?.text).toContain('include')

    // The shadow lands in agent.ctx and would survive the plugin fiber on its
    // own; the survivor keeps dispatching into a context that is inactive by
    // then, which failed every glob call as 'cannot get required service
    // "workingDirectory" in inactive context'.
    await fiber.dispose()

    expect(ctx.tools.get('glob', key)?.description).toBe('built-in glob')
    expect(ctx.tools.getAll(key).filter(t => t.name === 'glob')).toHaveLength(1)
    const restored = await ctx.systemPrompt.assemble({ scope: key })
    expect(restored.sections.find(s => s.name === 'tool:glob')?.text).toBe('BUILTIN GLOB SECTION')
    await scope.dispose()
  })

  it('re-shadows live agents after a reload without stacking registrations', async () => {
    const ctx = await mount()
    installBase(ctx)
    const { scope, key } = await mintAgentScope(ctx, 'a')
    ctx.provide('agents', { list: () => [key] })

    const first = mountBetterGlob(ctx, { globMaxResults: 100 })
    await first
    expect(ctx.tools.get('glob', key)?.description).toContain('Up to 100 paths')

    await first.dispose()
    const second = mountBetterGlob(ctx, { globMaxResults: 55 })
    await second
    expect(ctx.tools.get('glob', key)?.description).toContain('Up to 55 paths')
    expect(ctx.tools.getAll(key).filter(t => t.name === 'glob')).toHaveLength(1)

    await second.dispose()
    expect(ctx.tools.get('glob', key)?.description).toBe('built-in glob')
    await scope.dispose()
  })

  it('the registered shadow carries the include parameter in its model-facing schema', async () => {
    const ctx = await mount()
    installBase(ctx)
    ctx.provide('agents', { list: () => [] })
    apply(ctx, {})
    const { scope, key } = await mintAgentScope(ctx, 'a')
    ctx.emit('agent/created', { agent: key, source: 'startup' })

    const schema = ctx.tools.getAll(key).find(t => t.name === 'glob')
    expect(schema).toBeDefined()
    const properties = (schema?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}
    expect(Object.keys(properties)).toEqual(expect.arrayContaining(['pattern', 'path', 'include']))
    await scope.dispose()
  })
})
