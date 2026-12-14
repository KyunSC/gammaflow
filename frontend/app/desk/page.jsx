// Private IV-wall desk: real levels for the accounts you trade. Local-only (GAMMAFLOW_DATA=real, which dev.sh
// sets); a hosted build serves synthetic data, so the route is a 404 there.
import { notFound } from 'next/navigation'
import { DATA_SOURCE } from '../../lib/dataSource.mjs'
import DeskPanel from '../../components/DeskPanel'

export const metadata = { title: 'IV-wall desk' }
export const dynamic = 'force-dynamic'

export default function DeskPage() {
  if (DATA_SOURCE !== 'real') notFound()
  return <DeskPanel />
}
