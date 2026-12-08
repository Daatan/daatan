/**
 * The Telegram bot's webhook (the path keeps its old name: Telegram is registered with it).
 *
 * Handles:
 *   - the 1–5 rating buttons and reply notes on article-match messages (daatan#1223);
 *   - /status — the versions running on prod and staging, from their /api/health.
 *
 * The /rollback and /versions commands were removed (daatan#2497, never used): roll back with
 * the rollback.yml workflow (`gh workflow run rollback.yml`, see docs/ROLLBACK.md).
 *
 * Security: only allowed Telegram chat IDs can use /status.
 * Required env vars:
 *   TELEGRAM_BOT_TOKEN          — Bot token from BotFather
 *   TELEGRAM_WEBHOOK_SECRET     — Secret token registered with Telegram's setWebhook
 *                                 (secret_token). REQUIRED: the endpoint fails closed
 *                                 without it, since it's the only proof a request is
 *                                 genuinely from Telegram.
 *   TELEGRAM_ROLLBACK_CHAT_IDS  — Comma-separated chat IDs allowed to use /status (e.g. "123456,789012")
 *   NEXTAUTH_URL                — production base URL (e.g. "https://daatan.com")
 *   STAGING_URL                 — staging base URL (e.g. "https://staging.daatan.com")
 */

import { NextResponse } from 'next/server'
import { createLogger } from '@/lib/logger'
import { secretsMatch } from '@/lib/cron-auth'
import { prisma } from '@/lib/prisma'
import { NumberFeedbackField } from '@prisma/client'
import {
  answerTelegramCallback,
  updateRatingPromptButtons,
  sendRatingDrilldownDm,
  updateDrilldownButtons,
  finalizeRatingDrilldown,
} from '@/lib/services/telegram'

const log = createLogger('telegram-rollback')

const TELEGRAM_API = `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}`
const ALLOWED_CHAT_IDS = (process.env.TELEGRAM_ROLLBACK_CHAT_IDS ?? '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean)
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET ?? ''
const VALID_FEEDBACK_FIELDS = new Set<string>(Object.values(NumberFeedbackField))

async function sendMessage(chatId: number | string, text: string): Promise<void> {
  await fetch(`${TELEGRAM_API}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  })
}

async function getCurrentVersions(): Promise<{ prod: string; staging: string }> {
  const [prodResp, stagingResp] = await Promise.allSettled([
    fetch(`${process.env.NEXTAUTH_URL ?? 'https://daatan.com'}/api/health`, { next: { revalidate: 0 } }),
    fetch(`${process.env.STAGING_URL ?? 'https://staging.daatan.com'}/api/health`, { next: { revalidate: 0 } }),
  ])
  const parse = async (r: PromiseSettledResult<Response>) => {
    if (r.status !== 'fulfilled' || !r.value.ok) return 'unknown'
    try {
      const d = await r.value.json()
      return (d.version as string) ?? 'unknown'
    } catch {
      return 'unknown'
    }
  }
  const [prod, staging] = await Promise.all([parse(prodResp), parse(stagingResp)])
  return { prod, staging }
}

// ============================================
// MANUAL NUMBER-RATING FEEDBACK (daatan#1223)
// Handles callback_query updates from the 1-5 rating buttons attached to the
// article-match message (notifyNewsArticleMatched, src/lib/services/telegram.ts)
// and the private drilldown DM's toggle keyboard, plus free-text note replies to
// either message. ANY channel member can vote BY DESIGN — there is no
// authorization gate (unlike ALLOWED_CHAT_IDS above): being able to see the
// message in the channel is the access control, and rater identity is the
// tapper's Telegram user id, which every callback_query carries. One vote per
// (article, Telegram user); a re-tap updates that voter's own row.
// ============================================

/** TELEGRAM_ADMIN_MAP: JSON `{"<telegramUserId>":"<User.id>"}`. Optional
 *  enrichment only, never a gate: when the map knows a Telegram id, the rating row
 *  also links to that daatan User for later analysis. Raw process.env, not
 *  src/env.ts's validated schema — the established pattern for this route's own
 *  env vars (mirrors TELEGRAM_ROLLBACK_CHAT_IDS above). */
function resolveLinkedUserId(telegramId: number | string | undefined): string | null {
  if (telegramId == null) return null
  try {
    const map = JSON.parse(process.env.TELEGRAM_ADMIN_MAP ?? '{}') as Record<string, string>
    return map[String(telegramId)] ?? null
  } catch {
    log.error('TELEGRAM_ADMIN_MAP is not valid JSON')
    return null
  }
}

// A rating at or below this opens the drilldown DM — "something's wrong enough to be
// worth naming which number." 3 (neutral) and above need no further detail.
const LOW_RATING_THRESHOLD = 2

async function handleRatingTap(
  chatId: string,
  messageId: number,
  rater: { telegramId: string; name: string | null; linkedUserId: string | null },
  rating: number,
  callbackQueryId: string,
): Promise<void> {
  const prompt = await prisma.articleRatingPrompt.findUnique({
    where: { messageChatId_messageId: { messageChatId: chatId, messageId } },
    include: { evidencePoolArticle: { select: { title: true, url: true, source: true } } },
  })
  if (!prompt) {
    await answerTelegramCallback(callbackQueryId, '⚠️ This prompt has expired')
    return
  }

  const feedback = await prisma.evidencePoolArticleFeedback.upsert({
    where: { promptId_raterTelegramId: { promptId: prompt.id, raterTelegramId: rater.telegramId } },
    create: {
      promptId: prompt.id,
      raterTelegramId: rater.telegramId,
      raterName: rater.name,
      raterUserId: rater.linkedUserId,
      rating,
    },
    update: { rating, raterName: rater.name },
  })

  const tally = await prisma.evidencePoolArticleFeedback.groupBy({
    by: ['rating'],
    where: { promptId: prompt.id },
    _count: true,
  })
  const counts = [1, 2, 3, 4, 5].map((n) => tally.find((t) => t.rating === n)?._count ?? 0)
  await updateRatingPromptButtons(chatId, messageId, counts)

  // A rater flipping from a low rating to a high one on a re-tap still gets the
  // drilldown if the NEW tap is low; flipping the other way just leaves any earlier
  // drilldown DM as-is rather than retracting it.
  let toast = `Rated ${rating}/5`
  if (rating <= LOW_RATING_THRESHOLD) {
    const sent = await sendRatingDrilldownDm({
      raterTelegramId: rater.telegramId,
      article: {
        title: prompt.evidencePoolArticle.title ?? 'Untitled',
        url: prompt.evidencePoolArticle.url,
        source: prompt.evidencePoolArticle.source,
      },
      flaggedFields: feedback.flaggedFields,
    })
    if (sent) {
      await prisma.evidencePoolArticleFeedback.update({
        where: { id: feedback.id },
        data: { drilldownChatId: rater.telegramId, drilldownMessageId: sent.message_id },
      })
    } else {
      // Telegram forbids bots from DMing users who never opened a chat with them —
      // likely for an open-channel voter. The rating itself is stored regardless;
      // the toast tells them how to unlock the which-number-was-wrong follow-up.
      toast = `Rated ${rating}/5. To flag which number was wrong, open @DaatanClawBot and send /start, then re-tap.`
    }
  }
  await answerTelegramCallback(callbackQueryId, toast)
}

async function handleFieldToggle(
  chatId: string,
  messageId: number,
  raterTelegramId: string,
  field: string,
  callbackQueryId: string,
): Promise<void> {
  if (!VALID_FEEDBACK_FIELDS.has(field)) {
    await answerTelegramCallback(callbackQueryId)
    return
  }
  const feedback = await prisma.evidencePoolArticleFeedback.findFirst({
    where: { raterTelegramId, drilldownChatId: chatId, drilldownMessageId: messageId },
  })
  if (!feedback) {
    await answerTelegramCallback(callbackQueryId, '⚠️ Expired')
    return
  }
  const typedField = field as NumberFeedbackField
  const flaggedFields = feedback.flaggedFields.includes(typedField)
    ? feedback.flaggedFields.filter((f) => f !== typedField)
    : [...feedback.flaggedFields, typedField]
  await prisma.evidencePoolArticleFeedback.update({ where: { id: feedback.id }, data: { flaggedFields } })
  await updateDrilldownButtons(chatId, messageId, flaggedFields)
  await answerTelegramCallback(callbackQueryId)
}

async function handleDrilldownDone(
  chatId: string,
  messageId: number,
  raterTelegramId: string,
  callbackQueryId: string,
): Promise<void> {
  const feedback = await prisma.evidencePoolArticleFeedback.findFirst({
    where: { raterTelegramId, drilldownChatId: chatId, drilldownMessageId: messageId },
  })
  if (!feedback) {
    await answerTelegramCallback(callbackQueryId, '⚠️ Expired')
    return
  }
  await finalizeRatingDrilldown(chatId, messageId, feedback.rating, feedback.flaggedFields)
  await answerTelegramCallback(callbackQueryId, 'Saved')
}

async function handleNumberFeedbackCallback(callbackQuery: {
  id: string
  data?: string
  from?: { id?: number | string; first_name?: string; last_name?: string; username?: string }
  message?: { message_id?: number; chat?: { id?: number | string } }
}): Promise<void> {
  const data = callbackQuery.data ?? ''
  const [ns, action, arg] = data.split(':')
  const messageId = callbackQuery.message?.message_id
  const chatId = callbackQuery.message?.chat?.id
  if (ns !== 'nf' || messageId == null || chatId == null) return // not ours — ignore silently

  // Any channel member can vote BY DESIGN — no authorization gate. Identity is the
  // tapper's Telegram user id; TELEGRAM_ADMIN_MAP only enriches the row with a
  // daatan User link when it happens to know the id.
  const from = callbackQuery.from
  if (from?.id == null) return
  const rater = {
    telegramId: String(from.id),
    name:
      [from.first_name, from.last_name].filter(Boolean).join(' ') ||
      (from.username ? `@${from.username}` : null),
    linkedUserId: resolveLinkedUserId(from.id),
  }
  const chatIdStr = String(chatId)

  const rating = action === 'r' ? Number(arg) : NaN
  if (action === 'r' && Number.isInteger(rating) && rating >= 1 && rating <= 5) {
    await handleRatingTap(chatIdStr, messageId, rater, rating, callbackQuery.id)
  } else if (action === 't' && arg) {
    await handleFieldToggle(chatIdStr, messageId, rater.telegramId, arg, callbackQuery.id)
  } else if (action === 'd') {
    await handleDrilldownDone(chatIdStr, messageId, rater.telegramId, callbackQuery.id)
  } else {
    await answerTelegramCallback(callbackQuery.id)
  }
}

/**
 * A free-text reply to either the rating-prompt message or the drilldown DM sets/
 * appends `note` on an EXISTING feedback row — matches the plan's design: a note
 * before any 👍/👎 tap has nothing to attach to, so it's left unhandled (falls
 * through to the normal command flow below, which reports it as unrecognized).
 * Returns true when the reply was recognized and handled (caller should stop).
 */
async function handleNumberFeedbackNote(message: {
  text?: string
  reply_to_message?: { message_id?: number }
  chat?: { id?: number | string }
  from?: { id?: number | string }
}): Promise<boolean> {
  const replyToId = message.reply_to_message?.message_id
  const text = (message.text ?? '').trim()
  if (replyToId == null || message.chat?.id == null || !text) return false

  if (message.from?.id == null) return false
  const raterTelegramId = String(message.from.id)

  const chatId = String(message.chat.id)

  const prompt = await prisma.articleRatingPrompt.findUnique({
    where: { messageChatId_messageId: { messageChatId: chatId, messageId: replyToId } },
  })
  const feedback = prompt
    ? await prisma.evidencePoolArticleFeedback.findUnique({
        where: { promptId_raterTelegramId: { promptId: prompt.id, raterTelegramId } },
      })
    : await prisma.evidencePoolArticleFeedback.findFirst({
        where: { raterTelegramId, drilldownChatId: chatId, drilldownMessageId: replyToId },
      })
  if (!feedback) return false

  await prisma.evidencePoolArticleFeedback.update({
    where: { id: feedback.id },
    data: { note: feedback.note ? `${feedback.note}\n${text}` : text },
  })
  await sendMessage(chatId, '📝 Note saved.')
  return true
}

export async function POST(request: Request) {
  try {
    // Fail closed: the webhook secret is the only proof a request actually came
    // from Telegram. Without it, anyone who can reach this URL and supplies an
    // allowed chat_id in the body could act as the bot's admin chat. If the
    // secret isn't configured, refuse every request rather than trust the body.
    if (!WEBHOOK_SECRET) {
      log.error('TELEGRAM_WEBHOOK_SECRET is not configured — rejecting Telegram webhook request')
      return NextResponse.json({ ok: true }) // 200 to avoid Telegram retries
    }
    const secretHeader = request.headers.get('x-telegram-bot-api-secret-token') ?? ''
    if (!secretsMatch(secretHeader, WEBHOOK_SECRET)) {
      return NextResponse.json({ ok: true }) // 200 to avoid Telegram retries
    }

    const body = await request.json()

    // daatan#1223 — 👍/👎 rating buttons and drilldown toggle/done taps. Telegram
    // delivers exactly one of `callback_query` or `message` per update, never both.
    if (body?.callback_query) {
      await handleNumberFeedbackCallback(body.callback_query)
      return NextResponse.json({ ok: true })
    }

    const message = body?.message
    if (!message) return NextResponse.json({ ok: true })

    // daatan#1223 — a reply to the article-match message or drilldown DM. Checked
    // before the ALLOWED_CHAT_IDS gate below: this can arrive
    // from the noisy broadcast channel, a different chat than the admin
    // chat, and needs no authorization — a note only ever attaches to the
    // replier's own existing rating (matched by Telegram user id). Falls
    // through to the normal command flow when it's not a reply to one of ours.
    if (message.reply_to_message && (await handleNumberFeedbackNote(message))) {
      return NextResponse.json({ ok: true })
    }

    const chatId = message.chat?.id
    const text: string = message.text ?? ''

    // Reject unauthorized chats
    if (!ALLOWED_CHAT_IDS.includes(String(chatId))) {
      await sendMessage(chatId, '⛔ You are not authorized to use this bot.')
      return NextResponse.json({ ok: true })
    }

    // Reject non-commands
    if (!text.startsWith('/')) {
      await sendMessage(
        chatId,
        'Commands:\n/status — current versions',
      )
      return NextResponse.json({ ok: true })
    }

    const parts = text.trim().split(/\s+/)
    const cmd = parts[0].toLowerCase()

    if (cmd === '/status' || cmd === '/status@daatanbot') {
      await sendMessage(chatId, '⏳ Checking live versions...')
      const { prod, staging } = await getCurrentVersions()
      await sendMessage(
        chatId,
        `🌐 <b>Current versions</b>\n\nProduction: <code>${prod}</code>\nStaging: <code>${staging}</code>`,
      )
      return NextResponse.json({ ok: true })
    }

    // Unknown command
    await sendMessage(
      chatId,
      'Unknown command. Try /status. To roll back, use the rollback.yml workflow (docs/ROLLBACK.md).',
    )
    return NextResponse.json({ ok: true })
  } catch (err) {
    log.error({ err }, 'Telegram webhook error')
    return NextResponse.json({ ok: true }) // Always 200 to Telegram
  }
}
