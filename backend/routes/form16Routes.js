import express from 'express';
import multer from 'multer';
import Form16Record from '../models/Form16Record.js';
import Employee from '../models/Employee.js';
import Company from '../models/Company.js';
import { authenticateToken, requireRole } from '../middleware/auth.js';
import {
  extractPdfFiles,
  extractPanFromPdf,
  storeForm16File,
  readForm16File,
  mergeAndStampForm16
} from '../services/form16Service.js';
import { signPdfWithDSC } from '../services/dscSigningService.js';

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25MB per file
    files: 200
  }
});

/**
 * Helper to enrich Form 16 records with employee metadata.
 */
async function enrichRecordsWithEmployees(records) {
  const empIds = [...new Set(records.map(r => r.employeeId).filter(Boolean))];
  const employees = empIds.length > 0
    ? await Employee.find({ employeeId: { $in: empIds } })
        .select('employeeId name email designation department panNumber status')
        .lean()
    : [];
  const empMap = new Map(employees.map(e => [e.employeeId, e]));

  return records.map(r => ({
    ...r,
    employee: r.employeeId ? empMap.get(r.employeeId) || null : null
  }));
}

/**
 * Compute matchStatus from employee link and Part A / Part B presence.
 */
function computeMatchStatus({ employeeId, partAUrl, partBUrl }) {
  if (!employeeId) return 'UNMATCHED';
  if (partAUrl && partBUrl) return 'MATCHED';
  return 'PARTIAL';
}

// ─── ADMIN ROUTES ──────────────────────────────────────────────────────────────

// 1. Bulk upload Part A & Part B PDFs/ZIPs, extract PAN, match employees, and merge matched pairs
router.post(
  '/upload',
  authenticateToken,
  requireRole('admin'),
  upload.fields([
    { name: 'partA', maxCount: 100 },
    { name: 'partB', maxCount: 100 }
  ]),
  async (req, res) => {
    try {
      const { financialYear } = req.body;
      if (!financialYear || !String(financialYear).trim()) {
        return res.status(400).json({ message: 'Financial Year is required (e.g., 2025-26)' });
      }

      const fy = String(financialYear).trim();
      const partAFiles = extractPdfFiles(req.files?.partA || []);
      const partBFiles = extractPdfFiles(req.files?.partB || []);

      if (partAFiles.length === 0 && partBFiles.length === 0) {
        return res.status(400).json({ message: 'Please upload at least one Part A or Part B PDF/ZIP file' });
      }

      const company = await Company.findOne().select('pan').lean();
      const companyPan = company?.pan || '';

      // Group extracted PDFs by PAN
      const byPan = new Map();
      const unparsedFiles = [];

      const processGroup = async (files, partKey) => {
        for (const file of files) {
          const pan = await extractPanFromPdf(file.filename, file.buffer, companyPan);
          if (!pan) {
            unparsedFiles.push({ part: partKey === 'partA' ? 'Part A' : 'Part B', filename: file.filename });
            continue;
          }
          if (!byPan.has(pan)) {
            byPan.set(pan, {});
          }
          byPan.get(pan)[partKey] = file;
        }
      };

      await processGroup(partAFiles, 'partA');
      await processGroup(partBFiles, 'partB');

      // Lookup employees by PAN
      const pans = Array.from(byPan.keys());
      const matchingEmployees = pans.length > 0
        ? await Employee.find({ panNumber: { $in: pans } }).lean()
        : [];

      const empByPan = new Map();
      for (const emp of matchingEmployees) {
        const key = String(emp.panNumber || '').toUpperCase().trim();
        const existing = empByPan.get(key);
        if (!existing || (existing.status !== 'Active' && emp.status === 'Active')) {
          empByPan.set(key, emp);
        }
      }

      const updatedRecords = [];

      for (const [pan, parts] of byPan.entries()) {
        let record = await Form16Record.findOne({ pan, financialYear: fy });
        if (!record) {
          record = new Form16Record({
            pan,
            financialYear: fy,
            uploadedBy: req.user._id
          });
        }

        const matchedEmployee = empByPan.get(pan);
        if (matchedEmployee && !record.employeeId) {
          record.employeeId = matchedEmployee.employeeId;
        } else if (matchedEmployee) {
          record.employeeId = matchedEmployee.employeeId;
        }

        if (parts.partA) {
          const keyA = `drafts/${fy}/${pan}_PartA.pdf`;
          record.partAUrl = await storeForm16File({ buffer: parts.partA.buffer, key: keyA });
          record.partAFilename = parts.partA.filename;
        }

        if (parts.partB) {
          const keyB = `drafts/${fy}/${pan}_PartB.pdf`;
          record.partBUrl = await storeForm16File({ buffer: parts.partB.buffer, key: keyB });
          record.partBFilename = parts.partB.filename;
        }

        record.matchStatus = computeMatchStatus(record);
        record.status = 'DRAFT';
        record.mergedSignedUrl = '';
        record.publishedAt = null;
        record.uploadedBy = req.user._id;

        // Auto-merge unsigned PDF for matched records with both Part A & Part B
        if (record.matchStatus === 'MATCHED' && record.partAUrl && record.partBUrl) {
          const bufA = parts.partA ? parts.partA.buffer : await readForm16File(record.partAUrl);
          const bufB = parts.partB ? parts.partB.buffer : await readForm16File(record.partBUrl);
          const mergedBuffer = await mergeAndStampForm16(bufA, bufB, { pan, financialYear: fy });
          const mergedKey = `temp_merged/${fy}/Form16_${pan}_${fy}.pdf`;
          record.mergedUnsignedUrl = await storeForm16File({ buffer: mergedBuffer, key: mergedKey });
        }

        await record.save();
        updatedRecords.push(record.toObject());
      }

      const enriched = await enrichRecordsWithEmployees(updatedRecords);
      const summary = {
        totalParsedPans: enriched.length,
        matched: enriched.filter(r => r.matchStatus === 'MATCHED').length,
        partial: enriched.filter(r => r.matchStatus === 'PARTIAL').length,
        unmatched: enriched.filter(r => r.matchStatus === 'UNMATCHED').length,
        unparsedFiles
      };

      res.status(200).json({
        message: 'Form 16 files processed successfully',
        financialYear: fy,
        summary,
        records: enriched
      });
    } catch (error) {
      console.error('❌ Error uploading Form 16 files:', error);
      res.status(500).json({ message: 'Failed to process Form 16 upload', error: error.message });
    }
  }
);

// 2. Get Form 16 records for Admin dashboard
router.get('/records', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { financialYear, status, matchStatus } = req.query;
    const filter = {};
    if (financialYear) filter.financialYear = String(financialYear).trim();
    if (status) filter.status = String(status).trim();
    if (matchStatus) filter.matchStatus = String(matchStatus).trim();

    const records = await Form16Record.find(filter).sort({ updatedAt: -1 }).lean();
    const enriched = await enrichRecordsWithEmployees(records);

    const employees = await Employee.find()
      .select('employeeId name email panNumber status')
      .sort({ employeeId: 1 })
      .lean();

    const summary = {
      total: enriched.length,
      matched: enriched.filter(r => r.matchStatus === 'MATCHED').length,
      partial: enriched.filter(r => r.matchStatus === 'PARTIAL').length,
      unmatched: enriched.filter(r => r.matchStatus === 'UNMATCHED').length,
      published: enriched.filter(r => r.status === 'PUBLISHED').length
    };

    res.json({ records: enriched, employees, summary });
  } catch (error) {
    console.error('❌ Error fetching Form 16 records:', error);
    res.status(500).json({ message: 'Server error while fetching Form 16 records' });
  }
});

// 3. Manual override / map employee to an unmatched Form 16 record
router.patch('/records/:id/map-employee', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { employeeId } = req.body;
    if (!employeeId) {
      return res.status(400).json({ message: 'employeeId is required' });
    }

    const employee = await Employee.findOne({ employeeId: String(employeeId).trim() }).lean();
    if (!employee) {
      return res.status(404).json({ message: 'Employee not found' });
    }

    const record = await Form16Record.findById(req.params.id);
    if (!record) {
      return res.status(404).json({ message: 'Form 16 record not found' });
    }

    record.employeeId = employee.employeeId;
    record.matchStatus = computeMatchStatus(record);

    if (record.matchStatus === 'MATCHED' && record.partAUrl && record.partBUrl) {
      const bufA = await readForm16File(record.partAUrl);
      const bufB = await readForm16File(record.partBUrl);
      const mergedBuffer = await mergeAndStampForm16(bufA, bufB, {
        pan: record.pan,
        financialYear: record.financialYear
      });
      const mergedKey = `temp_merged/${record.financialYear}/Form16_${record.pan}_${record.financialYear}.pdf`;
      record.mergedUnsignedUrl = await storeForm16File({ buffer: mergedBuffer, key: mergedKey });
    }

    await record.save();
    const [enriched] = await enrichRecordsWithEmployees([record.toObject()]);

    res.json({
      message: `Mapped PAN ${record.pan} to ${employee.name} (${employee.employeeId})`,
      record: enriched
    });
  } catch (error) {
    console.error('❌ Error mapping employee to Form 16 record:', error);
    res.status(500).json({ message: 'Failed to map employee', error: error.message });
  }
});

// 4. Digitally Sign & Publish matched Form 16 records
router.post('/publish', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { recordIds, financialYear } = req.body || {};

    const filter = {
      matchStatus: 'MATCHED',
      partAUrl: { $ne: '' },
      partBUrl: { $ne: '' }
    };

    if (Array.isArray(recordIds) && recordIds.length > 0) {
      filter._id = { $in: recordIds };
    } else if (financialYear) {
      filter.financialYear = String(financialYear).trim();
    } else {
      return res.status(400).json({ message: 'Provide recordIds or financialYear to sign & publish' });
    }

    const records = await Form16Record.find(filter);
    if (records.length === 0) {
      return res.status(400).json({ message: 'No matched Form 16 records (with both Part A and Part B) found to publish' });
    }

    const published = [];
    const failed = [];

    for (const record of records) {
      try {
        let unsignedBuffer;
        if (record.mergedUnsignedUrl) {
          unsignedBuffer = await readForm16File(record.mergedUnsignedUrl);
        } else {
          const bufA = await readForm16File(record.partAUrl);
          const bufB = await readForm16File(record.partBUrl);
          unsignedBuffer = await mergeAndStampForm16(bufA, bufB, {
            pan: record.pan,
            financialYear: record.financialYear
          });
          const mergedKey = `temp_merged/${record.financialYear}/Form16_${record.pan}_${record.financialYear}.pdf`;
          record.mergedUnsignedUrl = await storeForm16File({ buffer: unsignedBuffer, key: mergedKey });
        }

        const signResult = await signPdfWithDSC(unsignedBuffer, {
          pan: record.pan,
          financialYear: record.financialYear
        });

        const signedKey = `signed/${record.financialYear}/Form16_${record.pan}_${record.financialYear}.pdf`;
        record.mergedSignedUrl = await storeForm16File({
          buffer: signResult.signedPdfBuffer,
          key: signedKey
        });
        record.signatureInfo = {
          provider: signResult.provider,
          signerName: signResult.signerName,
          signedAt: signResult.signedAt,
          serialNumber: signResult.serialNumber,
          certificateSubject: signResult.certificateSubject
        };
        record.status = 'PUBLISHED';
        record.publishedAt = new Date();
        await record.save();

        published.push(record._id);
      } catch (err) {
        console.error(`❌ Error signing Form 16 for ${record.pan}:`, err);
        failed.push({ id: record._id, pan: record.pan, error: err.message });
      }
    }

    res.json({
      message: `Signed & published ${published.length} Form 16 record(s)`,
      publishedCount: published.length,
      failedCount: failed.length,
      failed
    });
  } catch (error) {
    console.error('❌ Error publishing Form 16 records:', error);
    res.status(500).json({ message: 'Server error while publishing Form 16 records', error: error.message });
  }
});

// 5. Admin download (signed if available, otherwise unsigned merged PDF)
router.get('/records/:id/download', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const record = await Form16Record.findById(req.params.id).lean();
    if (!record) {
      return res.status(404).json({ message: 'Form 16 record not found' });
    }

    const targetRef = record.mergedSignedUrl || record.mergedUnsignedUrl;
    if (!targetRef) {
      return res.status(400).json({ message: 'Merged Form 16 PDF is not available yet (Part A & Part B required)' });
    }

    const pdfBuffer = await readForm16File(targetRef);
    const filename = `Form16_${record.pan}_${record.financialYear}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(pdfBuffer);
  } catch (error) {
    console.error('❌ Error downloading Form 16 (admin):', error);
    res.status(500).json({ message: 'Failed to download Form 16 PDF' });
  }
});

// 6. Delete a Form 16 record (Admin only)
router.delete('/records/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const deleted = await Form16Record.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ message: 'Form 16 record not found' });
    }
    res.json({ message: 'Form 16 record deleted successfully' });
  } catch (error) {
    console.error('❌ Error deleting Form 16 record:', error);
    res.status(500).json({ message: 'Failed to delete Form 16 record' });
  }
});

// ─── EMPLOYEE SELF-SERVICE ROUTES ──────────────────────────────────────────────

// Helper to resolve logged-in employeeId
async function resolveEmployeeIdForUser(user) {
  if (user.personId) {
    const byId = await Employee.findOne({ employeeId: user.personId }).select('employeeId').lean();
    if (byId) return byId.employeeId;
  }
  if (user.email) {
    const byEmail = await Employee.findOne({ email: user.email.toLowerCase().trim() }).select('employeeId').lean();
    if (byEmail) return byEmail.employeeId;
  }
  return user.personId || null;
}

// 7. Get published Form 16 certificates for logged-in employee
router.get('/my-records', authenticateToken, async (req, res) => {
  try {
    const employeeId = await resolveEmployeeIdForUser(req.user);
    if (!employeeId) {
      return res.json({ records: [] });
    }

    const filter = {
      employeeId,
      status: 'PUBLISHED'
    };
    if (req.query.financialYear) {
      filter.financialYear = String(req.query.financialYear).trim();
    }

    const records = await Form16Record.find(filter)
      .select('employeeId financialYear pan status publishedAt signatureInfo.signerName signatureInfo.signedAt signatureInfo.provider')
      .sort({ financialYear: -1, publishedAt: -1 })
      .lean();

    res.json({ records });
  } catch (error) {
    console.error('❌ Error fetching employee Form 16 records:', error);
    res.status(500).json({ message: 'Server error while fetching Form 16 records' });
  }
});

// 8. Securely download signed Form 16 PDF for logged-in employee
router.get('/my-records/:id/download', authenticateToken, async (req, res) => {
  try {
    const employeeId = await resolveEmployeeIdForUser(req.user);
    const record = await Form16Record.findById(req.params.id).lean();

    if (!record) {
      return res.status(404).json({ message: 'Form 16 record not found' });
    }

    if (record.employeeId !== employeeId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    if (record.status !== 'PUBLISHED' || !record.mergedSignedUrl) {
      return res.status(403).json({ message: 'This Form 16 certificate has not been published yet' });
    }

    const pdfBuffer = await readForm16File(record.mergedSignedUrl);
    const filename = `Form16_${record.pan}_${record.financialYear}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(pdfBuffer);
  } catch (error) {
    console.error('❌ Error downloading employee Form 16:', error);
    res.status(500).json({ message: 'Failed to download Form 16 PDF' });
  }
});

export default router;
