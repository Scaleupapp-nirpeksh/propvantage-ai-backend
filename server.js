// File: server.js
// Description: Main server file with complete construction and project management system + AI Conversation
// Version: 1.7.0 - Added AI Conversation Intelligence

import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import dotenv from 'dotenv';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import mongoSanitize from 'express-mongo-sanitize';
import xss from 'xss-clean';
import hpp from 'hpp';
import connectDB from './config/db.js';
import { errorHandler, notFound } from './middleware/errorMiddleware.js';
import { initializeSocket } from './socket/socketHandler.js';

// Import route files
import authRoutes from './routes/authRoutes.js';
import userRoutes from './routes/userRoutes.js';
import inviteRoutes from './routes/invitationRoutes.js';
import projectRoutes from './routes/projectRoutes.js';
import unitRoutes from './routes/unitRoutes.js';
import leadRoutes from './routes/leadRoutes.js';
import leadScoringRoutes from './routes/leadScoringRoutes.js';
import amenityRoutes from './routes/amenityRoutes.js';
import searchRoutes from './routes/searchRoutes.js';
import salesRoutes from './routes/salesRoutes.js';
import pricingRoutes from './routes/pricingRoutes.js';
import aiRoutes from './routes/aiRoutes.js';
import aiConversationRoutes from './routes/aiConversationRoutes.js'; // NEW: AI Conversation routes
import fileRoutes from './routes/fileRoutes.js';
import analyticsRoutes from './routes/analyticsRoutes.js';
import paymentRoutes from './routes/paymentRoutes.js';
import bankStatementRoutes from './routes/bankStatementRoutes.js'; // Match a bank statement
import projectPaymentRoutes from './routes/projectPaymentRoutes.js';
// DEPRECATED — Channel Partner module supersedes the legacy commission system
// import commissionRoutes from './routes/commissionRoutes.js';
import documentRoutes from './routes/documentRoutes.js';
import documentApprovalRoutes from './routes/documentApprovalRoutes.js';
import budgetVsActualRoutes from './routes/budgetVsActualRoutes.js';
import constructionRoutes from './routes/constructionRoutes.js';
import contractorRoutes from './routes/contractorRoutes.js';
import predictiveRoutes from './routes/predictiveRoutes.js';
import towerRoutes from './routes/towerRoutes.js';
import invoiceRoutes from './routes/invoiceRoutes.js';
import budgetVarianceRoutes from './routes/budgetVarianceRoutes.js';
import aiCopilotRoutes from './routes/aiCopilotRoutes.js';
import roleRoutes from './routes/roleRoutes.js';
import taskRoutes from './routes/taskRoutes.js';
import notificationRoutes from './routes/notificationRoutes.js';
import leadershipDashboardRoutes from './routes/leadershipDashboardRoutes.js';
import reportRoutes from './routes/reportRoutes.js';
import publicReportRoutes from './routes/publicReportRoutes.js';
import publicTicketRoutes from './routes/publicTicketRoutes.js';
import workspaceRoutes from './routes/workspaceRoutes.js';
import supportRoutes from './routes/supportRoutes.js';
import voiceRoutes from './routes/voiceRoutes.js';
import importRoutes from './routes/importRoutes.js';
import salesIntelligenceRoutes from './routes/salesIntelligenceRoutes.js';
import { ensureIndexes } from './utils/ensureIndexes.js';
import whatsappRoutes from './routes/whatsappRoutes.js';
import publicDocRoutes from './routes/publicDocRoutes.js';
import homeRoutes from './routes/homeRoutes.js';
import mobileRoutes from './routes/mobileRoutes.js';
import chatRoutes from './routes/chatRoutes.js';
import projectAccessRoutes from './routes/projectAccessRoutes.js';
import approvalRoutes from './routes/approvalRoutes.js';
import competitiveAnalysisRoutes from './routes/competitiveAnalysisRoutes.js';
import channelPartnerRoutes from './routes/channelPartnerRoutes.js';
import cpPortalRoutes from './routes/cpPortalRoutes.js';
import portfolioRoutes from './routes/portfolioRoutes.js';
import partnershipRoutes from './routes/partnershipRoutes.js';
import marketplaceRoutes from './routes/marketplaceRoutes.js';
import prospectRoutes from './routes/prospectRoutes.js';
import externalDeveloperRoutes from './routes/externalDeveloperRoutes.js';
import externalDeveloperInviteRoutes from './routes/externalDeveloperInviteRoutes.js';
// SP5 — CP-side analytics (Areas 1–5) + dev-side analytics (Areas 6–8) +
//        AI insights pipeline + usage meter
import cpAnalyticsRoutes from './routes/cpAnalyticsRoutes.js';
import devAnalyticsRoutes from './routes/devAnalyticsRoutes.js';
import cpInsightRoutes from './routes/cpInsightRoutes.js';
import cpAiUsageRoutes from './routes/cpAiUsageRoutes.js';
import cpCopilotRoutes from './routes/cpCopilotRoutes.js';
// SP5+ — commission invoices (CP→Dev billing)
import cpCommissionInvoiceRoutes from './routes/cpCommissionInvoiceRoutes.js';
import devCommissionInvoiceRoutes from './routes/devCommissionInvoiceRoutes.js';
import cpCommissionRecoveryRoutes from './routes/cpCommissionRecoveryRoutes.js';
// People & Performance — member/team/org dashboards, reflections, morale
import peopleRoutes from './routes/peopleRoutes.js';
// SP5 — scheduled weekly + monthly digest cron
import { registerScheduledInsightJobs } from './jobs/generateScheduledInsights.js';
import taskAutoGenerationService from './services/taskAutoGenerationService.js';
import accountingRoutes from './routes/accountingRoutes.js';
import calendarRoutes from './routes/calendarRoutes.js';
import kycRoutes from './routes/kycRoutes.js';
// Lead sources: website form, Google Ads, Meta via lead tools, portals
import leadCaptureRoutes from './routes/leadCaptureRoutes.js';
import leadCapturePublicRoutes from './routes/leadCapturePublicRoutes.js';
import { registerLeadCaptureJobs } from './jobs/leadCaptureJobs.js';
import tallyRoutes from './routes/tallyRoutes.js';
import { startAccountingScheduler } from './services/accounting/accountingSyncService.js';
import { registerScheduledReportJobs } from './jobs/generateScheduledReports.js';
import { registerNightlyPerformanceSnapshotJob } from './jobs/nightlyPerformanceSnapshot.js';
import { registerInstallmentStatusJob } from './jobs/installmentStatusJob.js';
import { registerMoraleSummariesJob } from './jobs/generateMoraleSummaries.js';
import { registerReflectionDueReminderJob } from './jobs/reflectionReminders.js';
import { registerVoicePlaybookJobs } from './jobs/voicePlaybooks.js';
// Sign documents (one-time-code e-sign + the company's own Aadhaar e-sign provider)
import esignRoutes from './routes/esignRoutes.js';
import esignPublicRoutes from './routes/esignPublicRoutes.js';
import esignCallbackRoutes from './routes/esignCallbackRoutes.js';

// Load environment variables
dotenv.config();

// Connect to database, then apply one-off index migrations (no-op once done)
connectDB().then(() => ensureIndexes());

const app = express();

// Behind the load balancer / reverse proxy: trust the first proxy hop so req.ip
// is the real client IP (X-Forwarded-For). Required for accurate per-IP rate
// limiting (e.g. the public ticket reply + inbound webhook limiters).
app.set('trust proxy', 1);

// ─── Security Middleware (order matters) ───────────────────────────────────────

// 1. Security headers (X-Frame-Options, X-Content-Type-Options, HSTS, etc.)
app.use(helmet());

// 1b. Lead sources' public addresses. A company's own website form posts here
//     from the company's website, so this is mounted before the CORS rule below;
//     the router answers any site without credentials and parses its own body.
app.use('/api/public/lead-sources', leadCapturePublicRoutes);

// 2. CORS — restrict to allowed origins only
const allowedOrigins = process.env.CLIENT_URL
  ? process.env.CLIENT_URL.split(',').map(o => o.trim())
  : ['http://localhost:3000', 'http://localhost:3001'];

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, curl, Postman in dev)
    if (!origin && process.env.NODE_ENV !== 'production') {
      return callback(null, true);
    }
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

// 2b. E-sign provider updates read their raw body (the provider signs the exact
//     bytes), so this one route is mounted before the JSON parser.
app.use('/api/public/esign/callback', esignCallbackRoutes);

// 3. Body parsing with reduced limits
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// 3b. Cookie parsing — required for refresh token httpOnly cookies
app.use(cookieParser());

// 4. NoSQL injection prevention — strips $ and . from req.body/query/params
app.use(mongoSanitize());

// 5. XSS prevention — sanitizes user input in body/query/params
app.use(xss());

// 6. HTTP Parameter Pollution prevention
app.use(hpp());

// 7. Query-param alias normalisation.
//    The frontend uniformly sends `project`/`tower` query params, but several
//    legacy controllers were written to read `projectId`/`towerId`. When the
//    alias is missing the filter silently disables and the query returns the
//    full org-wide dataset (= cross-project data leak — see PrestigeCity bug).
//    This middleware mirrors `project` → `projectId` and `tower` → `towerId`
//    so every existing controller works regardless of which spelling arrives.
app.use((req, _res, next) => {
  if (req.query) {
    if (req.query.project && !req.query.projectId) req.query.projectId = req.query.project;
    if (req.query.tower && !req.query.towerId) req.query.towerId = req.query.tower;
    // Also handle the reverse direction so new controllers can rely on the
    // short names without breaking older clients that still send the long ones.
    if (req.query.projectId && !req.query.project) req.query.project = req.query.projectId;
    if (req.query.towerId && !req.query.tower) req.query.tower = req.query.towerId;
  }
  next();
});

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/invitations', inviteRoutes);
app.use('/api/projects', budgetVarianceRoutes);    // ← Budget variance first
app.use('/api/projects', projectPaymentRoutes);
app.use('/api/projects', projectRoutes); 
app.use('/api/units', unitRoutes);
app.use('/api/leads', leadRoutes);
app.use('/api/leads', leadScoringRoutes);
app.use('/api/amenities', amenityRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/sales', salesRoutes);
app.use('/api/pricing', pricingRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/ai/conversation', aiConversationRoutes); // NEW: AI Conversation intelligence
app.use('/api/files', fileRoutes);
app.use('/api/analytics/sales-intelligence', salesIntelligenceRoutes); // register + stacking + meeting-log intelligence
app.use('/api/analytics', analyticsRoutes);
// SP5 — dev-side analytics (Areas 6–8). Mounted on the same prefix as
// analyticsRoutes; Express matches both routers in order, so the new
// paths (cp-scorecard / commission-payouts / lead-quality) live alongside
// the existing four endpoints without collision.
app.use('/api/analytics', devAnalyticsRoutes);
app.use('/api/payments/bank-statements', bankStatementRoutes); // before /api/payments so its routes are found first
app.use('/api/payments', paymentRoutes);
// DEPRECATED — legacy commission API removed; see /api/channel-partners
// app.use('/api/commissions', commissionRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/documents', documentApprovalRoutes);
app.use('/api/analytics', budgetVsActualRoutes);
app.use('/api/construction', constructionRoutes);
app.use('/api/contractors', contractorRoutes);
app.use('/api/analytics/predictions', predictiveRoutes);
app.use('/api/towers', towerRoutes);
app.use('/api/invoices', invoiceRoutes);
app.use('/api/ai/copilot', aiCopilotRoutes);
app.use('/api/roles', roleRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/leadership', leadershipDashboardRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/workspace', workspaceRoutes);
app.use('/api/support', supportRoutes);
// AI voice agent — provider webhook is unauthenticated (secret-verified) inside the router.
app.use('/api/voice', voiceRoutes);
app.use('/api/imports', importRoutes);
// Accounting connector (NetSuite first). Auth is applied inside the router;
// the built-in practice NetSuite under it verifies its own signed tokens.
app.use('/api/accounting', accountingRoutes);
// My diary in my own calendar. The private calendar link (/feed/:file) needs no
// sign-in; the rest of the router signs in and checks permissions itself.
app.use('/api/calendar', calendarRoutes);
app.use('/api/kyc', kycRoutes); // PAN / Aadhaar / GST checks
app.use('/api/lead-capture', leadCaptureRoutes);
app.use('/api/tally', tallyRoutes); // Tally by files: make import files, compare with Tally
// People & Performance — protect is applied inside peopleRoutes (router.use(protect))
app.use('/api/people', peopleRoutes);
app.use('/api/home', homeRoutes);
// Phone apps — protect is applied inside mobileRoutes (router.use(protect))
app.use('/api/mobile', mobileRoutes);
app.use('/api/public/reports', publicReportRoutes);
app.use('/api/public/tickets', publicTicketRoutes);
// WhatsApp click-to-chat: message texts, share links, reminders (sign-in inside),
// and the public page behind each document share link (random address, no sign-in).
app.use('/api/whatsapp', whatsappRoutes);
app.use('/api/public/doc', publicDocRoutes);
app.use('/api/public/esign', esignPublicRoutes);
app.use('/api/esign', esignRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/project-access', projectAccessRoutes);
app.use('/api/approvals', approvalRoutes);
app.use('/api/competitive-analysis', competitiveAnalysisRoutes);
app.use('/api/channel-partners', channelPartnerRoutes);
app.use('/api/cp', cpPortalRoutes);
app.use('/api/portfolio', portfolioRoutes);
app.use('/api/partnerships', partnershipRoutes);
app.use('/api/marketplace', marketplaceRoutes);
app.use('/api/cp/prospects', prospectRoutes);
app.use('/api/cp/external-developers', externalDeveloperRoutes);
app.use('/api/external-developer-invites', externalDeveloperInviteRoutes);
// SP5 — CP-side analytics. Mounted BEFORE the generic /api/cp catch-all
// would otherwise shadow it; cpPortalRoutes uses '/' so the more-specific
// '/api/cp/analytics' path is matched by Express's longest-prefix rule.
app.use('/api/cp/analytics', cpAnalyticsRoutes);
// SP5 — AI insights pipeline (Phase 7). Each route is rate-limited by
// middleware/aiRateLimit which checks the AIUsageMeter on every call.
app.use('/api/cp/insights', cpInsightRoutes);
// SP5 — AI usage meter. NOT rate-limited (it's the data the meter drives).
app.use('/api/cp/ai', cpAiUsageRoutes);
// SP5 — CP-side Copilot chat (Phase 9). Also rate-limited.
app.use('/api/cp/copilot', cpCopilotRoutes);
// SP5+ — commission invoices: CP-side issues, dev-side approves/pays.
app.use('/api/cp/commission-invoices', cpCommissionInvoiceRoutes);
app.use('/api/commission-invoices',    devCommissionInvoiceRoutes);
// Commission to recover (paid, then the booking was cancelled) — CP's read-only view.
app.use('/api/cp/commission-recoveries', cpCommissionRecoveryRoutes);

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'OK',
    timestamp: new Date().toISOString(),
    version: '2.0.0',
    features: [
      'Authentication',
      'User Management',
      'Project Management',
      'Lead Management',
      'Advanced Lead Scoring',
      'Sales Management',
      'Pricing Engine',
      'AI Insights',
      'AI Conversation Analysis',
      'AI Follow-up Recommendations',
      'AI Lead Temperature Prediction',
      'Interaction Pattern Analysis',
      'Conversation Summaries',
      'Predictive Sales Forecasting',     // NEW FEATURE
      'Revenue Projections',              // NEW FEATURE
      'Lead Conversion Predictions',      // NEW FEATURE
      'Inventory Turnover Analysis',      // NEW FEATURE
      'File Management',
      'Advanced Analytics',
      'Payment System',
      'Installment Management',
      'Financial Tracking',
      'Commission Management',
      'Document Management',
      'Document Approval Workflows',
      'Centralized Approval System',
      'Version Control',
      'Document Templates',
      'Construction Management', 
      'Milestone Tracking', 
      'Contractor Management', 
      'Progress Documentation', 
      'Quality Control', 
      'Issue Tracking',
      'Budget vs Actual Tracking',
      'Revenue Analysis',
      'Sales Performance Analytics',
      'Marketing ROI Tracking',
      'Project Comparison',
      'Financial Forecasting',
      'AI Copilot Chat',
      'Custom Roles & Permissions',
      'Permission-Based Access Control',
      'Task Management',
      'Task Templates',
      'Task Auto-Generation',
      'Task Analytics',
      'In-App Notifications',
      'Real-Time Chat & Messaging',
      'Entity-Linked Conversations',
      'Project-Level Access Control',
      'Competitive Market Analysis',
      'AI Pricing Recommendations',
      'AI Web Research',
      'CSV Competitor Data Import'
    ]
  });
});

// API documentation endpoint
app.get('/api/docs', (req, res) => {
  res.json({
    title: 'PropVantage AI - Real Estate CRM API',
    version: '1.8.0', // Updated version
    description: 'Comprehensive real estate CRM with construction management, AI conversation intelligence, and predictive analytics',
    endpoints: {
      authentication: '/api/auth',
      users: '/api/users',
      projects: '/api/projects',
      leads: '/api/leads',
      sales: '/api/sales',
      payments: '/api/payments',
      channelPartners: '/api/channel-partners',
      documents: '/api/documents',
      construction: '/api/construction',
      contractors: '/api/contractors',
      analytics: '/api/analytics',
      ai: '/api/ai',
      aiConversation: '/api/ai/conversation',
      predictiveAnalytics: '/api/analytics/predictions',
      aiCopilot: '/api/ai/copilot',
      roles: '/api/roles'
    },
    latestFeatures: [
      'AI-powered sales forecasting with trend analysis',
      'Revenue projections with confidence intervals',
      'Lead conversion probability predictions',
      'Inventory turnover analysis and predictions',
      'Market momentum and seasonality factors',
      'Scenario-based forecasting (pessimistic, realistic, optimistic)',
      'Bulk forecasting operations for multiple projects'
    ],
    previousFeatures: [
      'AI conversation sentiment analysis',
      'Smart follow-up recommendations',
      'Lead temperature prediction',
      'Interaction pattern analysis',
      'Automated conversation summaries',
      'Bulk conversation analysis',
      'Conversion probability scoring',
      'Construction milestone tracking',
      'Progress photo documentation',
      'Quality control workflows',
      'Contractor management and ratings',
      'Issue tracking and resolution',
      'Project timeline visualization',
      'Budget vs actual tracking',
      'Revenue analysis and forecasting'
    ]
  });
});

// AI Features demonstration endpoint
app.get('/api/ai-features', (req, res) => {
  res.json({
    title: 'PropVantage AI - Artificial Intelligence Features',
    version: '1.8.0', // Updated version
    aiCapabilities: {
      leadScoring: {
        description: 'Advanced lead scoring algorithm',
        endpoint: '/api/leads/:id/score',
        features: ['Budget alignment', 'Engagement tracking', 'Timeline urgency', 'Source quality']
      },
      salesInsights: {
        description: 'AI-powered sales insights for leads',
        endpoint: '/api/ai/leads/:id/insights',
        features: ['Buying motivators', 'Objection handling', 'Opening lines', 'Strategic questions']
      },
      conversationAnalysis: {
        description: 'AI conversation intelligence',
        endpoint: '/api/ai/conversation/analyze',
        features: [
          'Sentiment analysis',
          'Buying signals detection',
          'Objection identification',
          'Lead temperature classification',
          'Conversion probability scoring'
        ]
      },
      followUpRecommendations: {
        description: 'Smart follow-up action recommendations',
        endpoint: '/api/ai/conversation/recommendations',
        features: [
          'Immediate action items',
          'Long-term strategy planning',
          'Communication scheduling',
          'Risk mitigation strategies'
        ]
      },
      interactionPatterns: {
        description: 'Lead interaction pattern analysis',
        endpoint: '/api/ai/conversation/leads/:id/interaction-patterns',
        features: [
          'Response rate analysis',
          'Engagement level tracking',
          'Call success patterns',
          'Conversion likelihood prediction'
        ]
      },
      conversationSummaries: {
        description: 'Automated conversation summaries',
        endpoint: '/api/ai/conversation/leads/:id/conversation-summary',
        features: [
          'Progress tracking',
          'Key developments identification',
          'Concern analysis',
          'Opportunity spotting'
        ]
      },
      budgetAnalytics: {
        description: 'AI-powered budget vs actual analysis',
        endpoint: '/api/analytics/budget-vs-actual',
        features: [
          'Revenue variance analysis',
          'Sales performance tracking',
          'Marketing ROI calculation',
          'Project comparison analytics'
        ]
      },
      // NEW: Predictive Analytics Features
      predictiveAnalytics: {
        description: 'AI-powered sales forecasting and predictions',
        endpoint: '/api/analytics/predictions',
        features: [
          'Sales forecasting with AI enhancements',
          'Revenue projections and scenarios',
          'Lead conversion probability',
          'Inventory turnover predictions',
          'Market trend analysis',
          'Confidence intervals and risk assessment'
        ]
      }
    },
    aiProgress: {
      overall: '90%', // Updated from 85% to 90%
      components: {
        leadScoring: '100%',
        salesInsights: '100%',
        conversationAnalysis: '100%',
        budgetAnalytics: '100%',
        predictiveAnalytics: '100%', // NEW: Added predictive analytics
        marketTrendAnalysis: '0%', // TODO: Still pending
        customerBehaviorInsights: '0%' // TODO: Still pending
      }
    }
  });
});

// Performance monitoring endpoint
app.get('/api/performance', (req, res) => {
  const memoryUsage = process.memoryUsage();
  const uptime = process.uptime();
  
  res.json({
    status: 'Operational',
    uptime: {
      seconds: Math.floor(uptime),
      humanReadable: `${Math.floor(uptime / 3600)}h ${Math.floor((uptime % 3600) / 60)}m ${Math.floor(uptime % 60)}s`
    },
    memory: {
      rss: `${Math.round(memoryUsage.rss / 1024 / 1024)} MB`,
      heapUsed: `${Math.round(memoryUsage.heapUsed / 1024 / 1024)} MB`,
      heapTotal: `${Math.round(memoryUsage.heapTotal / 1024 / 1024)} MB`,
      external: `${Math.round(memoryUsage.external / 1024 / 1024)} MB`
    },
    nodeVersion: process.version,
    environment: process.env.NODE_ENV || 'development',
    timestamp: new Date().toISOString()
  });
});

// Error handling middleware
app.use(notFound);
app.use(errorHandler);

const PORT = process.env.PORT || 3000;

// Create HTTP server and attach Socket.IO
const httpServer = createServer(app);

const io = new Server(httpServer, {
  cors: {
    origin: allowedOrigins,
    credentials: true,
  },
  pingTimeout: 60000,
  pingInterval: 25000,
});

initializeSocket(io);
app.set('io', io);

httpServer.listen(PORT, () => {
  console.log(`PropVantage AI Server running on port ${PORT}`);
  // SP5 — schedule weekly + monthly digest cron jobs. Safe to call here:
  // node-cron only fires at the cron-expression times, not immediately.
  // Task automation — auto-generated follow-up tasks (overdue payments, missed
  // follow-ups, delayed milestones, new-sale onboarding), recurring tasks, and
  // task/approval SLA escalation. This service defined its cron schedules but
  // was never started. It creates tasks and notifications against live data,
  // so it is opt-in: set TASK_AUTOMATION_ENABLED=true to switch it on.
  // Accounting connector: every 30 minutes, sync organizations that have
  // connected an accounting system AND switched automatic sync on. With no
  // such organization this does nothing.
  try {
    startAccountingScheduler();
  } catch (err) {
    console.error('[accounting] Failed to start scheduler:', err.message);
  }
  if (process.env.TASK_AUTOMATION_ENABLED === 'true') {
    try {
      taskAutoGenerationService.start();
    } catch (err) {
      console.error('[tasks] Failed to start task automation:', err.message);
    }
  } else {
    console.log('[tasks] Task automation is OFF (set TASK_AUTOMATION_ENABLED=true to enable)');
  }
  try {
    registerScheduledInsightJobs();
  } catch (err) {
    console.error('[SP5] Failed to register scheduled insight jobs:', err.message);
  }
  try {
    registerScheduledReportJobs();
  } catch (err) {
    console.error('[reports] Failed to register scheduled report jobs:', err.message);
  }
  try {
    registerVoicePlaybookJobs();
  } catch (err) {
    console.error('[voicePlaybooks] Failed to register playbook jobs:', err.message);
  }
  try {
    registerNightlyPerformanceSnapshotJob();
  } catch (err) {
    console.error('[people] Failed to register nightly performance snapshot job:', err.message);
  }
  try {
    registerMoraleSummariesJob();
  } catch (err) {
    console.error('[people] Failed to register morale summaries job:', err.message);
  }
  try {
    registerReflectionDueReminderJob();
  } catch (err) {
    console.error('[people] Failed to register reflection due reminder job:', err.message);
  }
  try {
    registerLeadCaptureJobs();
  } catch (err) {
    console.error('[leadcapture] Failed to register the Meta conversion sender:', err.message);
  }
  // Nightly: unpaid instalments past their due date / grace period move to
  // "due" / "overdue" (nothing else moved them as the days passed).
  try {
    registerInstallmentStatusJob();
  } catch (err) {
    console.error('[instalments] Failed to register the daily status refresh:', err.message);
  }
});