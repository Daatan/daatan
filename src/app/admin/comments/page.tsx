import CommentsTable from '../CommentsTable'
import ReportsPanel from '../ReportsPanel'

export default function AdminCommentsPage() {
  return (
    <>
      <ReportsPanel target="comment" />
      <CommentsTable />
    </>
  )
}
