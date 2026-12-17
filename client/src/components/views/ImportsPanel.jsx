import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, FileUp } from 'lucide-react';
import api from '../../lib/api.js';
import { buildMappedCsv, parseSpreadsheetFile } from '../../lib/spreadsheetParser.js';
import ImportErrors from '../ImportErrors.jsx';

const RO_TARGET_FIELDS = [
  { key: 'roNumber', label: 'Repair Order No *', csvHeader: 'repairOrderNo', required: true, aliases: ['repairorderno', 'ronumber', 'ro', 'repairorder'] },
  { key: 'vin', label: 'Vehicle VIN *', csvHeader: 'vin', required: true, aliases: ['vin', 'chassisno', 'chassis'] },
  { key: 'registrationNumber', label: 'Registration No', csvHeader: 'registrationNumber', required: false, aliases: ['registrationnumber', 'regno', 'registration'] },
  { key: 'customerName', label: 'Customer Name', csvHeader: 'customerName', required: false, aliases: ['customername', 'name', 'fullname'] },
  { key: 'mobileNumber', label: 'Mobile Number', csvHeader: 'mobileNumber', required: false, aliases: ['mobilenumber', 'mobile', 'phone'] },
  { key: 'model', label: 'Model', csvHeader: 'model', required: false, aliases: ['model', 'vehiclemodel'] },
  { key: 'visitDate', label: 'Visit Date', csvHeader: 'visitDate', required: false, aliases: ['visitdate', 'rodate', 'date'] },
  { key: 'saleDate', label: 'Sale Date', csvHeader: 'saleDate', required: false, aliases: ['saledate', 'deliverydate'] },
  { key: 'totalAmount', label: 'Total Amount', csvHeader: 'totalAmount', required: false, aliases: ['totalamount', 'amount'] },
];

const MONTHLY_TARGET_FIELDS = [
  { key: 'customerName', label: 'Customer Name *', csvHeader: 'customerName', required: true, aliases: ['customername', 'name', 'fullname'] },
  { key: 'mobileNumber', label: 'Mobile Number *', csvHeader: 'mobileNumber', required: true, aliases: ['mobilenumber', 'mobile', 'phone'] },
  { key: 'vin', label: 'Vehicle VIN *', csvHeader: 'vin', required: true, aliases: ['vin', 'chassisno', 'chassis'] },
  { key: 'registrationNumber', label: 'Registration No', csvHeader: 'registrationNumber', required: false, aliases: ['registrationnumber', 'regno', 'registration'] },
  { key: 'model', label: 'Model', csvHeader: 'model', required: false, aliases: ['model', 'vehiclemodel'] },
  { key: 'email', label: 'Email', csvHeader: 'email', required: false, aliases: ['email', 'emailaddress'] },
];

function autoMapHeaders(headers, targetFields) {
  const mapping = {};
  const normalized = headers.map((h) => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, ''));
  for (const field of targetFields) {
    const idx = normalized.findIndex((h) => field.aliases.includes(h) || h === field.key.toLowerCase());
    if (idx >= 0) mapping[field.key] = String(idx);
  }
  return mapping;
}

export default function ImportsPanel(props) {
  const {
    canImport,
    confirmPermanentDeletion,
    currentRole,
    displayedImports,
    importError,
    importMessage,
    importRecoverySaving,
    importRollbackBatch,
    importRollbackError,
    importRollbackSaving,
    importsLoading,
    importsMoreLoading,
    importsHasMore,
    loadMoreImportHistory,
    openPermanentDeletionPreview,
    permanentDeletion,
    permanentDeletionError,
    permanentDeletionPreviewLoading,
    permanentDeletionSaving,
    recoverImport,
    rollbackImport,
    setImportMessage,
    setImportRollbackBatch,
    setImportRollbackError,
    setPermanentDeletion,
    setPermanentDeletionError,
  } = props;

  const [activeTab, setActiveTab] = useState('repair_order'); // 'repair_order' | 'monthly_customer_data' | 'history'
  const [destinations, setDestinations] = useState({ franchises: [], workshops: [] });
  const [destLoading, setDestLoading] = useState(true);
  const [destError, setDestError] = useState('');
  const [selectedFranchiseId, setSelectedFranchiseId] = useState('');
  const [selectedWorkshopId, setSelectedWorkshopId] = useState('');

  // Shared upload / mapping / preview state
  const [fileObj, setFileObj] = useState(null);
  const [parsedSheet, setParsedSheet] = useState(null); // { headers, rows }
  const [columnMapping, setColumnMapping] = useState({});
  const [monthlyPeriod, setMonthlyPeriod] = useState(() => {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() + 1 };
  });
  const [previewData, setPreviewData] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [executionResult, setExecutionResult] = useState(null);
  const [localError, setLocalError] = useState('');
  const requestKeyRef = useRef(null);

  // History filters (Franchise -> Workshop)
  const [historyFranchiseId, setHistoryFranchiseId] = useState('');
  const [historyWorkshopId, setHistoryWorkshopId] = useState('');

  useEffect(() => {
    let active = true;
    async function loadDestinations() {
      setDestLoading(true);
      setDestError('');
      try {
        const res = await api.get('/imports/destinations');
        if (!active) return;
        const franchises = res.data.franchises || [];
        const workshops = res.data.workshops || [];
        setDestinations({ franchises, workshops });
        if (franchises.length === 1) setSelectedFranchiseId(franchises[0].id);
        if (workshops.length === 1) {
          setSelectedWorkshopId(workshops[0].id);
          if (workshops[0].franchiseId) setSelectedFranchiseId(workshops[0].franchiseId);
        }
      } catch (err) {
        if (active) setDestError(err.response?.data?.message || 'Could not load import destinations.');
      } finally {
        if (active) setDestLoading(false);
      }
    }
    loadDestinations();
    return () => { active = false; };
  }, []);

  const availableWorkshops = useMemo(() => {
    if (!selectedFranchiseId) return destinations.workshops;
    return destinations.workshops.filter((w) => w.franchiseId === selectedFranchiseId);
  }, [destinations.workshops, selectedFranchiseId]);

  const selectedWorkshop = useMemo(
    () => destinations.workshops.find((w) => w.id === selectedWorkshopId) || null,
    [destinations.workshops, selectedWorkshopId],
  );
  const selectedFranchise = useMemo(
    () => destinations.franchises.find((f) => f.id === (selectedWorkshop?.franchiseId || selectedFranchiseId)) || null,
    [destinations.franchises, selectedWorkshop, selectedFranchiseId],
  );

  const targetFields = activeTab === 'monthly_customer_data' ? MONTHLY_TARGET_FIELDS : RO_TARGET_FIELDS;

  async function handleFileSelect(file) {
    setLocalError('');
    setPreviewData(null);
    setExecutionResult(null);
    requestKeyRef.current = null;
    setFileObj(file || null);
    if (!file) {
      setParsedSheet(null);
      return;
    }
    if (file.size > 1_800_000) {
      setLocalError('File must be smaller than 1.8 MB.');
      setParsedSheet(null);
      return;
    }
    const parsed = await parseSpreadsheetFile(file);
    if (parsed.error) {
      setLocalError(parsed.error);
      setParsedSheet(null);
      return;
    }
    setParsedSheet(parsed);
    setColumnMapping(autoMapHeaders(parsed.headers, targetFields));
  }

  async function runDryRunPreview(event) {
    event.preventDefault();
    if (!selectedWorkshopId) {
      setLocalError('Select a Franchise and Workshop before previewing.');
      return;
    }
    if (!parsedSheet) {
      setLocalError('Upload a valid CSV or XLSX file first.');
      return;
    }
    const csvContent = buildMappedCsv(parsedSheet.headers, parsedSheet.rows, columnMapping, targetFields);
    setPreviewLoading(true);
    setLocalError('');
    setPreviewData(null);
    try {
      if (activeTab === 'repair_order') {
        const res = await api.post('/imports/repair-orders/preview', {
          franchiseId: selectedFranchise?.id || undefined,
          workshopId: selectedWorkshopId,
          fileName: fileObj?.name || 'repair-orders.csv',
          content: csvContent,
        });
        setPreviewData({ kind: 'repair_order', csvContent, ...res.data });
      } else {
        const res = await api.post('/imports/monthly-customer-data/preview', {
          franchiseId: selectedFranchise?.id || undefined,
          workshopId: selectedWorkshopId,
          fileName: fileObj?.name || 'monthly-customers.csv',
          year: monthlyPeriod.year,
          month: monthlyPeriod.month,
          content: csvContent,
        });
        setPreviewData({ kind: 'monthly_customer_data', csvContent, ...res.data });
      }
    } catch (err) {
      setLocalError(err.response?.data?.message || 'Dry-run preview failed.');
    } finally {
      setPreviewLoading(false);
    }
  }

  async function confirmExecuteImport() {
    if (!previewData || !selectedWorkshopId) return;
    setExecuting(true);
    setLocalError('');
    setImportMessage('');
    try {
      const key = requestKeyRef.current || (requestKeyRef.current = window.crypto.randomUUID());
      if (previewData.kind === 'repair_order') {
        const res = await api.post('/imports/repair-orders', {
          franchiseId: selectedFranchise?.id || undefined,
          workshopId: selectedWorkshopId,
          fileName: fileObj?.name || 'repair-orders.csv',
          content: previewData.csvContent,
        }, { headers: { 'Idempotency-Key': key } });
        setExecutionResult({ kind: 'repair_order', ...res.data });
      } else {
        const res = await api.post('/imports/monthly-customer-data', {
          franchiseId: selectedFranchise?.id || undefined,
          workshopId: selectedWorkshopId,
          fileName: fileObj?.name || 'monthly-customers.csv',
          year: monthlyPeriod.year,
          month: monthlyPeriod.month,
          content: previewData.csvContent,
        }, { headers: { 'Idempotency-Key': key } });
        setExecutionResult({ kind: 'monthly_customer_data', ...res.data });
      }
      setPreviewData(null);
      setFileObj(null);
      setParsedSheet(null);
      requestKeyRef.current = null;
      setImportMessage('Import completed and recorded in Import History.');
    } catch (err) {
      setLocalError(err.response?.data?.message || 'Import execution failed.');
    } finally {
      setExecuting(false);
    }
  }

  function downloadRejectedRows(errors = []) {
    if (!errors.length) return;
    const header = 'rowNumber,vin,errorCode,errorMessage';
    const lines = errors.map((e) => [e.rowNumber, e.vin || '', e.errorCode || '', `"${String(e.errorMessage || '').replaceAll('"', '""')}"`].join(','));
    const blob = new Blob([[header, ...lines].join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'rejected-rows.csv';
    a.click();
    URL.revokeObjectURL(url);
  }

  const filteredHistory = useMemo(() => {
    return displayedImports.filter((b) => {
      if (historyFranchiseId && b.franchiseId !== historyFranchiseId) return false;
      if (historyWorkshopId && b.workshopId !== historyWorkshopId) return false;
      return true;
    });
  }, [displayedImports, historyFranchiseId, historyWorkshopId]);

  if (!canImport || currentRole === 'CRE' || currentRole === 'FREE_SERVICE_CRE') {
    return <section className="customer-workspace"><p className="form-alert error">Import access is limited to Admin, GM, and CCM accounts.</p></section>;
  }

  return (
    <section className="customer-workspace">
      <section className="panel" style={{ marginBottom: '1rem' }}>
        <div className="panel-header">
          <div>
            <h2>Data Imports</h2>
            <p className="performance-note">Franchise → Workshop destination model (CSV &amp; XLSX)</p>
          </div>
          <div className="inline-actions">
            <button type="button" className={activeTab === 'repair_order' ? 'primary-btn compact-btn' : 'outline-btn compact-btn'} onClick={() => { setActiveTab('repair_order'); setPreviewData(null); setLocalError(''); }}>Repair Order Import</button>
            <button type="button" className={activeTab === 'monthly_customer_data' ? 'primary-btn compact-btn' : 'outline-btn compact-btn'} onClick={() => { setActiveTab('monthly_customer_data'); setPreviewData(null); setLocalError(''); }}>Monthly Customer Data Import</button>
            <button type="button" className={activeTab === 'history' ? 'primary-btn compact-btn' : 'outline-btn compact-btn'} onClick={() => setActiveTab('history')}>Import History &amp; Reconciliation</button>
          </div>
        </div>
        {(importError || localError || destError) && <p className="form-alert error" role="alert">{localError || importError || destError}</p>}
        {importMessage && <p className="form-alert success" role="status">{importMessage}</p>}
      </section>

      {activeTab !== 'history' && (
        <>
          <section className="panel" style={{ marginBottom: '1rem' }}>
            <div className="panel-header">
              <h3>1. Target Destination (Franchise → Workshop)</h3>
              {selectedWorkshop && (
                <span className="badge badge-blue">
                  {selectedFranchise?.name || 'Franchise'} → {selectedWorkshop.name}
                  {selectedWorkshop.gmName ? ` (GM: ${selectedWorkshop.gmName})` : ' (Independent Workshop)'}
                </span>
              )}
            </div>
            <div className="form-grid">
              {currentRole === 'ADMIN' ? (
                <>
                  <label>Franchise
                    <select disabled={destLoading || executing} value={selectedFranchiseId} onChange={(e) => { setSelectedFranchiseId(e.target.value); setSelectedWorkshopId(''); setPreviewData(null); }}>
                      <option value="">{destLoading ? 'Loading…' : 'Select Franchise'}</option>
                      {destinations.franchises.map((f) => <option key={f.id} value={f.id}>{f.name}{f.location ? ` · ${f.location}` : ''}</option>)}
                    </select>
                  </label>
                  <label>Workshop
                    <select required disabled={destLoading || executing} value={selectedWorkshopId} onChange={(e) => { setSelectedWorkshopId(e.target.value); setPreviewData(null); }}>
                      <option value="">Select Workshop</option>
                      {availableWorkshops.map((w) => <option key={w.id} value={w.id}>{w.name}{w.gmName ? ` · GM: ${w.gmName}` : ' · No GM'}</option>)}
                    </select>
                  </label>
                </>
              ) : currentRole === 'GM' ? (
                <>
                  <label>Franchise
                    <input readOnly value={selectedFranchise?.name || 'Assigned Franchise'} />
                  </label>
                  <label>Workshop
                    <select required disabled={destLoading || executing} value={selectedWorkshopId} onChange={(e) => { setSelectedWorkshopId(e.target.value); setPreviewData(null); }}>
                      <option value="">Select Workshop</option>
                      {availableWorkshops.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                    </select>
                  </label>
                </>
              ) : (
                <>
                  <label>Franchise<input readOnly value={selectedFranchise?.name || 'Assigned Franchise'} /></label>
                  <label>Workshop<input readOnly value={selectedWorkshop?.name || 'Assigned Workshop'} /></label>
                </>
              )}
              {activeTab === 'monthly_customer_data' && (
                <>
                  <label>Year<input type="number" min="2020" max="2100" value={monthlyPeriod.year} onChange={(e) => setMonthlyPeriod((p) => ({ ...p, year: Number(e.target.value) }))} /></label>
                  <label>Month<input type="number" min="1" max="12" value={monthlyPeriod.month} onChange={(e) => setMonthlyPeriod((p) => ({ ...p, month: Number(e.target.value) }))} /></label>
                </>
              )}
            </div>
            {!destLoading && availableWorkshops.length === 0 && (
              <p className="performance-note" style={{ marginTop: '0.5rem' }}>No active Workshops available for this selection.</p>
            )}
          </section>

          <form className="panel import-form" onSubmit={runDryRunPreview} style={{ marginBottom: '1rem' }}>
            <div className="panel-header">
              <h3>2. Upload &amp; Map Columns</h3>
              <span>CSV or XLSX, up to 1.8 MB</span>
            </div>
            <div className="upload-row">
              <label className="file-picker">
                <FileUp size={18} aria-hidden="true" />
                <span>{fileObj?.name || 'Choose CSV or XLSX file'}</span>
                <input type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={executing || previewLoading} onChange={(e) => handleFileSelect(e.target.files?.[0] || null)} />
              </label>
              <button type="submit" className="primary-btn" disabled={!parsedSheet || !selectedWorkshopId || previewLoading || executing}>
                {previewLoading ? 'Validating…' : 'Preview Import'}
              </button>
            </div>

            {parsedSheet && (
              <div style={{ marginTop: '0.75rem' }}>
                <p className="performance-note">Detected {parsedSheet.rows.length} rows and {parsedSheet.headers.length} columns. Verify column mapping:</p>
                <div className="form-grid" style={{ marginTop: '0.5rem' }}>
                  {targetFields.map((field) => (
                    <label key={field.key}>{field.label}
                      <select value={columnMapping[field.key] ?? ''} onChange={(e) => setColumnMapping((m) => ({ ...m, [field.key]: e.target.value }))}>
                        <option value="">(Not mapped)</option>
                        {parsedSheet.headers.map((h, idx) => <option key={`${h}-${idx}`} value={String(idx)}>{h || `Column ${idx + 1}`}</option>)}
                      </select>
                    </label>
                  ))}
                </div>
              </div>
            )}

            {executing && (
              <div className="import-progress" role="status" aria-live="polite" style={{ marginTop: '0.75rem' }}>
                <span>Importing and saving records. Please keep this page open.</span>
                <div className="import-progress-track" role="progressbar" aria-label="Import in progress"><span /></div>
              </div>
            )}
          </form>

          {previewData && (
            <section className="panel" style={{ marginBottom: '1rem', border: '1px solid #cbd5e1' }}>
              <div className="panel-header">
                <h3>3. Dry-Run Preview</h3>
                <div className="inline-actions">
                  <button type="button" className="outline-btn compact-btn" disabled={executing} onClick={() => setPreviewData(null)}>Cancel</button>
                  <button type="button" className="primary-btn compact-btn" disabled={executing} onClick={confirmExecuteImport}>
                    {executing ? 'Executing…' : 'Confirm & Execute Import'}
                  </button>
                </div>
              </div>
              {previewData.kind === 'repair_order' ? (
                <div className="import-counts">
                  {[['Total', previewData.summary?.total], ['Valid', previewData.summary?.valid], ['Duplicate RO', previewData.summary?.duplicate], ['Ownership Conflict', previewData.summary?.ownershipConflict], ['Rejected', previewData.summary?.rejected]].map(([label, value]) => (
                    <div key={label}><span>{label}</span><strong>{value ?? 0}</strong></div>
                  ))}
                </div>
              ) : (
                <div className="import-counts">
                  {[['Total', previewData.totalRows], ['Valid', previewData.addedRows], ['Duplicate', previewData.skippedRows], ['Rejected', previewData.rejectedRows]].map(([label, value]) => (
                    <div key={label}><span>{label}</span><strong>{value ?? 0}</strong></div>
                  ))}
                </div>
              )}
            </section>
          )}

          {executionResult && (
            <section className="panel import-result" role="status">
              <div className="panel-header">
                <h3>Import Summary</h3>
                {executionResult.errors?.length > 0 && (
                  <button type="button" className="outline-btn compact-btn" onClick={() => downloadRejectedRows(executionResult.errors)}>
                    <Download size={14} aria-hidden="true" /> Download Rejected / Flagged Rows
                  </button>
                )}
              </div>
              {executionResult.batch && (
                <div className="import-counts">
                  {[['Rows', executionResult.batch.totalRows], ['Created', executionResult.batch.createdRows], ['Appended', executionResult.batch.appendedRows], ['Skipped', executionResult.batch.skippedRows], ['Rejected', executionResult.batch.rejectedRows], ['Flagged', executionResult.batch.flaggedRows]].map(([label, value]) => (
                    <div key={label}><span>{label}</span><strong>{value ?? 0}</strong></div>
                  ))}
                </div>
              )}
            </section>
          )}
        </>
      )}

      {activeTab === 'history' && (
        <section className="panel customer-list-panel">
          <div className="panel-header import-history-header">
            <h3>Import History &amp; Reconciliation</h3>
            <div className="inline-actions">
              {currentRole === 'ADMIN' && (
                <select aria-label="Filter by Franchise" value={historyFranchiseId} onChange={(e) => { setHistoryFranchiseId(e.target.value); setHistoryWorkshopId(''); }}>
                  <option value="">All Franchises</option>
                  {destinations.franchises.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                </select>
              )}
              {['ADMIN', 'GM'].includes(currentRole) && (
                <select aria-label="Filter by Workshop" value={historyWorkshopId} onChange={(e) => setHistoryWorkshopId(e.target.value)}>
                  <option value="">All Workshops</option>
                  {destinations.workshops.filter((w) => !historyFranchiseId || w.franchiseId === historyFranchiseId).map((w) => (
                    <option key={w.id} value={w.id}>{w.name}</option>
                  ))}
                </select>
              )}
              <span aria-live="polite">{importsLoading ? 'Loading…' : `${filteredHistory.length} batches`}</span>
            </div>
          </div>
          <div className="table-scroll">
            <table className="import-history-table">
              <thead><tr><th>Import ID</th><th>File</th><th>Franchise / Workshop</th><th>GM</th><th>Imported by</th><th>Imported</th><th>Status</th><th>Row progress</th><th>Changed</th><th>Created</th><th>Appended</th><th>Skipped</th><th>Rejected</th><th>Flagged</th>{currentRole === 'ADMIN' && <th>Rollback / recovery</th>}</tr></thead>
              <tbody>
                {filteredHistory.map((batch) => {
                  const changedRecords = (batch.affectedCustomers || 0) + (batch.affectedVehicles || 0) + (batch.affectedRepairOrders || 0) + (batch.affectedCallListEntries || 0) + (batch.affectedAllocations || 0) + (batch.affectedMonthlyEntries || 0);
                  return (
                    <tr key={batch.id}>
                      <td><code className="import-batch-id" title={batch.id}>{batch.id}</code></td>
                      <td>
                        {batch.fileName}
                        {batch.importType === 'monthly_customer_data' && <small className="import-history-subtext">Monthly customer data</small>}
                        {batch.rowErrors?.length > 0 && <details className="row-error-details"><summary>{batch.rowErrors.length} row issues</summary><ImportErrors errors={batch.rowErrors.map((row) => ({ ...row, status: row.errorCode.toLowerCase().includes('conflict') ? 'flagged' : row.errorCode.toLowerCase().includes('duplicate') ? 'skipped' : 'rejected' }))} /></details>}
                      </td>
                      <td>{batch.franchiseNameSnapshot ? `${batch.franchiseNameSnapshot} → ` : ''}{batch.workshopNameSnapshot || batch.ccmNameSnapshot || batch.ccmId || '—'}</td>
                      <td>{batch.gmNameSnapshot || '—'}</td>
                      <td>{batch.importedBy?.name || (batch.importedByUserId ? 'Deleted account' : 'Unknown')}</td>
                      <td>{new Date(batch.createdAt).toLocaleString()}</td>
                      <td>{batch.status}</td>
                      <td>{batch.processedRows == null ? `Unknown / ${batch.totalRows}` : `${batch.processedRows} / ${batch.totalRows}`}</td>
                      <td>{batch.processingStartedAt ? changedRecords : 'Unavailable'}</td>
                      <td>{batch.createdRows}</td><td>{batch.appendedRows}</td><td>{batch.skippedRows}</td><td>{batch.rejectedRows}</td><td>{batch.flaggedRows}</td>
                      {currentRole === 'ADMIN' && (
                        <td>
                          {['completed', 'failed'].includes(batch.status) && batch.rollbackSupported ? (
                            <>
                              <button type="button" className="outline-btn import-rollback-trigger" disabled={importRollbackSaving} onClick={() => { setImportRollbackBatch(batch); setImportRollbackError(''); }}>Roll back</button>
                              <button type="button" className="danger-btn import-rollback-trigger" disabled={permanentDeletionPreviewLoading || permanentDeletionSaving} onClick={() => openPermanentDeletionPreview(batch)}>Permanently delete</button>
                            </>
                          ) : ['processing', 'failed'].includes(batch.status) && !batch.rollbackSupported ? (
                            <button type="button" className="outline-btn import-rollback-trigger" disabled={importRecoverySaving} onClick={() => recoverImport(batch)}>{importRecoverySaving ? 'Checking…' : 'Recover'}</button>
                          ) : (
                            <span className="import-rollback-unavailable">{batch.status}</span>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
                {!importsLoading && filteredHistory.length === 0 && <tr><td colSpan={currentRole === 'ADMIN' ? 15 : 14} className="empty-state">No imports recorded.</td></tr>}
              </tbody>
            </table>
          </div>
          {importsHasMore && (
            <div className="import-history-load-more">
              <button type="button" className="outline-btn" disabled={importsMoreLoading || importsLoading} onClick={loadMoreImportHistory}>
                {importsMoreLoading ? 'Loading…' : 'Load 20 more'}
              </button>
            </div>
          )}
        </section>
      )}

      {importRollbackBatch && (
        <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !importRollbackSaving) setImportRollbackBatch(null); }}>
          <section className="modal-card import-rollback-modal" role="dialog" aria-modal="true">
            <h3>Roll back repair-order import?</h3>
            <p>This will reverse only the recorded changes from this import.</p>
            <dl className="import-rollback-details">
              <div><dt>File</dt><dd>{importRollbackBatch.fileName}</dd></div>
              <div><dt>Batch ID</dt><dd>{importRollbackBatch.id}</dd></div>
            </dl>
            {importRollbackError && <p className="form-alert error" role="alert">{importRollbackError}</p>}
            <div className="form-actions">
              <button type="button" className="outline-btn" disabled={importRollbackSaving} onClick={() => setImportRollbackBatch(null)}>Cancel</button>
              <button type="button" className="danger-btn" disabled={importRollbackSaving} onClick={() => rollbackImport(importRollbackBatch)}>{importRollbackSaving ? 'Rolling back…' : 'Confirm rollback'}</button>
            </div>
          </section>
        </div>
      )}

      {permanentDeletion && (
        <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !permanentDeletionSaving) { setPermanentDeletion(null); setPermanentDeletionError(''); } }}>
          <section className="modal-card import-rollback-modal" role="dialog" aria-modal="true">
            <h3>Permanently delete import and dependencies?</h3>
            {permanentDeletionPreviewLoading ? <p role="status">Preparing deletion preview…</p> : (
              <dl className="import-rollback-details">
                <div><dt>Original file</dt><dd>{permanentDeletion.preview.fileName}</dd></div>
                <div><dt>Total records to delete</dt><dd>{permanentDeletion.preview.totalRecordsDeleted}</dd></div>
                <div><dt>Customers / vehicles</dt><dd>{permanentDeletion.preview.counts.customers} / {permanentDeletion.preview.counts.vehicles}</dd></div>
              </dl>
            )}
            {permanentDeletionError && <p className="form-alert error" role="alert">{permanentDeletionError}</p>}
            <div className="form-actions">
              <button type="button" className="outline-btn" disabled={permanentDeletionSaving} onClick={() => { setPermanentDeletion(null); setPermanentDeletionError(''); }}>Cancel</button>
              <button type="button" className="danger-btn" disabled={permanentDeletionSaving || permanentDeletionPreviewLoading || permanentDeletion.preview.alreadyDeleted || permanentDeletion.preview.deletionBlocked || !permanentDeletion.preview.confirmationToken} onClick={confirmPermanentDeletion}>
                {permanentDeletionSaving ? 'Deleting permanently…' : 'Confirm permanent deletion'}
              </button>
            </div>
          </section>
        </div>
      )}
    </section>
  );
}
