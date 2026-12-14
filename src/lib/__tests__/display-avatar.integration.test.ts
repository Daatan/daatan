import { describe, expect, it } from 'vitest'
import { prisma } from '@/lib/prisma'

// The Prisma client returns `user.image` as the avatar to show: the uploaded avatarUrl if set, else
// the sign-in provider's picture (#2556). This has to hold for nested reads too, since forecast
// authors, comment authors and commitment users all come back through relations.
describe('user.image is the display avatar on every read', () => {
  const uploaded = 'https://daatan.example/api/uploads/avatars/u/a.webp'
  const google = 'https://google.example/a.png'

  async function seed() {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const withUpload = await prisma.user.create({
      data: { email: `up-${tag}@example.com`, name: 'Up', image: google, avatarUrl: uploaded },
    })
    const googleOnly = await prisma.user.create({ data: { email: `g-${tag}@example.com`, name: 'G', image: google } })
    await prisma.prediction.create({
      data: {
        claimText: 'c',
        authorId: withUpload.id,
        outcomeType: 'BINARY',
        resolveByDatetime: new Date('2030-01-01'),
        shareToken: `da-${tag}`,
      },
    })
    return { withUpload, googleOnly }
  }

  it('returns the upload on a full read, a select of image alone, and nested relations', async () => {
    const { withUpload } = await seed()

    expect(withUpload.image).toBe(uploaded)
    const selected = await prisma.user.findUnique({ where: { id: withUpload.id }, select: { image: true } })
    expect(selected?.image).toBe(uploaded)
    expect(JSON.parse(JSON.stringify(selected))).toEqual({ image: uploaded })
    const viaSelect = await prisma.prediction.findFirst({
      where: { authorId: withUpload.id },
      include: { author: { select: { id: true, image: true } } },
    })
    expect(viaSelect?.author.image).toBe(uploaded)
    const viaInclude = await prisma.prediction.findFirst({ where: { authorId: withUpload.id }, include: { author: true } })
    expect(viaInclude?.author.image).toBe(uploaded)
  })

  it('falls back to the provider picture when there is no upload', async () => {
    const { googleOnly } = await seed()

    const selected = await prisma.user.findUnique({ where: { id: googleOnly.id }, select: { image: true } })
    expect(JSON.parse(JSON.stringify(selected))).toEqual({ image: google })
  })

  it('applies inside an interactive transaction', async () => {
    const { withUpload } = await seed()

    const read = await prisma.$transaction((tx) => tx.user.findUnique({ where: { id: withUpload.id }, select: { image: true } }))
    expect(read?.image).toBe(uploaded)
  })
})
