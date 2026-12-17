'use client'

import Link from 'next/link'
import { ReactNode } from 'react'
import { Avatar } from './Avatar'

interface UserLinkProps {
  userId: string
  username?: string | null
  /** Overrides the profile URL: the signed-in user's own links go to /profile. */
  href?: string
  name?: string | null
  image?: string | null
  showAvatar?: boolean
  /** false = avatar only (the name becomes the link's aria-label). Default true. */
  showName?: boolean
  avatarSize?: number
  className?: string
  children?: ReactNode
  onClick?: (e: React.MouseEvent) => void
}

/**
 * A reusable component for linking to a user's profile.
 * Can wrap an avatar, a name, or both.
 */
export function UserLink({
  userId,
  username,
  href,
  name,
  image,
  showAvatar = false,
  showName = true,
  avatarSize = 24,
  className = '',
  children,
  onClick
}: UserLinkProps) {
  // The canonical profile URL; an id URL of a user with a username only redirects to it.
  const profileHref = href ?? `/profile/${username || userId}`
  const displayName = name || (username ? `@${username}` : 'Anonymous')

  return (
    <Link 
      href={profileHref}
      onClick={onClick}
      aria-label={showName ? undefined : displayName}
      className={`inline-flex items-center gap-2 hover:opacity-80 transition-opacity ${className}`}
    >
      {showAvatar && (
        <Avatar 
          src={image} 
          name={name || username || 'User'} 
          size={avatarSize} 
          className="shrink-0"
        />
      )}
      {children || (showName && (
        <span className="font-bold text-white"><bdi>{displayName}</bdi></span>
      ))}
    </Link>
  )
}
