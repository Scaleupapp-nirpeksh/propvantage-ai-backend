// File: services/esign/esignStorage.js
// Where signing files live: the same S3 bucket and File records the rest of
// PropVantage uses for documents. Originals and signed copies are private
// objects; they are only ever streamed through PropVantage after a permission
// or private-link check.

import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import File from '../../models/fileModel.js';
import DocumentCategory from '../../models/documentCategoryModel.js';

const S3_REGION = process.env.S3_REGION || 'us-east-1';
let client = null;
const s3 = () => {
  if (!client) {
    client = new S3Client({
      region: S3_REGION,
      followRegionRedirects: true,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      },
    });
  }
  return client;
};

const safeName = (name) => String(name || 'document.pdf').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 120);

/** Saves a PDF and returns its storage key. */
export const putPdf = async ({ organization, folder, fileName, buffer }) => {
  const key = `esign/${organization}/${folder}/${Date.now()}-${safeName(fileName)}`;
  await s3().send(new PutObjectCommand({
    Bucket: process.env.S3_BUCKET_NAME,
    Key: key,
    Body: buffer,
    ContentType: 'application/pdf',
    ServerSideEncryption: 'AES256',
  }));
  return { s3Key: key, url: `https://${process.env.S3_BUCKET_NAME}.s3.${S3_REGION}.amazonaws.com/${key}` };
};

/** Reads a stored PDF back as a Buffer. */
export const getPdf = async (s3Key) => {
  const out = await s3().send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET_NAME, Key: s3Key }));
  const bytes = await out.Body.transformToByteArray();
  return Buffer.from(bytes);
};

// Which existing document area each signing record is filed under.
const RESOURCE_TYPE = {
  sale: 'Sale',
  lead: 'Lead',
  channel_partner: 'ChannelPartner',
  commission_invoice: 'CommissionInvoice',
};

/** The organisation's "Signed documents" folder, made the first time it is needed. */
export const signedDocumentsCategory = async (organization, userId) => {
  const existing = await DocumentCategory.findOne({ organization, name: 'Signed documents', parentCategory: null });
  if (existing) return existing;
  try {
    return await DocumentCategory.create({
      organization,
      name: 'Signed documents',
      description: 'Documents signed electronically through PropVantage.',
      type: 'Legal',
      icon: 'draw',
      allowedFileTypes: ['pdf'],
      maxFileSize: 25 * 1024 * 1024,
      createdBy: userId,
    });
  } catch (err) {
    // Two completions at once: the other one made it.
    const again = await DocumentCategory.findOne({ organization, name: 'Signed documents', parentCategory: null });
    if (again) return again;
    throw err;
  }
};

/**
 * Files the signed copy with the booking / lead / partner / invoice it belongs to,
 * so it appears with that record's other documents.
 * @returns {Promise<ObjectId|null>} the File id, or null when there is no record to file it under
 */
export const fileSignedCopy = async ({ request, s3Key, url, size, sha256, fileName }) => {
  const resourceType = RESOURCE_TYPE[request.linkedKind];
  if (!resourceType || !request.linkedId) return null;
  const category = await signedDocumentsCategory(request.organization, request.createdBy);
  const file = await File.create({
    organization: request.organization,
    uploadedBy: request.createdBy,
    category: category._id,
    associatedResource: request.linkedId,
    resourceType,
    originalName: fileName,
    fileName,
    title: `${request.title} (signed)`,
    description: `Signed electronically through PropVantage. Reference ${request.reference}.`,
    tags: ['signed', 'esign'],
    mimeType: 'application/pdf',
    fileExtension: 'pdf',
    size,
    url,
    s3Key,
    accessLevel: 'organization',
    checksum: sha256,
    approvalStatus: 'not_required',
    isProcessed: true,
    processingStatus: 'completed',
  });
  return file._id;
};

export default { putPdf, getPdf, fileSignedCopy, signedDocumentsCategory };
