import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { generateReply } from '@/lib/ai/generate'
import { AiError } from '@/lib/ai/types'
import { buildTranslationPrompt, parseTranslationInput } from '@/lib/ai/translation'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * POST /api/ai/translate (agent+)
 *
 * Returns a translation draft only. This endpoint never writes a message
 * and never calls the WhatsApp send API.
 * Body: { text, source_locale, target_locale }
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    const userLimit = checkRateLimit(`ai-translate:${userId}`, RATE_LIMITS.aiDraft)
    if (!userLimit.success) return rateLimitResponse(userLimit)
    const accountLimit = checkRateLimit(
      `ai-translate-acct:${accountId}`,
      RATE_LIMITS.aiDraftAccount,
    )
    if (!accountLimit.success) return rateLimitResponse(accountLimit)

    const body = await request.json().catch(() => null)
    const input = parseTranslationInput(body)
    if (!input) {
      return NextResponse.json(
        {
          error: 'Provide text (up to 5000 characters) and two different language names.',
          code: 'invalid_translation_request',
        },
        { status: 400 },
      )
    }

    const config = await loadAiConfig(supabase, accountId).catch((err) => {
      console.error('[ai/translate] loadAiConfig error:', err)
      throw new AiError(t('ai.storedKeyUndecryptable'), {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })

    if (!config) {
      return NextResponse.json(
        { error: t('ai.notConfigured'), code: 'ai_not_configured' },
        { status: 400 },
      )
    }

    const result = await generateReply({
      config,
      systemPrompt: buildTranslationPrompt(input.sourceLocale, input.targetLocale),
      messages: [{ role: 'user', content: input.text }],
    })

    const translatedText = result.text.trim()

    if (!translatedText) {
      return NextResponse.json(
        { error: 'The translation provider returned an empty result.', code: 'empty_translation' },
        { status: 502 },
      )
    }

    return NextResponse.json({
      translated_text: translatedText,
      source_locale: input.sourceLocale,
      target_locale: input.targetLocale,
    })
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      )
    }
    return toErrorResponse(err)
  }
}
