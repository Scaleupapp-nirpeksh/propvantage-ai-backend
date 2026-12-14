// File: controllers/competitiveAnalysisController.js
// Description: API handlers for the Competitive Analysis & AI Recommendation Engine.

import asyncHandler from 'express-async-handler';
import CompetitorProject from '../models/competitorProjectModel.js';
import CompetitiveAnalysis from '../models/competitiveAnalysisModel.js';
import DataProviderConfig, { PROVIDER_NAMES } from '../models/dataProviderConfigModel.js';
import { presentProviderConfig, buildProviderUpdate } from '../utils/providerSecrets.js';
import { executeResearch } from '../services/aiResearchService.js';
import { importCSV, exportCSV, generateCSVTemplate } from '../services/csvImportService.js';
import {
  getMarketOverview as fetchMarketOverview,
  generateSnapshot,
  getMarketTrends as fetchMarketTrends,
  getDemandSupplyAnalysis as fetchDemandSupply,
} from '../services/competitiveDataService.js';
import { generateAnalysis } from '../services/competitiveAIService.js';
import { buildScorecard } from '../services/scorecardService.js';
import { generateScorecardAnalysis } from '../services/scorecardAIService.js';
import { serviceErrorResponse } from '../utils/serviceErrors.js';

// ─── Failed AI jobs: plain answers ───────────────────────────
// A background AI job that failed is answered in plain words: the person's own
// mistakes (no such project, no location, no competitor data) with 404 / 400,
// anything else as the AI being unavailable (503). The vendor's message and the
// stack stay in the server log only.
const AI_JOB_UNAVAILABLE = 'The AI could not finish this right now. Please try again in a few minutes.';
export const jobFailureResponse = (err) => {
  const msg = String(err?.message || '');
  if (/^Project not found$/.test(msg)) {
    return { status: 404, body: { success: false, message: 'We could not find this project.' } };
  }
  if (msg.startsWith('No competitor data found')) {
    return { status: 404, body: { success: false, message: msg } };
  }
  if (msg.includes('must have location')) {
    return { status: 400, body: { success: false, message: 'Add the project\'s city and area first, then try again.' } };
  }
  return serviceErrorResponse(err, { unavailableMessage: AI_JOB_UNAVAILABLE, assumeOutside: true });
};
const sendJobFailure = (res, job) => {
  const failure = job.failure || jobFailureResponse(new Error(job.error || ''));
  return res.status(failure.status).json(failure.body);
};

// ─── Background Job Tracker ──────────────────────────────────
// In-memory map to track long-running AI jobs and prevent duplicates.
// Structure: jobKey → { startedAt, status, result?, error? }
const activeJobs = new Map();

// Auto-clear stale jobs (failed/stuck for >10 minutes)
const JOB_STALE_MS = 10 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [key, job] of activeJobs) {
    if (now - job.startedAt > JOB_STALE_MS) {
      activeJobs.delete(key);
    }
  }
}, 60 * 1000);

// ─── Helpers ──────────────────────────────────────────────────

/**
 * Compute data freshness summary for a set of competitor records.
 */
const computeDataFreshness = (competitors) => {
  if (!competitors || competitors.length === 0) {
    return {
      freshCount: 0,
      recentCount: 0,
      staleCount: 0,
      oldestDataDate: null,
      newestDataDate: null,
      overallFreshnessScore: 0,
      recommendation: 'No competitive data available. Start by adding competitors or running AI Research.',
    };
  }

  const now = Date.now();
  let fresh = 0;
  let recent = 0;
  let stale = 0;
  let oldest = Infinity;
  let newest = 0;

  for (const c of competitors) {
    const ts = c.dataCollectionDate?.getTime() || 0;
    const ageDays = (now - ts) / (1000 * 60 * 60 * 24);

    if (ageDays < 30) fresh++;
    else if (ageDays < 90) recent++;
    else stale++;

    if (ts < oldest) oldest = ts;
    if (ts > newest) newest = ts;
  }

  const total = competitors.length;
  const score = Math.round(((fresh * 100 + recent * 50 + stale * 10) / total));

  let recommendation = null;
  if (stale > 0) {
    recommendation = `${stale} competitor record${stale > 1 ? 's are' : ' is'} stale (>90 days old). Consider running AI Research to refresh.`;
  } else if (recent > total / 2) {
    recommendation = 'Most data is 30-90 days old. Consider refreshing soon.';
  }

  return {
    freshCount: fresh,
    recentCount: recent,
    staleCount: stale,
    oldestDataDate: oldest === Infinity ? null : new Date(oldest),
    newestDataDate: newest === 0 ? null : new Date(newest),
    overallFreshnessScore: Math.min(score, 100),
    recommendation,
  };
};

// ─── CRUD: Competitor Projects ────────────────────────────────

/**
 * @desc    Create a competitor project
 * @route   POST /api/competitive-analysis/competitors
 * @access  Private (competitive_analysis:manage_data)
 */
const createCompetitorProject = asyncHandler(async (req, res) => {
  const data = {
    ...req.body,
    organization: req.user.organization,
    createdBy: req.user._id,
  };

  // Check for duplicates
  const existing = await CompetitorProject.findDuplicates(
    req.user.organization,
    data.projectName,
    data.location?.area
  );
  if (existing.length > 0) {
    res.status(409);
    throw new Error(
      `A competitor project named "${data.projectName}" already exists in "${data.location?.area}". Use PUT to update it.`
    );
  }

  const competitor = await CompetitorProject.create(data);

  res.status(201).json({
    success: true,
    data: competitor,
    message: 'Competitor project created successfully',
  });
});

/**
 * @desc    Get all competitor projects (with filters)
 * @route   GET /api/competitive-analysis/competitors
 * @access  Private (competitive_analysis:view)
 */
const getCompetitorProjects = asyncHandler(async (req, res) => {
  const {
    city,
    area,
    projectType,
    projectStatus,
    dataSource,
    isActive = 'true',
    page = 1,
    limit = 20,
    sortBy = 'dataCollectionDate',
    sortOrder = 'desc',
  } = req.query;

  const skip = (parseInt(page) - 1) * parseInt(limit);

  const filter = { organization: req.user.organization };
  if (city) filter['location.city'] = new RegExp(city, 'i');
  if (area) filter['location.area'] = new RegExp(area, 'i');
  if (projectType) filter.projectType = projectType;
  if (projectStatus) filter.projectStatus = projectStatus;
  if (dataSource) filter.dataSource = dataSource;
  if (isActive !== undefined) filter.isActive = isActive === 'true';

  const sortObj = { [sortBy]: sortOrder === 'asc' ? 1 : -1 };

  const [competitors, total] = await Promise.all([
    CompetitorProject.find(filter)
      .populate('createdBy', 'firstName lastName')
      .populate('updatedBy', 'firstName lastName')
      .populate('lastVerifiedBy', 'firstName lastName')
      .sort(sortObj)
      .skip(skip)
      .limit(parseInt(limit))
      .lean({ virtuals: true }),
    CompetitorProject.countDocuments(filter),
  ]);

  const dataFreshness = computeDataFreshness(competitors);

  res.json({
    success: true,
    data: competitors,
    dataFreshness,
    pagination: {
      page: parseInt(page),
      limit: parseInt(limit),
      total,
      totalPages: Math.ceil(total / parseInt(limit)),
    },
  });
});

/**
 * @desc    Get single competitor project
 * @route   GET /api/competitive-analysis/competitors/:id
 * @access  Private (competitive_analysis:view)
 */
const getCompetitorProjectById = asyncHandler(async (req, res) => {
  const competitor = await CompetitorProject.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  })
    .populate('createdBy', 'firstName lastName')
    .populate('updatedBy', 'firstName lastName')
    .populate('lastVerifiedBy', 'firstName lastName');

  if (!competitor) {
    res.status(404);
    throw new Error('Competitor project not found');
  }

  res.json({ success: true, data: competitor });
});

/**
 * @desc    Update competitor project
 * @route   PUT /api/competitive-analysis/competitors/:id
 * @access  Private (competitive_analysis:manage_data)
 */
const updateCompetitorProject = asyncHandler(async (req, res) => {
  const competitor = await CompetitorProject.findOne({
    _id: req.params.id,
    organization: req.user.organization,
  });

  if (!competitor) {
    res.status(404);
    throw new Error('Competitor project not found');
  }

  // Do not allow changing organization
  delete req.body.organization;
  delete req.body.createdBy;

  Object.assign(competitor, req.body);
  competitor.updatedBy = req.user._id;
  await competitor.save();

  res.json({
    success: true,
    data: competitor,
    message: 'Competitor project updated successfully',
  });
});

/**
 * @desc    Delete competitor project
 * @route   DELETE /api/competitive-analysis/competitors/:id
 * @access  Private (competitive_analysis:manage_data)
 */
const deleteCompetitorProject = asyncHandler(async (req, res) => {
  const competitor = await CompetitorProject.findOneAndDelete({
    _id: req.params.id,
    organization: req.user.organization,
  });

  if (!competitor) {
    res.status(404);
    throw new Error('Competitor project not found');
  }

  res.json({
    success: true,
    message: 'Competitor project deleted successfully',
  });
});

// ─── Dashboard ────────────────────────────────────────────────

/**
 * @desc    Get competitive analysis dashboard summary
 * @route   GET /api/competitive-analysis/dashboard
 * @access  Private (competitive_analysis:view)
 */
const getDashboardSummary = asyncHandler(async (req, res) => {
  const orgId = req.user.organization;

  // Aggregate stats
  const [
    totalCompetitors,
    activeCompetitors,
    localityStats,
    sourceDistribution,
    recentlyAdded,
  ] = await Promise.all([
    CompetitorProject.countDocuments({ organization: orgId }),
    CompetitorProject.countDocuments({ organization: orgId, isActive: true }),
    CompetitorProject.aggregate([
      { $match: { organization: orgId, isActive: true } },
      {
        $group: {
          _id: { city: '$location.city', area: '$location.area' },
          count: { $sum: 1 },
          avgConfidence: { $avg: '$confidenceScore' },
          avgPricePerSqft: { $avg: '$pricing.pricePerSqft.avg' },
          latestData: { $max: '$dataCollectionDate' },
        },
      },
      { $sort: { count: -1 } },
    ]),
    CompetitorProject.aggregate([
      { $match: { organization: orgId, isActive: true } },
      { $group: { _id: '$dataSource', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]),
    CompetitorProject.find({ organization: orgId, isActive: true })
      .sort({ createdAt: -1 })
      .limit(5)
      .select('projectName developerName location.city location.area pricing.pricePerSqft.avg dataSource dataCollectionDate confidenceScore')
      .lean({ virtuals: true }),
  ]);

  // Compute overall freshness
  const allCompetitors = await CompetitorProject.find({
    organization: orgId,
    isActive: true,
  }).select('dataCollectionDate').lean();
  const dataFreshness = computeDataFreshness(allCompetitors);

  res.json({
    success: true,
    data: {
      totalCompetitors,
      activeCompetitors,
      localitiesTracked: localityStats.length,
      localities: localityStats.map((l) => ({
        city: l._id.city,
        area: l._id.area,
        competitorCount: l.count,
        avgConfidenceScore: Math.round(l.avgConfidence),
        avgPricePerSqft: Math.round(l.avgPricePerSqft || 0),
        latestDataDate: l.latestData,
      })),
      sourceDistribution: sourceDistribution.map((s) => ({
        source: s._id,
        count: s.count,
      })),
      recentlyAdded,
      dataFreshness,
    },
  });
});

// ─── Provider Management ──────────────────────────────────────

/**
 * @desc    Get all provider configs for this org
 * @route   GET /api/competitive-analysis/providers
 * @access  Private (competitive_analysis:manage_providers)
 */
const getProviderConfigs = asyncHandler(async (req, res) => {
  const configs = await DataProviderConfig.find({
    organization: req.user.organization,
  }).sort({ providerName: 1 });

  // Keys and secrets never leave the server: only "set or not set" and the last 4.
  res.json({ success: true, data: configs.map(presentProviderConfig) });
});

/**
 * @desc    Update provider config
 * @route   PUT /api/competitive-analysis/providers/:providerName
 * @access  Private (competitive_analysis:manage_providers)
 */
const updateProviderConfig = asyncHandler(async (req, res) => {
  if (!PROVIDER_NAMES.includes(req.params.providerName)) {
    res.status(404);
    throw new Error('We do not know that source of competitor details.');
  }
  // Only known fields are taken from the body; keys are set one by one so
  // sending one never wipes another.
  const { $set, $unset } = buildProviderUpdate(req.body);
  const update = {
    $set: { ...$set, configuredBy: req.user._id },
    $setOnInsert: {
      organization: req.user.organization,
      providerName: req.params.providerName,
    },
  };
  if (Object.keys($unset).length) update.$unset = $unset;

  const config = await DataProviderConfig.findOneAndUpdate(
    {
      organization: req.user.organization,
      providerName: req.params.providerName,
    },
    update,
    { upsert: true, new: true, runValidators: true }
  );

  res.json({
    success: true,
    data: presentProviderConfig(config),
    message: `Provider "${req.params.providerName}" configuration updated`,
  });
});

/**
 * @desc    Trigger provider sync
 * @route   POST /api/competitive-analysis/providers/:providerName/sync
 * @access  Private (competitive_analysis:manage_providers)
 */
const triggerProviderSync = asyncHandler(async (req, res) => {
  // Placeholder for future API provider sync
  res.status(501).json({
    success: false,
    message: `Sync for provider "${req.params.providerName}" is not yet implemented. Use manual entry, CSV import, or AI Research.`,
  });
});

// ─── AI Web Research ──────────────────────────────────────────

/**
 * @desc    Trigger AI web research for a locality
 * @route   POST /api/competitive-analysis/research
 * @access  Private (competitive_analysis:ai_research)
 */
const triggerAIResearch = asyncHandler(async (req, res) => {
  const { city, area, projectType, additionalContext } = req.body;

  if (!city || !area) {
    res.status(400);
    throw new Error('Both "city" and "area" are required for AI research');
  }

  const trimmedCity = city.trim();
  const trimmedArea = area.trim();
  const jobKey = `research_${req.user.organization}_${trimmedCity}_${trimmedArea}`.toLowerCase();

  // Check if a research job is already running for this locality
  if (activeJobs.has(jobKey)) {
    const job = activeJobs.get(jobKey);

    if (job.status === 'completed') {
      const result = job.result;
      activeJobs.delete(jobKey);
      return res.json({
        success: true,
        status: 'completed',
        data: result,
        message: result.researchSummary,
      });
    }

    if (job.status === 'failed') {
      activeJobs.delete(jobKey);
      return sendJobFailure(res, job);
    }

    // Still processing
    return res.status(202).json({
      success: true,
      status: 'processing',
      message: `AI research for ${trimmedArea}, ${trimmedCity} is in progress. Poll GET /api/competitive-analysis/research/${encodeURIComponent(jobKey)} for results.`,
      jobKey,
      startedAt: job.startedAt,
      elapsedMs: Date.now() - job.startedAt,
    });
  }

  // Start background research job
  const startedAt = Date.now();
  activeJobs.set(jobKey, { startedAt, status: 'processing' });

  executeResearch({
    organizationId: req.user.organization,
    city: trimmedCity,
    area: trimmedArea,
    projectType,
    additionalContext,
    userId: req.user._id,
  })
    .then((result) => {
      activeJobs.set(jobKey, { startedAt, status: 'completed', result });
      console.log(`[AI Research] Background job completed: ${jobKey}`);
      // Auto-clear completed jobs after 5 minutes
      setTimeout(() => activeJobs.delete(jobKey), 5 * 60 * 1000);
    })
    .catch((err) => {
      activeJobs.set(jobKey, { startedAt, status: 'failed', failure: jobFailureResponse(err) });
      console.error(`[AI Research] Background job failed: ${jobKey}:`, err.message);
      // Auto-clear failed jobs after 5 minutes
      setTimeout(() => activeJobs.delete(jobKey), 5 * 60 * 1000);
    });

  res.status(202).json({
    success: true,
    status: 'processing',
    message: `AI research started for ${trimmedArea}, ${trimmedCity}. Poll this endpoint again (same body) or GET /api/competitive-analysis/research/${encodeURIComponent(jobKey)} for results.`,
    jobKey,
    startedAt,
  });
});

/**
 * @desc    Poll research job status
 * @route   GET /api/competitive-analysis/research/:jobKey
 * @access  Private (competitive_analysis:ai_research)
 */
const getResearchStatus = asyncHandler(async (req, res) => {
  const { jobKey } = req.params;

  if (!activeJobs.has(jobKey)) {
    res.status(404);
    throw new Error('Research job not found or already expired. Trigger a new research.');
  }

  const job = activeJobs.get(jobKey);

  if (job.status === 'completed') {
    const result = job.result;
    activeJobs.delete(jobKey);
    return res.json({
      success: true,
      status: 'completed',
      data: result,
      message: result.researchSummary,
    });
  }

  if (job.status === 'failed') {
    activeJobs.delete(jobKey);
    return sendJobFailure(res, job);
  }

  res.status(202).json({
    success: true,
    status: 'processing',
    message: 'Research is still in progress...',
    jobKey,
    startedAt: job.startedAt,
    elapsedMs: Date.now() - job.startedAt,
  });
});

// ─── CSV Import / Export ──────────────────────────────────────

/**
 * @desc    Import competitor data from CSV file
 * @route   POST /api/competitive-analysis/import-csv
 * @access  Private (competitive_analysis:manage_data)
 */
const importCompetitorCSV = asyncHandler(async (req, res) => {
  if (!req.file) {
    res.status(400);
    throw new Error('No CSV file uploaded. Send a CSV file via multipart/form-data with field name "file".');
  }

  const { city, area } = req.body;
  // Custom column mapping can be sent as JSON string
  let customColumnMap;
  if (req.body.columnMapping) {
    try {
      customColumnMap = JSON.parse(req.body.columnMapping);
    } catch {
      res.status(400);
      throw new Error('"columnMapping" must be valid JSON');
    }
  }

  const result = await importCSV({
    csvData: req.file.buffer,
    organizationId: req.user.organization,
    userId: req.user._id,
    city: city?.trim(),
    area: area?.trim(),
    customColumnMap,
  });

  res.json({
    success: true,
    data: result,
    message: result.summary,
  });
});

/**
 * @desc    Export competitor data as CSV
 * @route   GET /api/competitive-analysis/export-csv
 * @access  Private (competitive_analysis:manage_data)
 */
const exportCompetitorCSV = asyncHandler(async (req, res) => {
  const { city, area, projectType, projectStatus } = req.query;

  const filter = { organization: req.user.organization, isActive: true };
  if (city) filter['location.city'] = new RegExp(city, 'i');
  if (area) filter['location.area'] = new RegExp(area, 'i');
  if (projectType) filter.projectType = projectType;
  if (projectStatus) filter.projectStatus = projectStatus;

  const competitors = await CompetitorProject.find(filter)
    .sort({ 'location.city': 1, 'location.area': 1, projectName: 1 })
    .lean();

  if (competitors.length === 0) {
    res.status(404);
    throw new Error('No competitor data found for the given filters');
  }

  const csv = exportCSV(competitors);

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="competitor_data.csv"');
  res.send(csv);
});

/**
 * @desc    Download blank CSV template for competitor data import
 * @route   GET /api/competitive-analysis/csv-template
 * @access  Private (competitive_analysis:view)
 */
const downloadCSVTemplate = asyncHandler(async (req, res) => {
  const csv = generateCSVTemplate();

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="competitor_import_template.csv"');
  res.send(csv);
});

// ─── Market Intelligence ─────────────────────────────────────

/**
 * @desc    Get aggregated market overview for a locality
 * @route   GET /api/competitive-analysis/market-overview
 * @access  Private (competitive_analysis:view)
 */
const getMarketOverview = asyncHandler(async (req, res) => {
  const { city, area } = req.query;

  if (!city || !area) {
    res.status(400);
    throw new Error('Both "city" and "area" query parameters are required');
  }

  const overview = await fetchMarketOverview(req.user.organization, city, area);

  // Also generate/refresh today's snapshot
  if (overview.totalProjects > 0) {
    await generateSnapshot(req.user.organization, city, area, 'on_demand');
  }

  res.json({ success: true, data: overview });
});

/**
 * @desc    Get historical market trends for a locality
 * @route   GET /api/competitive-analysis/market-trends
 * @access  Private (competitive_analysis:view)
 */
const getMarketTrends = asyncHandler(async (req, res) => {
  const { city, area, months = 6 } = req.query;

  if (!city || !area) {
    res.status(400);
    throw new Error('Both "city" and "area" query parameters are required');
  }

  const trends = await fetchMarketTrends(
    req.user.organization,
    city,
    area,
    parseInt(months)
  );

  res.json({ success: true, data: trends });
});

/**
 * @desc    Get demand-supply gap analysis for a locality
 * @route   GET /api/competitive-analysis/demand-supply
 * @access  Private (competitive_analysis:view)
 */
const getDemandSupply = asyncHandler(async (req, res) => {
  const { city, area } = req.query;

  if (!city || !area) {
    res.status(400);
    throw new Error('Both "city" and "area" query parameters are required');
  }

  const analysis = await fetchDemandSupply(req.user.organization, city, area);

  res.json({ success: true, data: analysis });
});

// ─── AI Analysis & Recommendations ───────────────────────────

const VALID_ANALYSIS_TYPES = [
  'pricing_recommendations', 'revenue_planning', 'absorption_rate',
  'demand_supply_gap', 'launch_timing', 'optimal_unit_mix',
  'marketing_strategy', 'comprehensive',
];

/**
 * @desc    Get or generate AI competitive analysis for a project (async)
 * @route   GET /api/competitive-analysis/analysis/:projectId
 * @access  Private (competitive_analysis:ai_recommendations)
 *
 * Flow:
 *   1. If cached result exists in DB → return immediately (status: 'completed')
 *   2. If background job running → return 202 (status: 'processing')
 *   3. If no cache + no job → start background job, return 202 (status: 'processing')
 *   Frontend should poll this endpoint every 3-5 seconds until status = 'completed'.
 */
const getAnalysis = asyncHandler(async (req, res) => {
  const { type = 'comprehensive' } = req.query;
  const orgId = req.user.organization;
  const projectId = req.params.projectId;
  const jobKey = `analysis_${orgId}_${projectId}_${type}`;

  if (!VALID_ANALYSIS_TYPES.includes(type)) {
    res.status(400);
    throw new Error(
      `Invalid analysis type "${type}". Must be one of: ${VALID_ANALYSIS_TYPES.join(', ')}`
    );
  }

  // ── Step 1: Quick cache check (DB lookup) ──────────────────
  const cached = await CompetitiveAnalysis.findOne({
    organization: orgId,
    'analysisScope.project': projectId,
    analysisType: type,
    isExpired: false,
  });

  if (cached) {
    return res.json({
      success: true,
      status: 'completed',
      data: { ...cached.toObject(), fromCache: true },
      message: 'Returning cached analysis (data unchanged since last generation)',
    });
  }

  // ── Step 2: Check if background job exists ─────────────────
  if (activeJobs.has(jobKey)) {
    const job = activeJobs.get(jobKey);

    if (job.status === 'completed') {
      const result = job.result;
      activeJobs.delete(jobKey);
      return res.json({
        success: true,
        status: 'completed',
        data: result,
        message: `${type} analysis generated successfully`,
      });
    }

    if (job.status === 'failed') {
      activeJobs.delete(jobKey);
      return sendJobFailure(res, job);
    }

    // Still processing
    return res.status(202).json({
      success: true,
      status: 'processing',
      message: `${type} analysis is being generated by AI. Please poll this endpoint.`,
      startedAt: job.startedAt,
      elapsedMs: Date.now() - job.startedAt,
    });
  }

  // ── Step 3: Start background job ───────────────────────────
  const startedAt = Date.now();
  activeJobs.set(jobKey, { startedAt, status: 'processing' });

  generateAnalysis({
    organizationId: orgId,
    projectId,
    analysisType: type,
    userId: req.user._id,
  })
    .then((result) => {
      activeJobs.set(jobKey, { startedAt, status: 'completed', result });
      console.log(`[Competitive AI] Background job completed: ${jobKey}`);
      setTimeout(() => activeJobs.delete(jobKey), 5 * 60 * 1000);
    })
    .catch((err) => {
      activeJobs.set(jobKey, { startedAt, status: 'failed', failure: jobFailureResponse(err) });
      console.error(`[Competitive AI] Background job failed: ${jobKey}:`, err.message);
      setTimeout(() => activeJobs.delete(jobKey), 5 * 60 * 1000);
    });

  res.status(202).json({
    success: true,
    status: 'processing',
    message: `${type} analysis generation started. Poll this endpoint every 3-5 seconds for results.`,
    startedAt,
  });
});

/**
 * @desc    Force re-generate AI analysis (bypass cache, async)
 * @route   POST /api/competitive-analysis/analysis/:projectId/refresh
 * @access  Private (competitive_analysis:ai_recommendations)
 */
const refreshAnalysis = asyncHandler(async (req, res) => {
  const { type = 'comprehensive' } = req.body;
  const orgId = req.user.organization;
  const projectId = req.params.projectId;
  const jobKey = `analysis_${orgId}_${projectId}_${type}`;

  if (!VALID_ANALYSIS_TYPES.includes(type)) {
    res.status(400);
    throw new Error(
      `Invalid analysis type "${type}". Must be one of: ${VALID_ANALYSIS_TYPES.join(', ')}`
    );
  }

  // Clear any existing job for this key (force refresh)
  activeJobs.delete(jobKey);

  const startedAt = Date.now();
  activeJobs.set(jobKey, { startedAt, status: 'processing' });

  generateAnalysis({
    organizationId: orgId,
    projectId,
    analysisType: type,
    userId: req.user._id,
    forceRefresh: true,
  })
    .then((result) => {
      activeJobs.set(jobKey, { startedAt, status: 'completed', result });
      console.log(`[Competitive AI] Refresh job completed: ${jobKey}`);
      setTimeout(() => activeJobs.delete(jobKey), 5 * 60 * 1000);
    })
    .catch((err) => {
      activeJobs.set(jobKey, { startedAt, status: 'failed', failure: jobFailureResponse(err) });
      console.error(`[Competitive AI] Refresh job failed: ${jobKey}:`, err.message);
      setTimeout(() => activeJobs.delete(jobKey), 5 * 60 * 1000);
    });

  res.status(202).json({
    success: true,
    status: 'processing',
    message: `${type} analysis refresh started. Poll GET /api/competitive-analysis/analysis/${projectId}?type=${type} for results.`,
    startedAt,
  });
});


// ─── Competitive Performance Scorecard ───────────────────────

/**
 * @desc    Project-centric competitive performance scorecard (verified data)
 * @route   GET /api/competitive-analysis/scorecard/:projectId
 * @access  Private (competitive_analysis:view)
 */
const getScorecard = asyncHandler(async (req, res) => {
  const orgId = req.user.organization;
  const { projectId } = req.params;

  let scorecard;
  try {
    scorecard = await buildScorecard(orgId, projectId);
  } catch (err) {
    if (err.message && err.message.includes('not found')) {
      res.status(404);
      throw new Error('Project not found');
    }
    throw err;
  }

  res.json({ success: true, data: scorecard });
});

/**
 * @desc    AI verdict + confidence-scored market demand for a project (async)
 * @route   GET /api/competitive-analysis/scorecard/:projectId/analysis
 * @access  Private (competitive_analysis:ai_recommendations)
 *
 * Reuses the activeJobs Map + 202-polling contract. A completed job is left
 * in the Map (not deleted on read) so repeat polls within its lifetime act as
 * a short cost-control cache; the shared stale-job sweeper clears it.
 */
const getScorecardAnalysis = asyncHandler(async (req, res) => {
  const orgId = req.user.organization;
  const { projectId } = req.params;
  const jobKey = `scorecard_${orgId}_${projectId}`;

  if (activeJobs.has(jobKey)) {
    const job = activeJobs.get(jobKey);

    if (job.status === 'completed') {
      return res.json({
        success: true,
        status: 'completed',
        data: job.result,
        message: 'Scorecard analysis ready.',
      });
    }

    if (job.status === 'failed') {
      activeJobs.delete(jobKey);
      return sendJobFailure(res, job);
    }

    return res.status(202).json({
      success: true,
      status: 'processing',
      message: 'Scorecard analysis is being generated. Please poll this endpoint.',
      startedAt: job.startedAt,
      elapsedMs: Date.now() - job.startedAt,
    });
  }

  const startedAt = Date.now();
  activeJobs.set(jobKey, { startedAt, status: 'processing' });

  generateScorecardAnalysis({ organizationId: orgId, projectId })
    .then((result) => {
      activeJobs.set(jobKey, { startedAt, status: 'completed', result });
      console.log(`[Scorecard AI] Background job completed: ${jobKey}`);
      setTimeout(() => activeJobs.delete(jobKey), 5 * 60 * 1000);
    })
    .catch((err) => {
      activeJobs.set(jobKey, { startedAt, status: 'failed', failure: jobFailureResponse(err) });
      console.error(`[Scorecard AI] Background job failed: ${jobKey}:`, err.message);
      setTimeout(() => activeJobs.delete(jobKey), 5 * 60 * 1000);
    });

  res.status(202).json({
    success: true,
    status: 'processing',
    message: 'Scorecard analysis started. Poll this endpoint every 3-5 seconds for results.',
    startedAt,
  });
});

export {
  createCompetitorProject,
  getCompetitorProjects,
  getCompetitorProjectById,
  updateCompetitorProject,
  deleteCompetitorProject,
  getDashboardSummary,
  getProviderConfigs,
  updateProviderConfig,
  triggerProviderSync,
  triggerAIResearch,
  getResearchStatus,
  importCompetitorCSV,
  exportCompetitorCSV,
  downloadCSVTemplate,
  getMarketOverview,
  getMarketTrends,
  getDemandSupply,
  getAnalysis,
  refreshAnalysis,
  getScorecard,
  getScorecardAnalysis,
};
