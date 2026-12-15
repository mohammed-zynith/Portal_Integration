import api from './api';

const triggerPdfBlobDownload = (blobData, filename) => {
  const blob = new Blob([blobData], { type: 'application/pdf' });
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.URL.revokeObjectURL(url);
};

export const form16Service = {
  // Admin: Upload Part A & Part B PDFs/ZIPs
  async uploadForm16Files({ financialYear, partAFiles, partBFiles }) {
    const formData = new FormData();
    formData.append('financialYear', financialYear);

    for (const file of partAFiles) {
      formData.append('partA', file);
    }
    for (const file of partBFiles) {
      formData.append('partB', file);
    }

    const response = await api.post('/form16/upload', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 120000
    });
    return response.data;
  },

  // Admin: Fetch Form 16 records and active employees
  async getRecords(params = {}) {
    const response = await api.get('/form16/records', { params });
    return response.data;
  },

  // Admin: Manual override / map employee to an unmatched record
  async mapEmployee(recordId, employeeId) {
    const response = await api.patch(`/form16/records/${recordId}/map-employee`, { employeeId });
    return response.data;
  },

  // Admin: Digitally sign & publish matched records
  async publishRecords({ recordIds, financialYear }) {
    const response = await api.post('/form16/publish', { recordIds, financialYear }, { timeout: 120000 });
    return response.data;
  },

  // Admin: Download merged Form 16 PDF
  async downloadAdminRecord(recordId, filename) {
    const response = await api.get(`/form16/records/${recordId}/download`, { responseType: 'blob' });
    triggerPdfBlobDownload(response.data, filename || 'Form16.pdf');
  },

  // Admin: Delete a Form 16 record
  async deleteRecord(recordId) {
    const response = await api.delete(`/form16/records/${recordId}`);
    return response.data;
  },

  // Employee: Get published Form 16 records
  async getMyRecords(financialYear = '') {
    const params = financialYear ? { financialYear } : {};
    const response = await api.get('/form16/my-records', { params });
    return response.data;
  },

  // Employee: Securely download signed Form 16 PDF
  async downloadMyRecord(recordId, filename) {
    const response = await api.get(`/form16/my-records/${recordId}/download`, { responseType: 'blob' });
    triggerPdfBlobDownload(response.data, filename || 'Form16.pdf');
  }
};
