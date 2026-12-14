import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import AdmZip from 'adm-zip';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import { PDFParse } from 'pdf-parse';
import { PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import s3Client from '../config/s3.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOCAL_FORM16_ROOT = path.resolve(__dirname, '../private_storage/form16');

export const PAN_REGEX = /[A-Z]{5}[0-9]{4}[A-Z]{1}/;
export const PAN_GLOBAL_REGEX = /[A-Z]{5}[0-9]{4}[A-Z]{1}/g;

const useS3Storage = () =>
  Boolean(
    process.env.FORM16_USE_S3 === 'true' &&
      process.env.AWS_BUCKET_NAME &&
      process.env.AWS_ACCESS_KEY_ID &&
      process.env.AWS_SECRET_ACCESS_KEY
  );

/**
 * Expand uploaded multer files (individual PDFs or ZIP archives containing PDFs)
 * into a flat array of `{ filename, buffer }`.
 * @param {Array<Express.Multer.File>} files
 * @returns {Array<{ filename: string, buffer: Buffer }>}
 */
export const extractPdfFiles = (files = []) => {
  const extracted = [];

  for (const file of files) {
    const name = file.originalname || 'document.pdf';
    const lower = name.toLowerCase();

    if (lower.endsWith('.zip') || file.mimetype === 'application/zip' || file.mimetype === 'application/x-zip-compressed') {
      const zip = new AdmZip(file.buffer);
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const entryName = path.basename(entry.entryName);
        if (entry.entryName.includes('__MACOSX') || !entryName.toLowerCase().endsWith('.pdf')) {
          continue;
        }
        extracted.push({
          filename: entryName,
          buffer: entry.getData()
        });
      }
    } else if (lower.endsWith('.pdf') || file.mimetype === 'application/pdf') {
      extracted.push({
        filename: path.basename(name),
        buffer: file.buffer
      });
    }
  }

  return extracted;
};

/**
 * Extract 10-character PAN from TRACES filename or PDF text content.
 * Prioritizes filename first, then Employee PAN context in PDF text, then any valid PAN
 * (excluding company/deductor PAN when provided).
 * @param {string} filename
 * @param {Buffer} buffer
 * @param {string} [companyPan]
 * @returns {Promise<string|null>}
 */
export const extractPanFromPdf = async (filename, buffer, companyPan = '') => {
  const normalizedFilename = String(filename || '').toUpperCase();
  const filenameMatch = normalizedFilename.match(PAN_REGEX);
  if (filenameMatch) {
    return filenameMatch[0];
  }

  let parser;
  try {
    const uint8 = buffer instanceof Uint8Array && !Buffer.isBuffer(buffer)
      ? buffer
      : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    parser = new PDFParse({ data: uint8 });
    const parsed = await parser.getText();
    const text = String(parsed?.text || '').toUpperCase();

    // TRACES PDFs commonly label "PAN of the Employee" or "PAN of Employee"
    const empContextMatch = text.match(/PAN\s+OF\s+(?:THE\s+)?EMPLOYEE[^A-Z0-9]{0,30}([A-Z]{5}[0-9]{4}[A-Z]{1})/);
    if (empContextMatch) {
      return empContextMatch[1];
    }

    const allMatches = text.match(PAN_GLOBAL_REGEX) || [];
    const normalizedCompanyPan = String(companyPan || '').toUpperCase().trim();
    const filtered = normalizedCompanyPan
      ? allMatches.filter(p => p !== normalizedCompanyPan)
      : allMatches;

    if (filtered.length > 0) {
      return filtered[0];
    }
    if (allMatches.length > 0) {
      return allMatches[0];
    }
  } catch (err) {
    console.warn(`⚠️ Failed to parse PDF text for PAN (${filename}):`, err.message);
  } finally {
    if (parser) {
      try {
        await parser.destroy();
      } catch {
        // ignore cleanup error
      }
    }
  }

  return null;
};

/**
 * Save a Form 16 PDF buffer to S3 (when FORM16_USE_S3=true) or private local storage.
 * @returns {Promise<string>} Storage key / relative path
 */
export const storeForm16File = async ({ buffer, key }) => {
  if (useS3Storage()) {
    const s3Key = `form16/${key}`;
    await s3Client.send(
      new PutObjectCommand({
        Bucket: process.env.AWS_BUCKET_NAME,
        Key: s3Key,
        Body: buffer,
        ContentType: 'application/pdf'
      })
    );
    return `s3://${s3Key}`;
  }

  const fullPath = path.join(LOCAL_FORM16_ROOT, key);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, buffer);
  return `local://${key}`;
};

/**
 * Read a stored Form 16 PDF buffer from S3 or local private storage.
 * @param {string} storageRef
 * @returns {Promise<Buffer>}
 */
export const readForm16File = async (storageRef) => {
  if (!storageRef) {
    throw new Error('Missing Form 16 file reference');
  }

  if (storageRef.startsWith('s3://')) {
    const s3Key = storageRef.slice('s3://'.length);
    const response = await s3Client.send(
      new GetObjectCommand({
        Bucket: process.env.AWS_BUCKET_NAME,
        Key: s3Key
      })
    );
    const chunks = [];
    for await (const chunk of response.Body) {
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  const relPath = storageRef.startsWith('local://')
    ? storageRef.slice('local://'.length)
    : storageRef;
  const fullPath = path.resolve(LOCAL_FORM16_ROOT, relPath);

  if (!fullPath.startsWith(LOCAL_FORM16_ROOT)) {
    throw new Error('Invalid Form 16 storage path');
  }

  return fs.readFile(fullPath);
};

/**
 * Draw a visible DSC signature stamp/placeholder box at the bottom-right of a PDF page.
 */
function drawSignatureStamp(page, font, boldFont, { signerName, label }) {
  const { width } = page.getSize();
  const boxWidth = 190;
  const boxHeight = 62;
  const boxX = Math.max(20, width - boxWidth - 28);
  const boxY = 26;

  page.drawRectangle({
    x: boxX,
    y: boxY,
    width: boxWidth,
    height: boxHeight,
    borderColor: rgb(0.18, 0.35, 0.65),
    borderWidth: 1,
    color: rgb(0.96, 0.98, 1)
  });

  page.drawText('DIGITALLY SIGNED / DSC STAMP', {
    x: boxX + 8,
    y: boxY + boxHeight - 14,
    size: 7.5,
    font: boldFont,
    color: rgb(0.12, 0.25, 0.55)
  });

  page.drawText(`Signer: ${signerName}`, {
    x: boxX + 8,
    y: boxY + boxHeight - 28,
    size: 7.5,
    font,
    color: rgb(0.15, 0.15, 0.15)
  });

  page.drawText(label, {
    x: boxX + 8,
    y: boxY + boxHeight - 40,
    size: 7,
    font,
    color: rgb(0.25, 0.25, 0.25)
  });
}

/**
 * Merge Part A + Part B PDFs into a single combined PDF (`Form16_<PAN>_<FY>.pdf`)
 * and place a visible signature stamp box on the bottom-right of the last page of
 * both Part A and Part B.
 * @param {Buffer} partABuffer
 * @param {Buffer} partBBuffer
 * @param {{ pan: string, financialYear: string, signerName?: string }} meta
 * @returns {Promise<Buffer>}
 */
export const mergeAndStampForm16 = async (partABuffer, partBBuffer, meta = {}) => {
  const signerName = meta.signerName || process.env.DSC_SIGNER_NAME || 'Authorized Signatory';
  const mergedDoc = await PDFDocument.create();
  const font = await mergedDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await mergedDoc.embedFont(StandardFonts.HelveticaBold);

  const docA = await PDFDocument.load(partABuffer);
  const pagesA = await mergedDoc.copyPages(docA, docA.getPageIndices());
  pagesA.forEach((p, idx) => {
    mergedDoc.addPage(p);
    if (idx === pagesA.length - 1) {
      drawSignatureStamp(p, font, boldFont, {
        signerName,
        label: `Part A | FY ${meta.financialYear || ''} | ${meta.pan || ''}`
      });
    }
  });

  const docB = await PDFDocument.load(partBBuffer);
  const pagesB = await mergedDoc.copyPages(docB, docB.getPageIndices());
  pagesB.forEach((p, idx) => {
    mergedDoc.addPage(p);
    if (idx === pagesB.length - 1) {
      drawSignatureStamp(p, font, boldFont, {
        signerName,
        label: `Part B | FY ${meta.financialYear || ''} | ${meta.pan || ''}`
      });
    }
  });

  const mergedBytes = await mergedDoc.save();
  return Buffer.from(mergedBytes);
};
