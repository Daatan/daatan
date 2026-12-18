import { prisma } from '@/lib/prisma'
import { llmService } from '@/lib/llm'
import { withRetry } from '@/lib/utils/retry'
import { createLogger } from '@/lib/logger'
import { forStage } from '@/lib/llm/stageModels'
import { fillPrompt, promptTemplate } from '@/lib/llm/bedrock-prompts'
import { CLAIM_LLM_SOURCE } from '@/lib/services/ai-source'

const log = createLogger('ai-estimate')

/**
 * Fire-and-forget: ask the LLM for a probability estimate for a claim, then
 * backfill aiProbabilityAtCommit on the commitment row.
 * Called only when Prediction.confidence was null at commit time.
 */
export async function triggerAiProbabilityEstimate(
  commitmentId: string,
  claimText: string,
): Promise<void> {
  try {
    const probability = await withRetry(
      async () => {
        const response = await llmService.generateContent({
          ...forStage('ai_estimate'),
          prompt: fillPrompt(promptTemplate('ai-estimate'), { claimText }),
        })
        const text = response.text.trim()
        const value = parseInt(text, 10)
        if (isNaN(value) || value < 0 || value > 100) {
          throw new Error(`Unexpected LLM response: ${text}`)
        }
        return value / 100
      },
      { attempts: 3, initialDelayMs: 500 },
    )

    await prisma.commitment.update({
      where: { id: commitmentId },
      // Tagged so it is never graded as the Oracul's estimate (daatan#2271).
      data: { aiProbabilityAtCommit: probability, aiSourceAtCommit: CLAIM_LLM_SOURCE },
    })

    log.info({ commitmentId, probability }, 'AI probability estimate backfilled')
  } catch (err) {
    log.warn({ err, commitmentId }, 'AI probability estimate failed — leaving null')
  }
}
