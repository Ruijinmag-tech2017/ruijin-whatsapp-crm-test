import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  role: 'agent' as 'agent' | 'viewer',
  config: {
    provider: 'openai_compatible' as const,
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'test-only-key',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
  } as Record<string, unknown> | null,
  loadConfig: vi.fn(),
  generate: vi.fn(),
  fromCalls: [] as string[],
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => {
    if (h.role === 'viewer') throw new Error('Insufficient role')
    return {
      accountId: 'account-test',
      userId: 'agent-test',
      supabase: {
        from: (table: string) => {
          h.fromCalls.push(table)
          throw new Error('Translation route must not write to the database')
        },
      },
    }
  },
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'Internal error' },
    status: err instanceof Error && err.message === 'Insufficient role' ? 403 : 500,
  }),
}))

vi.mock('@/lib/ai/config', () => ({
  loadAiConfig: h.loadConfig,
}))

vi.mock('@/lib/ai/generate', () => ({
  generateReply: h.generate,
}))

import { POST } from './route'
import { AiError } from '@/lib/ai/types'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/ai/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<{ status: number; body: Record<string, unknown> }>
}

describe('POST /api/ai/translate', () => {
  beforeEach(() => {
    __resetRateLimitForTests()
    h.role = 'agent'
    h.config = {
      provider: 'openai_compatible',
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'test-only-key',
      systemPrompt: null,
      isActive: true,
      autoReplyEnabled: false,
      autoReplyMaxPerConversation: 3,
      handoffAgentId: null,
      embeddingsApiKey: null,
    }
    h.loadConfig.mockReset().mockResolvedValue(h.config)
    h.generate.mockReset().mockResolvedValue({
      text: '你好，报价单已附上。',
      handoff: false,
      usage: null,
    })
    h.fromCalls = []
  })

  it('returns a translation using the account AI config without persisting or sending a message', async () => {
    const res = await post({
      text: 'Hello, please find the quotation attached.',
      source_locale: 'auto',
      target_locale: 'Chinese',
    })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      translated_text: '你好，报价单已附上。',
      source_locale: 'auto',
      target_locale: 'Chinese',
    })
    expect(h.loadConfig).toHaveBeenCalledWith(expect.anything(), 'account-test')
    expect(h.generate).toHaveBeenCalledWith(
      expect.objectContaining({
        config: h.config,
        systemPrompt: expect.stringContaining('Detect the source language'),
        messages: [{ role: 'user', content: 'Hello, please find the quotation attached.' }],
      }),
    )
    expect(h.fromCalls).toEqual([])
  })

  it('rejects invalid requests before loading the AI configuration', async () => {
    const res = await post({
      text: 'Hello',
      source_locale: 'English',
      target_locale: 'English',
    })

    expect(res.status).toBe(400)
    expect(res.body.code).toBe('invalid_translation_request')
    expect(h.loadConfig).not.toHaveBeenCalled()
    expect(h.generate).not.toHaveBeenCalled()
  })

  it('returns a configuration error when the account has no active AI config', async () => {
    h.config = null
    h.loadConfig.mockResolvedValue(null)

    const res = await post({
      text: 'Hello',
      source_locale: 'auto',
      target_locale: 'Chinese',
    })

    expect(res.status).toBe(400)
    expect(res.body.code).toBe('ai_not_configured')
    expect(h.generate).not.toHaveBeenCalled()
  })

  it('blocks viewers before loading the AI config or calling the provider', async () => {
    h.role = 'viewer'

    const res = await post({
      text: 'Hello',
      source_locale: 'auto',
      target_locale: 'Chinese',
    })

    expect(res.status).toBe(403)
    expect(h.loadConfig).not.toHaveBeenCalled()
    expect(h.generate).not.toHaveBeenCalled()
  })

  it('maps provider errors to their safe HTTP status and code', async () => {
    h.generate.mockRejectedValue(
      new AiError('Provider timed out', { code: 'provider_timeout', status: 504 }),
    )

    const res = await post({
      text: 'Hello',
      source_locale: 'auto',
      target_locale: 'Chinese',
    })

    expect(res.status).toBe(504)
    expect(res.body.code).toBe('provider_timeout')
  })

  it('does not return an empty provider response as a successful translation', async () => {
    h.generate.mockResolvedValue({ text: '  ', handoff: false, usage: null })

    const res = await post({
      text: 'Hello',
      source_locale: 'auto',
      target_locale: 'Chinese',
    })

    expect(res.status).toBe(502)
    expect(res.body.code).toBe('empty_translation')
  })
})
