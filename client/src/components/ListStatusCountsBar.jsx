function computeCountsFromRecords(records = [], kind = 'master') {
  const counts = { pending: 0, followUp: 0, contacted: 0, serviced: 0 };
  for (const item of records) {
    if (!item) continue;
    if (kind === 'free') {
      if (item.callStatus === 'Already serviced' || item.lastCall?.outcome === 'ALREADY_SERVICED') counts.serviced += 1;
      else if (item.callStatus === 'Follow-up' || item.followUp) counts.followUp += 1;
      else if (item.callStatus && !['Not called', 'Not contacted'].includes(item.callStatus)) counts.contacted += 1;
      else counts.pending += 1;
      continue;
    }
    if (kind === 'warranty') {
      const outcome = item.lastCall?.outcome;
      if (outcome === 'ALREADY_SERVICED') counts.serviced += 1;
      else if (item.followUp || outcome === 'FOLLOW_UP_LATER' || outcome === 'CALLBACK') counts.followUp += 1;
      else if (item.contactStatus === 'Contacted') counts.contacted += 1;
      else counts.pending += 1;
      continue;
    }
    const target = item.serviceRecord || item;
    const status = String(target?.status || 'pending').toLowerCase();
    const outcome = item.lastCall?.outcome || target?.lastCall?.outcome;
    if (status === 'serviced' || outcome === 'ALREADY_SERVICED') counts.serviced += 1;
    else if (status === 'follow-up' || (kind === 'followup-service' && item.id)) counts.followUp += 1;
    else if (status === 'contacted' || status === 'appointment') counts.contacted += 1;
    else counts.pending += 1;
  }
  return counts;
}

export default function ListStatusCountsBar({ counts, records = [], kind = 'master', loading = false }) {
  const resolved = counts || computeCountsFromRecords(records, kind);
  return (
    <div className="list-status-counts" aria-label="List status summary">
      <span className="list-status-pill is-pending">
        <span>Pending</span>
        <strong>{loading && !counts && records.length === 0 ? '—' : (resolved.pending ?? 0)}</strong>
      </span>
      <span className="list-status-pill is-followup">
        <span>Follow-up</span>
        <strong>{loading && !counts && records.length === 0 ? '—' : (resolved.followUp ?? 0)}</strong>
      </span>
      <span className="list-status-pill is-contacted">
        <span>Contacted</span>
        <strong>{loading && !counts && records.length === 0 ? '—' : (resolved.contacted ?? 0)}</strong>
      </span>
      <span className="list-status-pill is-serviced">
        <span>Already serviced</span>
        <strong>{loading && !counts && records.length === 0 ? '—' : (resolved.serviced ?? 0)}</strong>
      </span>
    </div>
  );
}
