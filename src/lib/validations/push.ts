import { z } from 'zod'
import { isAllowedPushEndpoint } from '@/lib/services/push/endpoint-hosts'

export const pushSubscribeSchema = z.object({
  endpoint: z
    .string()
    .url()
    .max(2000)
    .refine(isAllowedPushEndpoint, 'Endpoint is not a known browser push service'),
  keys: z.object({
    p256dh: z.string().min(1).max(200),
    auth: z.string().min(1).max(100),
  }),
})

// Not limited to known push services, so any stored endpoint can still be removed.
export const pushUnsubscribeSchema = z.object({
  endpoint: z.string().url().max(2000),
})
