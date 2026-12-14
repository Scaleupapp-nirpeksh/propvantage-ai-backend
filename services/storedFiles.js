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

// ─── Chat attachments ───────────────────────────────────────────────────────

/**
 * Give every attachment on these messages a link that opens it, also when the
 * bucket is private. The file is found by its id, or (for older messages that
 * only kept the storage address) by that address among this company's files;
 * only files the company keeps are ever signed. Attachments whose file cannot
 * be found keep the address they had. Works on plain objects (lean / toObject)
 * and changes them in place.
 * @returns {Promise<object|object[]>} the same messages
 */
export async function signMessageAttachments(messages, organization) {
  const list = (Array.isArray(messages) ? messages : [messages]).filter(Boolean);
  const ids = new Set();
  const urls = new Set();
  for (const m of list) {
    for (const a of m.attachments || []) {
      if (a?.file && mongoose.isValidObjectId(String(a.file))) ids.add(String(a.file));
      else if (a?.url) urls.add(String(a.url));
    }
  }
  if (!ids.size && !urls.size) return messages;

  const or = [];
  if (ids.size) or.push({ _id: { $in: [...ids] } });
  if (urls.size) or.push({ url: { $in: [...urls] } });
  const files = await File.find({ organization, $or: or }).select('_id url s3Key').lean();
  const byId = new Map(files.map((f) => [String(f._id), f]));
  const byUrl = new Map(files.map((f) => [f.url, f]));

  for (const m of list) {
    for (const a of m.attachments || []) {
      if (!a) continue;
      const f = (a.file && byId.get(String(a.file))) || (a.url && byUrl.get(String(a.url)));
      if (!f?.s3Key) continue;
      const link = await signedLink(f.s3Key);
      a.file = a.file || f._id;
      a.url = link.url;
      a.urlExpiresAt = link.expiresAt;
    }
  }
  return messages;
}
