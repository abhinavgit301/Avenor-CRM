import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import PerformancePanel from '../src/components/views/PerformancePanel.jsx';
import '../src/index.css';

export function Fixture() {
  const [role, setRole] = useState('CRE');
  const [freeService, setFreeService] = useState(false);
  const [loading, setLoading] = useState(false);
  const [range, setRange] = useState('month');
  const [creId, setCreId] = useState('cre');
  const [responseMonth, setResponseMonth] = useState(10);
  const [conversion, setConversion] = useState({ appointmentConversionRatePercent: 18, lifetimeAppointments: 18, lifetimeCalls: 100 });
  const [turnover, setTurnover] = useState({ status: 'ok', percent: 67, matched: 2, scheduled: 3, isStale: false });
  return <>
    <button onClick={() => setRole('CCM')}>CCM</button>
    <button onClick={() => setRange('day')}>Day view</button>
    <button onClick={() => setRange('month')}>Month view</button>
    <button onClick={() => setCreId('other-cre')}>Other CRE</button>
    <button onClick={() => setCreId('cre')}>Original CRE</button>
    <button onClick={() => setCreId('')}>No CRE</button>
    <button onClick={() => setResponseMonth(9)}>Previous month response</button>
    <button onClick={() => setResponseMonth(10)}>Current month response</button>
    <button onClick={() => setConversion({ appointmentConversionRatePercent: null, lifetimeAppointments: null, lifetimeCalls: null })}>Conversion pending</button>
    <button onClick={() => setConversion({ appointmentConversionRatePercent: 0, lifetimeAppointments: 0, lifetimeCalls: 0 })}>No calls</button>
    <button onClick={() => setTurnover({ status: 'pending' })}>Pending</button>
    <button onClick={() => setTurnover({ status: 'failed' })}>Failed</button>
    <button onClick={() => setTurnover({ status: 'unavailable' })}>Disabled</button>
    <button onClick={() => setTurnover({ status: 'not-complete' })}>Today</button>
    <button onClick={() => setTurnover({ status: 'failed', percent: 50, matched: 1, scheduled: 2, isStale: true })}>Stale failure</button>
    <button onClick={() => setLoading(true)}>Loading</button>
    <button onClick={() => setFreeService(true)}>Free Service</button>
    <PerformancePanel currentRole={role} performanceCreId={creId} performanceRange={range}
      performanceDateLabel="October" performanceMonth={10} performanceYear={2026}
      performanceCallsPage={1} performanceCallsPageSize={25}
      performanceLoading={loading} viewingFreeServicePerformance={freeService}
      performance={{ cre: { id: 'cre' }, period: { year: 2026, month: responseMonth }, performanceRange: 'month', appointmentTurnover: turnover, ...conversion }} />
  </>;
}

createRoot(document.getElementById('root')).render(<Fixture />);
