import type { Member, MemberProfilePatch } from '../../types'
import { AccountBadge, Avatar, memberName } from '../Identity'
import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { Input } from '../ui/input'

export function MemberProfilesCard({ members, profiles, uploads, uploadErrors, pending, upload, updateProfile, clearError }: {
  members: Member[]
  profiles: Record<string, MemberProfilePatch>
  uploads: Record<string, boolean>
  uploadErrors: Record<string, string>
  pending: boolean
  upload: (id: string, file: File) => void
  updateProfile: (id: string, next: MemberProfilePatch) => void
  clearError: (id: string) => void
}) {
  return <Card className="grid gap-2" aria-labelledby="member-profiles-heading">
    <h3 className="wb-title-md" id="member-profiles-heading">成员头像与名称</h3>
    <p className="wb-caption text-t2">仅改显示名，不影响 @id 点名</p>
    <div className="divide-y divide-line">
      {members.map(member => {
        const { id, vendor, accountKind } = member
        const draft = profiles[id]
        const avatar = draft?.avatar === null ? undefined : draft?.avatar ?? member.avatar
        const defaultName = memberName({ ...member, displayName: undefined })
        const busy = pending || uploads[id]
        const uploadId = `member-avatar-${id}`
        return <div key={id} className="grid min-w-0 gap-2 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Avatar id={id} accountKind={accountKind} vendor={vendor} src={avatar} />
            <div className="flex min-w-0 flex-1 items-center gap-1">
              <span className="truncate" title={member.label}>{defaultName}</span><AccountBadge kind={accountKind} />
            </div>
            <input id={uploadId} type="file" hidden accept="image/png,image/jpeg,image/webp" disabled={busy}
              onChange={event => {
                const file = event.currentTarget.files?.[0]
                event.currentTarget.value = ''
                if (file) void upload(id, file)
              }} />
            <Button type="button" disabled={busy} aria-label={`上传 ${member.label} 头像`}
              onClick={() => document.getElementById(uploadId)?.click()}>{uploads[id] ? '处理中…' : '上传'}</Button>
            <Button type="button" disabled={busy || !avatar} aria-label={`恢复 ${member.label} 默认头像`}
              onClick={() => {
                updateProfile(id, { avatar: null })
                clearError(id)
              }}>恢复默认</Button>
            <Input className="w-full min-[560px]:w-44" aria-label={`${member.label} 显示名`} maxLength={24} placeholder={defaultName}
              value={draft?.name ?? member.displayName ?? ''} disabled={pending}
              onChange={event => updateProfile(id, { name: event.currentTarget.value })} />
          </div>
          {uploadErrors[id] && <p className="wb-caption text-danger" role="alert">{uploadErrors[id]}</p>}
        </div>
      })}
    </div>
  </Card>
}
