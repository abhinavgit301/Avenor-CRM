import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import PerformancePanel from '../src/components/views/PerformancePanel.jsx';
import '../src/index.css';

export function Fixture() {
  const [role, setRole] = useState('CRE');
  const [freeService, setFreeService] = useState(false);
  const [loading, setLoading] = useState(false);
  const [turnover, setTurnover] = useState({ status: 'ok', percent: 67, matched: 2, scheduled: 3, isStale: false });
  return <>
    <button onClick={() => setRole('CCM')}>CCM</button>
    <button onClick={() => setTurnover({ status: 'pending' })}>Pending</button>
    <button onClick={() => setTurnover({ status: 'failed' })}>Failed</button>
    <button onClick={() => setTurnover({ status: 'unavailable' })}>Disabled</button>
    <button onClick={() => setTurnover({ status: 'not-complete' })}>Today</button>
    <button onClick={() => setTurnover({ status: 'failed', percent: 50, matched: 1, scheduled: 2, isStale: true })}>Stale failure</button>
    <button onClick={() => setLoading(true)}>Loading</button>
    <button onClick={() => setFreeService(true)}>Free Service</button>
    <PerformancePanel currentRole={role} performanceCreId="cre" performanceRange="month"
      performanceDateLabel="October" performanceMonth={10} performanceYear={2026}
      performanceCallsPage={1} performanceCallsPageSize={25}
      performanceLoading={loading} viewingFreeServicePerformance={freeService} performance={{ appointmentTurnover: turnover }} />
  </>;
}

createRoot(document.getElementById('root')).render(<Fixture />);
