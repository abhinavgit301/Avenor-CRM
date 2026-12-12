import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import MasterCallTable from '../src/components/MasterCallTable.jsx';
import ServiceListTable from '../src/components/ServiceListTable.jsx';
import CcmDashboard from '../src/components/views/CcmDashboard.jsx';
import CreDashboard from '../src/components/views/CreDashboard.jsx';
import GmDashboard from '../src/components/views/GmDashboard.jsx';
import PerformancePanel from '../src/components/views/PerformancePanel.jsx';
import '../src/index.css';

const initial = ['A', 'B', 'C', 'D'].map((name) => ({
  id: name, name: `Customer ${name}`, customerId: name, status: 'pending', ccmId: 'team',
}));
const noop = () => {};

export function Fixture() {
  const [records, setRecords] = useState(initial);
  const [serviceRecords, setServiceRecords] = useState(initial.slice(0, 2));
  const [performancePage, setPerformancePage] = useState({ page: 1, pageSize: 50 });
  const appointments = serviceRecords.map((record) => ({
    id: record.id, customer: record.name, vehicle: 'Vehicle', time: '10:00', status: 'BOOKED',
  }));
  const dashboardData = {
    ccm: { todayAppointments: appointments },
    cre: { todayAppointments: appointments },
    gm: { todayAppointments: appointments },
  };
  return (
    <>
      <button onClick={() => setRecords(([a, b, c, d]) => [a, c, d, { ...b, status: 'called' }])}>Call B</button>
      <button onClick={() => setRecords((rows) => rows.filter((row) => row.id !== 'C'))}>Filter C</button>
      <button onClick={() => setRecords((rows) => [...rows].reverse())}>Reverse</button>
      <button onClick={() => setRecords(initial)}>Refresh</button>
      <button onClick={() => setRecords([])}>Empty</button>
      <button onClick={() => setServiceRecords(initial.slice(1, 2))}>Filter service</button>
      <button onClick={() => setRecords((rows) => [...rows, ...Array.from({ length: 50 }, (_, index) => ({
        id: `page-${index}`, name: `Page customer ${index}`, customerId: `page-${index}`, status: 'pending', ccmId: 'team',
      }))])}>Append page</button>
      <button onClick={() => setPerformancePage({ page: 2, pageSize: 50 })}>Performance page 2</button>
      <button onClick={() => setPerformancePage({ page: 2, pageSize: 20 })}>Performance page size 20</button>
      <button onClick={() => setRecords(Array.from({ length: 120 }, (_, index) => ({
        id: `row-${index}`, name: `Customer ${index}`, customerId: `customer-${index}`, status: 'pending', ccmId: 'team',
      })))}>Load 120</button>
      <button onClick={() => setServiceRecords(Array.from({ length: 120 }, (_, index) => ({
        id: `service-${index}`, name: `Service customer ${index}`, customerId: `service-${index}`,
      })))}>Load 120 service</button>
      <section data-testid="master">
        <MasterCallTable records={records} loading={false} currentRole="CCM" allocationCres={[]}
          onOpenProfile={noop} onStartCall={noop} onChangeAssignee={noop} />
      </section>
      <section data-testid="service">
        <ServiceListTable kind="free" records={serviceRecords} loading={false} currentRole="CCM"
          onOpenCustomer={noop} onChangeFollowUpStatus={noop} />
      </section>
      <section data-testid="performance">
        <PerformancePanel currentRole="CRE" performanceRange="month" performanceDateLabel="December"
          performanceCallsPage={performancePage.page} performanceCallsPageSize={performancePage.pageSize}
          performance={{ recentCalls: [{ id: 'call', outcome: 'CONTACTED', createdAt: '2026-01-01' }],
            recentCallsPagination: { ...performancePage, total: 100, totalPages: 5 } }} />
      </section>
      <section data-testid="ccm-dashboard">
        <CcmDashboard dashboardData={dashboardData} allocationCres={[]} freeServiceCres={[]} />
      </section>
      <section data-testid="cre-dashboard">
        <CreDashboard dashboardData={dashboardData} customerPanel={{ mode: 'closed' }} />
      </section>
      <section data-testid="gm-dashboard"><GmDashboard dashboardData={dashboardData} /></section>
    </>
  );
}

createRoot(document.getElementById('root')).render(<Fixture />);
