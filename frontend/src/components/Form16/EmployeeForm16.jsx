import React, { useState, useEffect } from 'react';
import { form16Service } from '../../services/form16Service';
import './Form16.css';

const EmployeeForm16 = () => {
  const [records, setRecords] = useState([]);
  const [selectedFy, setSelectedFy] = useState('');
  const [loading, setLoading] = useState(true);
  const [downloadingId, setDownloadingId] = useState(null);
  const [error, setError] = useState('');

  const loadMyRecords = async (fy = selectedFy) => {
    setLoading(true);
    setError('');
    try {
      const data = await form16Service.getMyRecords(fy);
      setRecords(data.records || []);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to load Form 16 certificates');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadMyRecords(selectedFy);
  }, [selectedFy]);

  const handleDownload = async (rec) => {
    setDownloadingId(rec._id);
    try {
      await form16Service.downloadMyRecord(rec._id, `Form16_${rec.pan}_${rec.financialYear}.pdf`);
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to download Form 16 PDF');
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <div className="form16-container">
      <div className="form16-header">
        <div>
          <h2>My Form 16 Certificates</h2>
          <p>View and download your digitally signed Form 16 (Part A + Part B) by Financial Year.</p>
        </div>
        <div className="form16-fy-bar">
          <label htmlFor="emp-form16-fy">Filter Financial Year:</label>
          <select
            id="emp-form16-fy"
            className="form16-select"
            value={selectedFy}
            onChange={(e) => setSelectedFy(e.target.value)}
          >
            <option value="">All Financial Years</option>
            <option value="2026-27">FY 2026-27</option>
            <option value="2025-26">FY 2025-26</option>
            <option value="2024-25">FY 2024-25</option>
          </select>
        </div>
      </div>

      {error && <div className="form16-alert error">{error}</div>}

      <div className="form16-table-wrap">
        <table className="form16-table">
          <thead>
            <tr>
              <th>Financial Year</th>
              <th>PAN</th>
              <th>Status</th>
              <th>Digitally Signed By</th>
              <th>Published Date</th>
              <th>Download</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan="6" style={{ textAlign: 'center', padding: '24px' }}>Loading Form 16 records...</td>
              </tr>
            ) : records.length === 0 ? (
              <tr>
                <td colSpan="6" style={{ textAlign: 'center', padding: '24px', color: '#64748b' }}>
                  No published Form 16 certificates available yet.
                </td>
              </tr>
            ) : (
              records.map((rec) => (
                <tr key={rec._id}>
                  <td style={{ fontWeight: 700 }}>FY {rec.financialYear}</td>
                  <td style={{ fontFamily: 'monospace', fontWeight: 600 }}>{rec.pan}</td>
                  <td>
                    <span className="form16-badge published">{rec.status}</span>
                  </td>
                  <td>{rec.signatureInfo?.signerName || 'Authorized Signatory'}</td>
                  <td>{rec.publishedAt ? new Date(rec.publishedAt).toLocaleDateString('en-IN') : '-'}</td>
                  <td>
                    <button
                      type="button"
                      className="form16-btn-primary"
                      style={{ padding: '8px 14px', fontSize: '13px' }}
                      disabled={downloadingId === rec._id}
                      onClick={() => handleDownload(rec)}
                    >
                      {downloadingId === rec._id ? 'Downloading...' : 'Download Signed PDF'}
                    </button>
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

export default EmployeeForm16;
