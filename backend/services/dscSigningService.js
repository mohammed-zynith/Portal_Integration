import crypto from 'crypto';
import axios from 'axios';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';

/**
 * Modular Digital Signature (DSC) signing service.
 *
 * Supported providers (configured via `process.env.DSC_PROVIDER`):
 *  - `emsigner` : Local REST/WebSocket bridge (e.g. eMudhra emSigner on localhost) for USB DSC tokens
 *  - `cloud`    : Cloud eSign / DSC REST API (or remote .pfx signing service)
 *  - `stamp`    : Fallback visible DSC stamp + SHA-256 verification digest (dev/staging)
 *
 * @param {Buffer} pdfBuffer - Combined unsigned PDF buffer
 * @param {Object} [options]
 * @param {string} [options.pan] - Employee PAN
 * @param {string} [options.financialYear] - Financial Year (e.g., '2025-26')
 * @param {string} [options.signerName] - Override signer name
 * @param {string} [options.location] - Signing location
 * @returns {Promise<{
 *   signedPdfBuffer: Buffer,
 *   provider: string,
 *   signerName: string,
 *   signedAt: Date,
 *   serialNumber: string,
 *   certificateSubject: string
 * }>}
 */
export const signPdfWithDSC = async (pdfBuffer, options = {}) => {
  const provider = (process.env.DSC_PROVIDER || 'stamp').toLowerCase();
  const signerName = options.signerName || process.env.DSC_SIGNER_NAME || 'Authorized Signatory';
  const location = options.location || process.env.DSC_SIGNER_LOCATION || 'India';
  const signedAt = new Date();

  if (provider === 'emsigner') {
    return signWithEmSignerBridge(pdfBuffer, { ...options, signerName, location, signedAt });
  }

  if (provider === 'cloud') {
    return signWithCloudDSC(pdfBuffer, { ...options, signerName, location, signedAt });
  }

  return signWithStampFallback(pdfBuffer, { ...options, signerName, location, signedAt });
};

/**
 * Sign PDF using a local USB DSC bridge (e.g., eMudhra emSigner REST endpoint).
 */
async function signWithEmSignerBridge(pdfBuffer, { pan, financialYear, signerName, location, signedAt }) {
  const bridgeUrl = process.env.DSC_EMSIGNER_URL || 'http://127.0.0.1:1585/api/sign';
  const response = await axios.post(
    bridgeUrl,
    {
      pdfBase64: pdfBuffer.toString('base64'),
      signerName,
      location,
      reason: `Form 16 Verification (${pan || ''} - FY ${financialYear || ''})`,
      signaturePosition: {
        page: 'last',
        x: 380,
        y: 36,
        width: 185,
        height: 62
      }
    },
    {
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.DSC_EMSIGNER_API_KEY ? { 'X-API-Key': process.env.DSC_EMSIGNER_API_KEY } : {})
      },
      timeout: 30000
    }
  );

  const signedBase64 = response.data?.signedPdfBase64 || response.data?.pdfBase64;
  if (!signedBase64) {
    throw new Error('emSigner bridge did not return signedPdfBase64');
  }

  return {
    signedPdfBuffer: Buffer.from(signedBase64, 'base64'),
    provider: 'emsigner',
    signerName: response.data?.signerName || signerName,
    signedAt,
    serialNumber: response.data?.serialNumber || '',
    certificateSubject: response.data?.certificateSubject || `CN=${signerName}`
  };
}

/**
 * Sign PDF using a Cloud eSign / DSC API (or remote .pfx signing microservice).
 */
async function signWithCloudDSC(pdfBuffer, { pan, financialYear, signerName, location, signedAt }) {
  const apiUrl = process.env.DSC_CLOUD_API_URL;
  const apiKey = process.env.DSC_CLOUD_API_KEY;

  if (!apiUrl) {
    throw new Error('DSC_CLOUD_API_URL is not configured for cloud DSC signing');
  }

  const response = await axios.post(
    apiUrl,
    {
      documentBase64: pdfBuffer.toString('base64'),
      signerName,
      location,
      reason: `Form 16 Digital Signature (${pan || ''} - FY ${financialYear || ''})`,
      pfxPath: process.env.DSC_PFX_PATH || undefined,
      pfxPassword: process.env.DSC_PFX_PASSWORD || undefined
    },
    {
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
      },
      timeout: 30000
    }
  );

  const signedBase64 = response.data?.signedPdfBase64 || response.data?.documentBase64;
  if (!signedBase64) {
    throw new Error('Cloud DSC API did not return signedPdfBase64');
  }

  return {
    signedPdfBuffer: Buffer.from(signedBase64, 'base64'),
    provider: 'cloud',
    signerName: response.data?.signerName || signerName,
    signedAt,
    serialNumber: response.data?.serialNumber || '',
    certificateSubject: response.data?.certificateSubject || `CN=${signerName}`
  };
}

/**
 * Fallback DSC stamping: embeds a cryptographic SHA-256 verification digest
 * and updates the visible signature stamp on the final page.
 */
async function signWithStampFallback(pdfBuffer, { signerName, location, signedAt }) {
  const digest = crypto.createHash('sha256').update(pdfBuffer).digest('hex').slice(0, 16).toUpperCase();
  const pdfDoc = await PDFDocument.load(pdfBuffer);
  const pages = pdfDoc.getPages();

  if (pages.length > 0) {
    const lastPage = pages[pages.length - 1];
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const { width } = lastPage.getSize();
    const boxWidth = 190;
    const boxX = Math.max(20, width - boxWidth - 28);
    const boxY = 26;

    lastPage.drawText(`Verified Digest: ${digest}`, {
      x: boxX + 8,
      y: boxY + 8,
      size: 6.5,
      font,
      color: rgb(0.09, 0.45, 0.24)
    });
  }

  const signedBytes = await pdfDoc.save();

  return {
    signedPdfBuffer: Buffer.from(signedBytes),
    provider: 'stamp',
    signerName,
    signedAt,
    serialNumber: `STAMP-${digest}`,
    certificateSubject: `CN=${signerName}, L=${location}`
  };
}
