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

export default function ListStatusCountsBar({ counts, records = [], kind = 'master', loading = false, variant = 'pills' }) {
  const resolved = counts || computeCountsFromRecords(records, kind);
  const items = [
    { key: 'pending', label: 'Pending', value: resolved.pending ?? 0, note: 'Awaiting first contact' },
    { key: 'followUp', label: 'Follow-up', value: resolved.followUp ?? 0, note: 'Scheduled follow-up' },
    { key: 'contacted', label: 'Contacted', value: resolved.contacted ?? 0, note: 'Reached / appointment' },
    { key: 'serviced', label: 'Already serviced', value: resolved.serviced ?? 0, note: 'Service completed' },
  ];
  const emptyLoading = loading && !counts && records.length === 0;
  if (variant === 'cards') {
    return (
      <section className="stats-grid list-status-cards" aria-label="List status summary">
        {items.map((item) => (
          <article key={item.key} className="stat-card">
            <p>{item.label}</p>
            <strong>{emptyLoading ? '—' : item.value}</strong>
            <span>{item.note}</span>
          </article>
        ))}
      </section>
    );
  }
  return (
    <div className="list-status-counts" aria-label="List status summary">
      {items.map((item) => (
        <span key={item.key} className={`list-status-pill is-${item.key === 'followUp' ? 'followup' : item.key}`}>
          <span>{item.label}</span>
          <strong>{emptyLoading ? '—' : item.value}</strong>
        </span>
      ))}
    </div>
  );
}
