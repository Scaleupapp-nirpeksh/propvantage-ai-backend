// File: controllers/fileController.js
// Description: Handles the business logic for file uploads and management.

import asyncHandler from 'express-async-handler';
import { getPresignedDownloadUrl } from '../services/s3Service.js';
import File from '../models/fileModel.js';
import DocumentCategory from '../models/documentCategoryModel.js';
import mongoose from 'mongoose';
import { resolveResourceType, findOwnedResource, saveUploadedFile } from '../services/storedFiles.js';

/**
 * @desc    Upload a file and associate it with a resource
 * @route   POST /api/files/upload
 * @access  Private
 */
const uploadFile = asyncHandler(async (req, res) => {
  const { associatedResource, category } = req.body;
  const file = req.file;

  // 1. Validate input — all of it before anything reaches storage.
  if (!file) {
    res.status(400);
    throw new Error('No file uploaded.');
  }
  if (!associatedResource || !req.body.resourceType || !category) {
    res.status(400);
    throw new Error('Associated resource, resource type, and category are required.');
  }
  const resourceType = resolveResourceType(req.body.resourceType);
  if (!resourceType) {
    res.status(400);
    throw new Error('Files cannot be kept with this kind of record.');
  }
  const categoryDoc = mongoose.isValidObjectId(category)
    ? await DocumentCategory.findOne({ _id: category, organization: req.user.organization }).select('_id')
    : null;
  if (!categoryDoc) {
    res.status(400);
    throw new Error('Please choose a kind of paper for this file.');
  }

  // 2. Verify the associated resource exists and belongs to the user's organization
  const resource = await findOwnedResource(resourceType, associatedResource, req.user.organization);
  if (!resource) {
    res.status(404);
    throw new Error('We could not find the record this file is for.');
  }
  // A chat file may only be added by someone in that conversation.
  if (resourceType === 'Conversation' && typeof resource.isParticipant === 'function' && !resource.isParticipant(req.user._id)) {
    res.status(403);
    throw new Error('You are not in this conversation.');
  }

  // 3-5. Store the file and save its record (the stored file is removed again
  //      if the record cannot be saved, so no orphan files are left).
  const fileMetadata = await saveUploadedFile({
    file,
    organization: req.user.organization,
    uploadedBy: req.user._id,
    resourceType,
    associatedResource,
    category: categoryDoc._id,
  });

  res.status(201).json(fileMetadata);
});

/**
 * @desc    Get all files for a specific resource (with pre-signed URLs)
 * @route   GET /api/files/resource/:resourceId
 * @access  Private
 */
const getFilesForResource = asyncHandler(async (req, res) => {
  const { resourceId } = req.params;

  const files = await File.find({
    organization: req.user.organization,
    associatedResource: resourceId,
  }).populate('uploadedBy', 'firstName lastName');

  // Generate pre-signed URLs for each file
  const filesWithPresignedUrls = await Promise.all(
    files.map(async (file) => {
      const fileObj = file.toObject();
      if (file.s3Key) {
        fileObj.url = await getPresignedDownloadUrl(file.s3Key);
        fileObj.urlExpiresAt = new Date(Date.now() + 3600 * 1000);
      }
      return fileObj;
    })
  );

  res.json(filesWithPresignedUrls);
});

/**
 * @desc    Get a pre-signed download URL for a single file
 * @route   GET /api/files/:fileId/download
 * @access  Private
 */
const getFileDownloadUrl = asyncHandler(async (req, res) => {
  const file = await File.findOne({
    _id: req.params.fileId,
    organization: req.user.organization,
  });

  if (!file) {
    res.status(404);
    throw new Error('File not found');
  }

  if (!file.s3Key) {
    res.status(400);
    throw new Error('File has no S3 key');
  }

  const url = await getPresignedDownloadUrl(file.s3Key);

  res.json({
    url,
    expiresAt: new Date(Date.now() + 3600 * 1000),
    fileName: file.originalName,
  });
});

export { uploadFile, getFilesForResource, getFileDownloadUrl };
