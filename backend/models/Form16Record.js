import mongoose from 'mongoose';

const form16RecordSchema = new mongoose.Schema(
  {
    employeeId: {
      type: String,
      ref: 'Employee',
      index: true,
      default: null,
      trim: true
    },
    financialYear: {
      type: String,
      required: true,
      trim: true,
      index: true
    },
    pan: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      match: [/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/, 'Invalid 10-character PAN format']
    },
    partAUrl: {
      type: String,
      default: ''
    },
    partBUrl: {
      type: String,
      default: ''
    },
    partAFilename: {
      type: String,
      default: ''
    },
    partBFilename: {
      type: String,
      default: ''
    },
    mergedUnsignedUrl: {
      type: String,
      default: ''
    },
    mergedSignedUrl: {
      type: String,
      default: ''
    },
    matchStatus: {
      type: String,
      enum: ['MATCHED', 'PARTIAL', 'UNMATCHED'],
      default: 'PARTIAL',
      index: true
    },
    status: {
      type: String,
      enum: ['DRAFT', 'SIGNED', 'PUBLISHED'],
      default: 'DRAFT',
      index: true
    },
    signatureInfo: {
      provider: { type: String, default: '' },
      signerName: { type: String, default: '' },
      signedAt: { type: Date, default: null },
      serialNumber: { type: String, default: '' },
      certificateSubject: { type: String, default: '' }
    },
    publishedAt: {
      type: Date,
      default: null
    },
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null
    }
  },
  {
    timestamps: true,
    collection: 'form16_records'
  }
);

form16RecordSchema.index({ pan: 1, financialYear: 1 }, { unique: true });

export default mongoose.model('Form16Record', form16RecordSchema);
