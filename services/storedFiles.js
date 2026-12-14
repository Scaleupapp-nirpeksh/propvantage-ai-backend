// File: services/storedFiles.js
// Shared steps for keeping an uploaded file: which records a file may belong
// to, the company's built-in kinds of paper (site photos, contractor papers,
// chat files, support attachments), saving a file so that nothing is left in
// storage when its record cannot be saved, and a link that opens a private file.

import mongoose from 'mongoose';
import File from '../models/fileModel.js';
import DocumentCategory from '../models/documentCategoryModel.js';
import { uploadFileToS3, deleteFileFromS3, getPresignedDownloadUrl } from './s3Service.js';

// ─── Records a file may belong to ───────────────────────────────────────────

// Older names that have no model of their own → the real model name.
export const RESOURCE_TYPE_ALIASES = {
  Payment: 'PaymentTransaction',
  Commission: 'CommissionRecord',
};

// Where each model lives, so the record can be checked even when nothing else
// has loaded that model yet.
const MODEL_FILES = {
  Lead: '../models/leadModel.js',
  Project: '../models/projectModel.js',
  Sale: '../models/salesModel.js',
  Unit: '../models/unitModel.js',
  User: '../models/userModel.js',
  Organization: '../models/organizationModel.js',
  ChannelPartner: '../models/channelPartnerModel.js',
  CommissionInvoice: '../models/commissionInvoiceModel.js',
  Task: '../models/taskModel.js',
  ConstructionMilestone: '../models/constructionMilestoneModel.js',
  Contractor: '../models/contractorModel.js',
  SupportTicket: '../models/supportTicketModel.js',
  Conversation: '../models/conversationModel.js',
  PaymentTransaction: '../models/paymentTransactionModel.js',
  CommissionRecord: '../models/commissionRecordModel.js',
};

/** The record kinds files/upload and documents/upload accept (real model names). */
export const UPLOAD_RESOURCE_TYPES = Object.keys(MODEL_FILES);

/**
 * The model name for a resourceType a client sent, or null when files cannot
 * be kept with that kind of record.
 */
export function resolveResourceType(raw) {
  const name = String(raw || '').trim();
  const real = RESOURCE_TYPE_ALIASES[name] || name;
  return UPLOAD_RESOURCE_TYPES.includes(real) ? real : null;
}

const modelFor = async (resourceType) => {
  if (mongoose.models[resourceType]) return mongoose.models[resourceType];
  const path = MODEL_FILES[resourceType];
  if (!path) return null;
  try {
    await import(path);
  } catch {
    return null;
  }
  return mongoose.models[resourceType] || null;
};

/**
 * The record a file is for, when it exists in this company; otherwise null.
 * @param {string} resourceType  a real model name (see resolveResourceType)
 */
export async function findOwnedResource(resourceType, id, organization) {
  if (!id || !mongoose.isValidObjectId(id)) return null;
  const Model = await modelFor(resourceType);
  if (!Model) return null;
  // The company itself has no "organization" field: it is the organization.
  if (resourceType === 'Organization') {
    return String(id) === String(organization) ? Model.findById(id) : null;
  }
  return Model.findOne({ _id: id, organization });
}

// ─── Built-in kinds of paper ───────────────────────────────────────────────

export const SYSTEM_CATEGORIES = {
  sitePhotos: {
    name: 'Site photos',
    description: 'Photos of construction work, added to a construction step.',
    type: 'Project',
    icon: 'photo_camera',
  },
  contractorDocuments: {
    name: 'Contractor documents',
    description: 'Papers kept with a contractor, such as licences and insurance.',
    type: 'Operations',
    icon: 'engineering',
  },
  chatFiles: {
    name: 'Chat files',
    description: 'Photos and files sent in chat conversations.',
    type: 'Other',
    icon: 'chat',
  },
  supportAttachments: {
    name: 'Support attachments',
    description: 'Files that came with support emails.',
    type: 'Other',
    icon: 'support_agent',
  },
};

/**
 * The company's built-in kind of paper for `key`, made the first time it is
 * needed. Safe when two requests make it at once.
 */
export async function systemCategory(organization, userId, key) {
  const spec = SYSTEM_CATEGORIES[key];
  if (!spec) throw new Error(`Unknown built-in category: ${key}`);
  const query = { organization, name: spec.name, parentCategory: null };
  const existing = await DocumentCategory.findOne(query);
  if (existing) return existing;
  try {
    return await DocumentCategory.create({ ...spec, organization, createdBy: userId });
  } catch (err) {
    const again = await DocumentCategory.findOne(query);
    if (again) return again;
    throw err;
  }
}

// ─── Saving a file without leaving orphans ─────────────────────────────────

/**
 * Put `file` in storage under `folder`, then run `save({ url, s3Key })` to
 * write its record. If anything after the upload fails, the stored file is
 * deleted again and the error is passed on.
 */
export async function keepStoredFile(file, folder, save) {
  const stored = await uploadFileToS3(file, folder);
  try {
    return await save(stored);
  } catch (err) {
    await deleteFileFromS3(stored.s3Key);
    throw err;
  }
}

/** Delete stored files (and their records) left by a request that failed part way. */
export async function removeStoredFiles(items = []) {
  for (const item of items) {
    if (item?.s3Key) await deleteFileFromS3(item.s3Key);
    if (item?.fileId) {
      try {
        await File.deleteOne({ _id: item.fileId });
      } catch (err) {
        console.error('[storedFiles] could not remove a file record:', err?.message || err);
      }
    }
  }
}

/**
 * Keep an uploaded file with a record: the one path files/upload, chat and
 * support attachments share.
 * @returns {Promise<import('mongoose').Document>} the saved File
 */
export async function saveUploadedFile({ file, organization, uploadedBy, resourceType, associatedResource, category, folder, extra = {} }) {
  const dir = folder || `${resourceType.toLowerCase()}s/${associatedResource}`;
  return keepStoredFile(file, dir, ({ url, s3Key }) => File.create({
    organization,
    uploadedBy,
    associatedResource,
    resourceType,
    category,
    originalName: file.originalname,
    mimeType: file.mimetype || 'application/octet-stream',
    size: file.size ?? (file.buffer ? file.buffer.length : 0),
    url,
    s3Key,
    ...extra,
  }));
}

// ─── Links that open private files ──────────────────────────────────────────

export const LINK_SECONDS = 3600;

/** A link that opens a stored file for one hour. */
export async function signedLink(s3Key) {
  if (!s3Key) return null;
  return {
    url: await getPresignedDownloadUrl(s3Key, LINK_SECONDS),
    expiresAt: new Date(Date.now() + LINK_SECONDS * 1000),
  };
}
