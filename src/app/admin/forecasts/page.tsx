import ForecastsTable from '../ForecastsTable'
import ReportsPanel from '../ReportsPanel'

export default function AdminForecastsPage() {
  return (
    <>
      <ReportsPanel target="forecast" />
      <ForecastsTable />
    </>
  )
}
