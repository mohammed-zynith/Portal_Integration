import React, { useState, useEffect, useRef } from 'react';
import { form16Service } from '../../services/form16Service';
import './Form16.css';

const DEFAULT_FINANCIAL_YEARS = ['2025-26', '2026-27', '2024-25'];

const AdminForm16Management = () => {
  const [financialYear, setFinancialYear] = useState('2025-26');
  const [partAFiles, setPartAFiles] = useState([]);
  const [partBFiles, setPartBFiles] = useState([]);
  const [dragPartA, setDragPartA] = useState(false);
  const [dragPartB, setDragPartB] = useState(false);

  const [records, setRecords] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [summary, setSummary] = useState({ total: 0, matched: 0, partial: 0, unmatched: 0, published: 0 });
  const [unparsedFiles, setUnparsedFiles] = useState([]);
  const [selectedIds, setSelectedIds] = useState([]);
  const [manualMapping, setManualMapping] = useState({});

  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [feedback, setFeedback] = useState(null);

  const partAInputRef = useRef(null);
  const partBInputRef = useRef(null);

  const loadRecords = async (fy = financialYear) => {
    setLoading(true);
    try {
      const data = await form16Service.getRecords({ financialYear: fy });
      setRecords(data.records || []);
      setEmployees(data.employees || []);
      setSummary(data.summary || { total: 0, matched: 0, partial: 0, unmatched: 0, published: 0 });
    } catch (err) {
      setFeedback({ type: 'error', text: err.response?.data?.message || 'Failed to load Form 16 records' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadRecords(financialYear);
    setSelectedIds([]);
  }, [financialYear]);

  const appendFiles = (incoming, setter) => {
    const valid = Array.from(incoming || []).filter(f => {
      const n = f.name.toLowerCase();
      return n.endsWith('.pdf') || n.endsWith('.zip');
    });
    if (valid.length === 0) return;
    setter(prev => [...prev, ...valid]);
  };

  const handleUploadAndMatch = async () => {
    if (partAFiles.length === 0 && partBFiles.length === 0) {
      setFeedback({ type: 'error', text: 'Please add at least one Part A or Part B PDF/ZIP file.' });
      return;
    }
    setUploading(true);
    setFeedback(null);
    try {
      const res = await form16Service.uploadForm16Files({
        financialYear,
        partAFiles,
        partBFiles
      });
      setUnparsedFiles(res.summary?.unparsedFiles || []);
      setPartAFiles([]);
      setPartBFiles([]);
      setFeedback({
        type: 'success',
        text: `Processed ${res.summary?.totalParsedPans || 0} PAN(s): ${res.summary?.matched || 0} Matched, ${res.summary?.partial || 0} Partial, ${res.summary?.unmatched || 0} Unmatched.`
      });
      await loadRecords(financialYear);
    } catch (err) {
      setFeedback({ type: 'error', text: err.response?.data?.message || 'Failed to upload Form 16 files' });
    } finally {
      setUploading(false);
    }
  };

  const handleManualMap = async (recordId) => {
    const empId = manualMapping[recordId];
    if (!empId) return;
    try {
      const res = await form16Service.mapEmployee(recordId, empId);
      setFeedback({ type: 'success', text: res.message || 'Employee mapped successfully' });
      await loadRecords(financialYear);
    } catch (err) {
      setFeedback({ type: 'error', text: err.response?.data?.message || 'Failed to map employee' });
    }
  };

  const handlePublish = async () => {
    const eligibleIds = selectedIds.length > 0
      ? selectedIds
      : records.filter(r => r.matchStatus === 'MATCHED' && r.status !== 'PUBLISHED').map(r => r._id);

    if (eligibleIds.length === 0) {
      setFeedback({ type: 'error', text: 'No matched unpublished records available to sign & publish.' });
      return;
    }

    setPublishing(true);
    setFeedback(null);
    try {
      const res = await form16Service.publishRecords({
        recordIds: eligibleIds,
        financialYear
      });
      setFeedback({
        type: 'success',
        text: res.message || `Signed & published ${res.publishedCount} record(s).`
      });
      setSelectedIds([]);
      await loadRecords(financialYear);
    } catch (err) {
      setFeedback({ type: 'error', text: err.response?.data?.message || 'Failed to sign & publish Form 16 records' });
    } finally {
      setPublishing(false);
    }
  };

  const toggleSelect = (id) => {
    setSelectedIds(prev => (prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]));
  };

  const handleDelete = async (id) => {
    if (!window.confirm('Delete this Form 16 record?')) return;
    try {
      await form16Service.deleteRecord(id);
      await loadRecords(financialYear);
    } catch (err) {
      setFeedback({ type: 'error', text: err.response?.data?.message || 'Failed to delete record' });
    }
  };

  return (
    <div className="form16-container">
      <div className="form16-header">
        <div>
          <h2>Form 16 Compliance & Publishing</h2>
          <p>Upload TRACES Part A & Part B PDFs/ZIPs, match employees by PAN, merge, digitally sign, and publish.</p>
        </div>
        <div className="form16-fy-bar">
          <label htmlFor="form16-fy-select">Financial Year:</label>
          <select
            id="form16-fy-select"
            className="form16-select"
            value={financialYear}
            onChange={(e) => setFinancialYear(e.target.value)}
          >
            {DEFAULT_FINANCIAL_YEARS.map(fy => (
              <option key={fy} value={fy}>FY {fy}</option>
            ))}
          </select>
        </div>
      </div>

      {feedback && (
        <div className={`form16-alert ${feedback.type}`}>
          {feedback.text}
        </div>
      )}

      {unparsedFiles.length > 0 && (
        <div className="form16-alert error">
          Could not extract a valid 10-character PAN from: {unparsedFiles.map(u => `${u.part}: ${u.filename}`).join(', ')}
        </div>
      )}

      <div className="form16-dropzones">
        {/* Part A Dropzone */}
        <div
          className={`form16-dropzone ${dragPartA ? 'drag-over' : ''}`}
          onClick={() => partAInputRef.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setDragPartA(true); }}
          onDragLeave={() => setDragPartA(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragPartA(false);
            appendFiles(e.dataTransfer.files, setPartAFiles);
          }}
        >
          <input
            ref={partAInputRef}
            type="file"
            multiple
            accept=".pdf,.zip,application/pdf,application/zip"
            style={{ display: 'none' }}
            onChange={(e) => {
              appendFiles(e.target.files, setPartAFiles);
              e.target.value = '';
            }}
          />
          <div style={{ fontSize: '28px' }}>📄</div>
          <h3>Form 16 Part A PDFs</h3>
          <p>Drag & drop multiple Part A PDFs or a .zip archive here, or click to browse</p>
          {partAFiles.length > 0 && (
            <div className="form16-file-list" onClick={(e) => e.stopPropagation()}>
              {partAFiles.map((file, idx) => (
                <span key={`${file.name}-${idx}`} className="form16-file-chip">
                  {file.name}
                  <button type="button" onClick={() => setPartAFiles(prev => prev.filter((_, i) => i !== idx))}>×</button>
                </span>
              ))}
            </div>
          )}
        </div>

        {/* Part B Dropzone */}
        <div
          className={`form16-dropzone ${dragPartB ? 'drag-over' : ''}`}
          onClick={() => partBInputRef.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setDragPartB(true); }}
          onDragLeave={() => setDragPartB(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragPartB(false);
            appendFiles(e.dataTransfer.files, setPartBFiles);
          }}
        >
          <input
            ref={partBInputRef}
            type="file"
            multiple
            accept=".pdf,.zip,application/pdf,application/zip"
            style={{ display: 'none' }}
            onChange={(e) => {
              appendFiles(e.target.files, setPartBFiles);
              e.target.value = '';
            }}
          />
          <div style={{ fontSize: '28px' }}>📑</div>
          <h3>Form 16 Part B PDFs</h3>
          <p>Drag & drop multiple Part B PDFs or a .zip archive here, or click to browse</p>
          {partBFiles.length > 0 && (
            <div className="form16-file-list" onClick={(e) => e.stopPropagation()}>
              {partBFiles.map((file, idx) => (
                <span key={`${file.name}-${idx}`} className="form16-file-chip">
                  {file.name}
                  <button type="button" onClick={() => setPartBFiles(prev => prev.filter((_, i) => i !== idx))}>×</button>
                </span>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="form16-actions-bar">
        <button
          type="button"
          className="form16-btn-primary"
          disabled={uploading || (partAFiles.length === 0 && partBFiles.length === 0)}
          onClick={handleUploadAndMatch}
        >
          {uploading ? 'Parsing, Matching & Merging...' : 'Upload, Match & Merge PDFs'}
        </button>

        <button
          type="button"
          className="form16-btn-success"
          disabled={publishing || records.filter(r => r.matchStatus === 'MATCHED').length === 0}
          onClick={handlePublish}
        >
          {publishing
            ? 'Signing & Publishing...'
            : selectedIds.length > 0
              ? `Digitally Sign & Publish (${selectedIds.length} Selected)`
              : 'Digitally Sign & Publish All Matched'}
        </button>
      </div>

      {/* Validation Summary */}
      <div className="form16-summary-grid">
        <div className="form16-summary-card">
          <div className="label">Total Records</div>
          <div className="value">{summary.total}</div>
        </div>
        <div className="form16-summary-card matched">
          <div className="label">Matched</div>
          <div className="value">{summary.matched}</div>
        </div>
        <div className="form16-summary-card partial">
          <div className="label">Partial (A or B only)</div>
          <div className="value">{summary.partial}</div>
        </div>
        <div className="form16-summary-card unmatched">
          <div className="label">Unmatched PAN</div>
          <div className="value">{summary.unmatched}</div>
        </div>
        <div className="form16-summary-card published">
          <div className="label">Published</div>
          <div className="value">{summary.published}</div>
        </div>
      </div>

      {/* Records Table */}
      <div className="form16-table-wrap">
        <table className="form16-table">
          <thead>
            <tr>
              <th>Select</th>
              <th>PAN</th>
              <th>Employee</th>
              <th>Part A</th>
              <th>Part B</th>
              <th>Validation</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan="8" style={{ textAlign: 'center', padding: '24px' }}>Loading Form 16 records...</td>
              </tr>
            ) : records.length === 0 ? (
              <tr>
                <td colSpan="8" style={{ textAlign: 'center', padding: '24px', color: '#64748b' }}>
                  No Form 16 records uploaded for FY {financialYear} yet.
                </td>
              </tr>
            ) : (
              records.map((rec) => (
                <tr key={rec._id}>
                  <td>
                    <input
                      type="checkbox"
                      disabled={rec.matchStatus !== 'MATCHED'}
                      checked={selectedIds.includes(rec._id)}
                      onChange={() => toggleSelect(rec._id)}
                    />
                  </td>
                  <td style={{ fontWeight: 700, fontFamily: 'monospace' }}>{rec.pan}</td>
                  <td>
                    {rec.employee ? (
                      <div>
                        <div style={{ fontWeight: 600 }}>{rec.employee.name}</div>
                        <div style={{ fontSize: '12px', color: '#64748b' }}>{rec.employeeId}</div>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        <select
                          className="form16-select"
                          style={{ padding: '6px 8px', fontSize: '12px' }}
                          value={manualMapping[rec._id] || ''}
                          onChange={(e) => setManualMapping(prev => ({ ...prev, [rec._id]: e.target.value }))}
                        >
                          <option value="">-- Map Employee --</option>
                          {employees.map(emp => (
                            <option key={emp.employeeId} value={emp.employeeId}>
                              {emp.employeeId} - {emp.name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="form16-btn-secondary"
                          onClick={() => handleManualMap(rec._id)}
                        >
                          Link
                        </button>
                      </div>
                    )}
                  </td>
                  <td>{rec.partAUrl ? '✅ Uploaded' : '❌ Missing'}</td>
                  <td>{rec.partBUrl ? '✅ Uploaded' : '❌ Missing'}</td>
                  <td>
                    <span className={`form16-badge ${rec.matchStatus.toLowerCase()}`}>
                      {rec.matchStatus}
                    </span>
                  </td>
                  <td>
                    <span className={`form16-badge ${rec.status.toLowerCase()}`}>
                      {rec.status}
                    </span>
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: '8px' }}>
                      {(rec.mergedSignedUrl || rec.mergedUnsignedUrl) && (
                        <button
                          type="button"
                          className="form16-btn-secondary"
                          onClick={() =>
                            form16Service.downloadAdminRecord(rec._id, `Form16_${rec.pan}_${rec.financialYear}.pdf`)
                          }
                        >
                          Download PDF
                        </button>
                      )}
                      <button
                        type="button"
                        className="form16-btn-danger"
                        onClick={() => handleDelete(rec._id)}
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export default AdminForm16Management;
