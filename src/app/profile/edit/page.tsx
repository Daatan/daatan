import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import { auth } from '@/auth'
import { prisma } from '@/lib/prisma'
import ProfileEditForm from '@/components/profile/ProfileEditForm'


export default async function EditProfilePage() {
  const session = await auth()

  if (!session?.user?.id) {
    redirect('/auth/signin?callbackUrl=/profile/edit')
  }

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: {
      name: true,
      username: true,
      image: true,
      avatarUrl: true,
      website: true,
      twitterHandle: true,
      emailNotifications: true,
    }
  })

  if (!user) {
    redirect('/')
  }

  const t = await getTranslations('profile')

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-2xl mx-auto">
      <div className="mb-8">
        <h1 className="text-3xl font-black text-white tracking-tight">{t('editProfile')}</h1>
        <p className="text-gray-500 mt-2">{t('editProfileSubtitle')}</p>
      </div>
      <ProfileEditForm user={user} />
    </div>
  )
}
