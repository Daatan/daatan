/**
 * Shared create-publish-stake path for bot forecasts (both the news-anchored
 * and the sourceless generation paths). Builds the prediction, publishes it at
 * the right status for the bot's approval workflow, stakes when approval is not
 * required, and fires the embedding job. Throws on stake-transaction failure so
 * the caller can log and bail.
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { embedAndStoreForecast } from '@/lib/services/embedding'
import { generateAndStoreHeadline } from '@/lib/llm/headline'
import { auditResolveByDatetime } from '@/lib/services/deadline-normalisation'
import {
  createCommitment,
  emitCreateCommitmentSideEffects,
  type CommitmentPrediction,
} from '@/lib/services/commitment'
import { type BotWithUser, randomInt } from './shared'

const log = createLogger('bot-stake')

type PredictionCreateData = Prisma.PredictionCreateArgs['data']

/**
 * Create + publish a bot forecast, staking when approval isn't required.
 * Returns the created prediction and the staked amount (null when staking was
 * deferred for approval). Throws if the create+stake transaction fails.
 */
export async function createAndStake(
  bot: BotWithUser,
  predictionCreateData: PredictionCreateData,
): Promise<{ prediction: { id: string }; stakeAmount: number | null }> {
  // If requireApprovalForForecasts is true, create as PENDING_APPROVAL (don't stake yet).
  // If autoApprove is true, go directly to ACTIVE. Otherwise PENDING_APPROVAL (standard bot behavior).
  // Any PENDING_APPROVAL forecast is staked by the approve endpoint, never here: staking at
  // creation put a bot stake on a forecast nobody had approved (daatan#1775).
  const publishStatus = bot.requireApprovalForForecasts ? 'PENDING_APPROVAL' : (bot.autoApprove ? 'ACTIVE' : 'PENDING_APPROVAL')

  let prediction: { id: string }
  let stakeAmount: number | null = null

  auditResolveByDatetime('bot-create', new Date(predictionCreateData.resolveByDatetime), { authorId: bot.userId })

  if (publishStatus === 'PENDING_APPROVAL') {
    prediction = await prisma.$transaction(async (tx) => {
      const pred = await tx.prediction.create({ data: predictionCreateData })
      await tx.prediction.update({
        where: { id: pred.id },
        data: { status: publishStatus, publishedAt: new Date() },
      })
      return pred
    })
  } else {
    const stake = randomInt(bot.stakeMin, bot.stakeMax)
    stakeAmount = stake
    const out = await prisma.$transaction(async (tx) => {
      const pred = await tx.prediction.create({ data: predictionCreateData })
      await tx.prediction.update({
        where: { id: pred.id },
        data: { status: publishStatus, publishedAt: new Date() },
      })
      const stakeResult = await createCommitment(bot.userId, pred.id, { confidence: stake }, { tx })
      if (!stakeResult.ok) throw new Error(stakeResult.error ?? 'Commitment failed')
      return { prediction: pred, stakeResult }
    })
    prediction = out.prediction
    emitCreateCommitmentSideEffects(
      { ...out.prediction, options: [] } as CommitmentPrediction,
      out.stakeResult.data,
      { confidence: stake },
    )
  }

  // Fire-and-forget: store embedding for similar-forecast search. Non-critical —
  // a bot forecast without an embedding just misses similar-forecast matching —
  // but log it rather than swallowing, so a Vertex outage isn't invisible here.
  embedAndStoreForecast(prediction.id, predictionCreateData.claimText).catch((err) =>
    log.error({ err, id: prediction.id }, 'embed failed for bot forecast (non-critical)'),
  )
  generateAndStoreHeadline(prediction.id, predictionCreateData.claimText).catch((err) =>
    log.error({ err, id: prediction.id }, 'headline failed for bot forecast (non-critical)'),
  )

  return { prediction, stakeAmount }
}
