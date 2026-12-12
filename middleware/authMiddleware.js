// File: middleware/authMiddleware.js
// Description: Middleware for protecting routes and handling permission-based access control.

import jwt from 'jsonwebtoken';
import asyncHandler from 'express-async-handler';
import User from '../models/userModel.js';
import Organization from '../models/organizationModel.js';
import ProjectAssignment from '../models/projectAssignmentModel.js';
import { isDeactivatedUser, DEACTIVATED_MESSAGE } from '../utils/accountStatus.js';

/**
 * @desc    Middleware to protect routes by verifying JWT.
 * Populates roleRef with permissions for permission-based checks.
 */
const protect = asyncHandler(async (req, res, next) => {
  let token;
  let deactivated = false;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith('Bearer')
  ) {
    try {
      token = req.headers.authorization.split(' ')[1];

      const decoded = jwt.verify(token, process.env.JWT_SECRET, {
        algorithms: ['HS256'],
      });

      // Populate roleRef to get permissions in a single query
      req.user = await User.findById(decoded.userId)
        .select('-password')
        .populate('roleRef', 'name slug level permissions isOwnerRole');

      if (!req.user) {
        res.status(401);
        throw new Error('We could not find your account. Please sign in again.');
      }

      // A deactivated account cannot keep working on a token issued earlier.
      if (isDeactivatedUser(req.user)) {
        deactivated = true;
        throw new Error(DEACTIVATED_MESSAGE);
      }

      // Attach convenience properties for permission checks
      req.userPermissions = req.user.roleRef?.permissions || [];
      req.userRoleLevel = req.user.roleRef?.level ?? 100;
      req.isOwner = req.user.roleRef?.isOwnerRole || false;

      // Throttled lastActiveAt bump — write at most once per hour per user.
      // Best-effort: never blocks or fails the request on error.
      try {
        const ONE_HOUR_MS = 60 * 60 * 1000;
        const lastActive = req.user.lastActiveAt;
        if (!lastActive || (Date.now() - new Date(lastActive).getTime()) > ONE_HOUR_MS) {
          User.updateOne(
            {
              _id: req.user._id,
              $or: [{ lastActiveAt: { $lt: new Date(Date.now() - ONE_HOUR_MS) } }, { lastActiveAt: null }],
            },
            { $set: { lastActiveAt: new Date() } }
          ).catch(() => {});
        }
      } catch (_e) { /* best-effort — must not block the request */ }

      // Load project-level access (which projects this user can see)
      // Org Owner bypasses project access — they can see all projects
      if (req.isOwner) {
        req.hasFullProjectAccess = true;
        req.accessibleProjectIds = null; // null signals "all projects"
      } else {
        req.hasFullProjectAccess = false;
        const assignments = await ProjectAssignment.find({
          organization: req.user.organization,
          user: req.user._id,
        })
          .select('project')
          .lean();
        req.accessibleProjectIds = assignments.map((a) => a.project.toString());
      }

      next();
    } catch (error) {
      res.status(401);
      if (deactivated) {
        req.user = undefined;
        throw new Error(DEACTIVATED_MESSAGE);
      }
      throw new Error('Your sign-in has ended. Please sign in again.');
    }
  }

  if (!token) {
    res.status(401);
    throw new Error('Please sign in to continue.');
  }
});

/**
 * @desc    Legacy role-based authorization middleware.
 * Checks if user's role name is in the allowed roles array.
 * Works with both roleRef (populated) and legacy role string.
 */
const authorize = (...roles) => {
  return (req, res, next) => {
    // Owner role bypasses all role checks
    if (req.isOwner) {
      return next();
    }

    const userRoleName = req.user?.roleRef?.name || req.user?.role;

    if (!req.user || !roles.includes(userRoleName)) {
      res.status(403);
      throw new Error(
        'Your role does not allow this. Ask your administrator if you need it.'
      );
    }
    next();
  };
};

/**
 * @desc    Permission-based authorization middleware (AND logic).
 * User must have ALL listed permissions to proceed.
 * Owner role bypasses all permission checks.
 *
 * Usage:
 *   hasPermission('projects:create')
 *   hasPermission('projects:create', 'projects:update')  // needs BOTH
 */
const hasPermission = (...requiredPermissions) => {
  return (req, res, next) => {
    if (req.isOwner) {
      return next();
    }

    const userPerms = req.userPermissions || [];
    const missing = requiredPermissions.filter((p) => !userPerms.includes(p));

    if (missing.length > 0) {
      res.status(403);
      throw new Error(
        'You do not have permission to do this. Ask your administrator if you need it.'
      );
    }

    next();
  };
};

/**
 * @desc    Permission-based authorization middleware (OR logic).
 * User must have at least ONE of the listed permissions.
 * Owner role bypasses all permission checks.
 *
 * Usage:
 *   hasAnyPermission('sales:view', 'sales:analytics')
 */
const hasAnyPermission = (...requiredPermissions) => {
  return (req, res, next) => {
    if (req.isOwner) {
      return next();
    }

    const userPerms = req.userPermissions || [];
    const hasAny = requiredPermissions.some((p) => userPerms.includes(p));

    if (!hasAny) {
      res.status(403);
      throw new Error(
        'You do not have permission to do this. Ask your administrator if you need it.'
      );
    }

    next();
  };
};

/**
 * @desc    Route-level middleware to verify the user has access to a specific project.
 * Extracts the project ID from the specified request location.
 *
 * Usage:
 *   checkProjectAccess('params.id')       — for /api/projects/:id
 *   checkProjectAccess('params.projectId') — for /api/project-access/projects/:projectId/users
 *   checkProjectAccess('body.project')     — for POST endpoints with project in body
 */
const checkProjectAccess = (projectIdSource = 'params.id') => {
  return (req, res, next) => {
    let projectId;
    const [location, field] = projectIdSource.split('.');

    if (location === 'params') projectId = req.params[field];
    else if (location === 'body') projectId = req.body[field];
    else if (location === 'query') projectId = req.query[field];

    if (!projectId) {
      return next();
    }

    // Org Owner bypasses project access checks
    if (req.hasFullProjectAccess) {
      return next();
    }

    if (
      !req.accessibleProjectIds ||
      !req.accessibleProjectIds.includes(projectId.toString())
    ) {
      res.status(403);
      throw new Error('You do not have access to this project');
    }

    next();
  };
};

/**
 * Restrict a route to organizations of a given type ('builder' | 'channel_partner').
 * Unlike hasPermission, this is NOT bypassed by isOwner — it is a hard org-type gate.
 */
const requireOrgType = (requiredType) =>
  asyncHandler(async (req, res, next) => {
    const org = await Organization.findById(req.user.organization).select('type');
    if (!org || org.type !== requiredType) {
      res.status(403);
      throw new Error('This area is not available for your organization type');
    }
    next();
  });

export { protect, authorize, hasPermission, hasAnyPermission, checkProjectAccess, requireOrgType };
