// File: routes/documentRoutes.js
// Description: Defines API routes for document management system

import express from 'express';
import multer from 'multer';
import {
  // Category management
  createDocumentCategory,
  getDocumentCategories,
  getCategoryTree,
  updateDocumentCategory,
  deleteDocumentCategory,

  // Document management
  uploadDocument,
  getDocuments,
  getDocumentById,
  updateDocument,
  deleteDocument
} from '../controllers/documentController.js';
import { getDocumentAnalytics } from '../controllers/documentApprovalController.js';

// Import security middleware
import { protect, hasPermission } from '../middleware/authMiddleware.js';
import { PERMISSIONS } from '../config/permissions.js';

const router = express.Router();

// Configure multer for file uploads
const storage = multer.memoryStorage();
const upload = multer({
  storage: storage,
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB limit
    files: 1 // Single file upload
  },
  fileFilter: (req, file, cb) => {
    // Allow most common file types
    const allowedMimeTypes = [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'text/plain',
      'text/csv',
      'image/jpeg',
      'image/png',
      'image/gif',
      'image/webp',
      'video/mp4',
      'video/quicktime',
      'video/avi',
      'application/zip',
      'application/x-rar-compressed'
    ];

    if (allowedMimeTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error(`File type ${file.mimetype} is not allowed`), false);
    }
  }
});

// Apply authentication to all routes
router.use(protect);

// =============================================================================
// DOCUMENT CATEGORY ROUTES
// =============================================================================

// @route   POST /api/documents/categories
// @desc    Create a new document category
// @access  Private (Management roles)
router.post(
  '/categories',
  hasPermission(PERMISSIONS.DOCUMENTS.MANAGE_CATEGORIES),
  createDocumentCategory
);

// @route   GET /api/documents/categories
// @desc    Get all document categories
// @access  Private (All roles)
router.get(
  '/categories',
  hasPermission(PERMISSIONS.DOCUMENTS.VIEW),
  getDocumentCategories
);

// @route   GET /api/documents/categories/tree
// @desc    Get category tree structure
// @access  Private (All roles)
router.get(
  '/categories/tree',
  hasPermission(PERMISSIONS.DOCUMENTS.VIEW),
  getCategoryTree
);

// @route   PUT /api/documents/categories/:id
// @desc    Update document category
// @access  Private (Management roles)
router.put(
  '/categories/:id',
  hasPermission(PERMISSIONS.DOCUMENTS.MANAGE_CATEGORIES),
  updateDocumentCategory
);

// @route   DELETE /api/documents/categories/:id
// @desc    Delete document category
// @access  Private (Senior Management roles)
router.delete(
  '/categories/:id',
  hasPermission(PERMISSIONS.DOCUMENTS.MANAGE_CATEGORIES),
  deleteDocumentCategory
);

// =============================================================================
// DOCUMENT UPLOAD AND MANAGEMENT ROUTES
// =============================================================================

// @route   POST /api/documents/upload
// @desc    Upload a document
// @access  Private (All roles)
router.post(
  '/upload',
  hasPermission(PERMISSIONS.DOCUMENTS.UPLOAD),
  upload.single('file'),
  uploadDocument
);

// @route   GET /api/documents
// @desc    Get documents with filtering and pagination
// @access  Private (All roles)
router.get(
  '/',
  hasPermission(PERMISSIONS.DOCUMENTS.VIEW),
  getDocuments
);

// =============================================================================
// SEARCH AND ANALYTICS — declared before '/:id', which would otherwise take
// "search" and "analytics" as a document id.
// =============================================================================

// @route   GET /api/documents/search
// @desc    Search documents
// @access  Private (All roles)
router.get(
  '/search',
  hasPermission(PERMISSIONS.DOCUMENTS.VIEW),
  (req, res, next) => {
    // Handled by the main getDocuments function with a search parameter
    req.query.search = req.query.q || req.query.search;
    return getDocuments(req, res, next);
  }
);

// @route   GET /api/documents/analytics
// @desc    Get document analytics
// @access  Private (Management roles)
router.get(
  '/analytics',
  hasPermission(PERMISSIONS.DOCUMENTS.ANALYTICS),
  getDocumentAnalytics
);

// @route   GET /api/documents/:id
// @desc    Get document by ID
// @access  Private (All roles)
router.get(
  '/:id',
  hasPermission(PERMISSIONS.DOCUMENTS.VIEW),
  getDocumentById
);

// @route   PUT /api/documents/:id
// @desc    Update document metadata
// @access  Private (All roles)
router.put(
  '/:id',
  hasPermission(PERMISSIONS.DOCUMENTS.UPDATE),
  updateDocument
);

// @route   DELETE /api/documents/:id
// @desc    Delete document
// @access  Private (All roles - with permission check in controller)
router.delete(
  '/:id',
  hasPermission(PERMISSIONS.DOCUMENTS.DELETE),
  deleteDocument
);

// =============================================================================
// DOCUMENT BROWSING BY CATEGORY AND RESOURCE
// =============================================================================

// @route   GET /api/documents/category/:categoryId
// @desc    Get documents by category
// @access  Private (All roles)
router.get(
  '/category/:categoryId',
  hasPermission(PERMISSIONS.DOCUMENTS.VIEW),
  (req, res, next) => {
    req.query.category = req.params.categoryId;
    return getDocuments(req, res, next);
  }
);

// @route   GET /api/documents/resource/:resourceType/:resourceId
// @desc    Get documents for specific resource
// @access  Private (All roles)
router.get(
  '/resource/:resourceType/:resourceId',
  hasPermission(PERMISSIONS.DOCUMENTS.VIEW),
  (req, res, next) => {
    req.query.resourceType = req.params.resourceType;
    req.query.associatedResource = req.params.resourceId;
    return getDocuments(req, res, next);
  }
);

// =============================================================================
// ERROR HANDLING MIDDLEWARE
// =============================================================================

// Handle multer errors
router.use((error, req, res, next) => {
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({
        success: false,
        message: 'File size too large. Maximum allowed size is 50MB.'
      });
    }
    if (error.code === 'LIMIT_FILE_COUNT') {
      return res.status(400).json({
        success: false,
        message: 'Too many files. Only one file allowed per upload.'
      });
    }
    if (error.code === 'LIMIT_UNEXPECTED_FILE') {
      return res.status(400).json({
        success: false,
        message: 'Unexpected file field. Use "file" as the field name.'
      });
    }
  }

  if (error.message.includes('File type') && error.message.includes('is not allowed')) {
    return res.status(400).json({
      success: false,
      message: error.message
    });
  }

  next(error);
});

export default router;
