// File: models/leadModel.js
// Description: Complete Lead Model - FIXED export and compatible with existing structure
// Version: 1.5 - Working model with proper exports and all required fields
// Location: models/leadModel.js

import mongoose from 'mongoose';
import encryptionPlugin from '../utils/encryptionPlugin.js';
import { derivePriorityFromTimeline } from '../utils/leadPriority.js';
import { leadNeedsScoreRecalculation } from '../utils/leadScoreFreshness.js';

const leadSchema = new mongoose.Schema(
  {
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      ref: 'Organization',
    },
    project: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      ref: 'Project',
    },
    assignedTo: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User', // Sales Executive or Manager
    },
    // SP4: when this Lead was created by a CP pushing a Prospect, this links
    // back to that source Prospect (in the CP's organization). Null for any
    // lead created directly by the developer.
    sourceProspect: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Prospect',
      default: null,
      index: { sparse: true },
    },
    // SP4: when a CP proposes a status change on a pushed lead, the proposal
    // lives here until the developer accepts/rejects via
    // PATCH /api/leads/:id/proposal. Null when no pending proposal.
    proposedStatusChange: {
      status: {
        type: String,
        enum: [
          'pending', 'New', 'Qualified', 'Site Visit Completed',
          'Negotiating', 'Booked', 'Lost', 'Revived',
        ],
      },
      proposedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      proposedAt: { type: Date },
      note: { type: String, trim: true },
    },
    firstName: {
      type: String,
      required: [true, 'Please add a first name'],
      trim: true,
    },
    lastName: {
      type: String,
      trim: true,
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
    },
    phone: {
      type: String,
      // Optional at the schema level: historical / imported clients (e.g. a meeting
      // register) often have no number. The create-lead API still requires it.
      trim: true,
    },
    alternatePhone: { type: String, trim: true },
    address: { type: String, trim: true },

    // Buyer profile & KYC — all optional. PAN is field-level encrypted; Aadhaar is
    // never stored in full (masked last four only).
    profile: {
      company: { type: String, trim: true },          // employer / business / designation
      category: { type: String, trim: true },         // Corporate / Professional / Business …
      dateOfBirth: { type: Date },
      anniversaryDate: { type: Date },
    },
    kyc: {
      pan: { type: String, trim: true },              // encrypted at rest
      aadhaarLast4: { type: String, trim: true },
      status: { type: String, trim: true },           // e.g. 'complete' / 'pending'
    },
    coApplicants: [
      {
        _id: false,
        name: { type: String, trim: true },
        relation: { type: String, trim: true },
        dateOfBirth: { type: Date },
        phone: { type: String, trim: true },
        email: { type: String, trim: true, lowercase: true },
        address: { type: String, trim: true },
        pan: { type: String, trim: true },            // encrypted at rest
        aadhaarLast4: { type: String, trim: true },
      },
    ],
    // Units this client is interested in / waitlisted on (free-form, from stacking sheets).
    unitInterest: [{ _id: false, unit: { type: mongoose.Schema.Types.ObjectId, ref: 'Unit' }, note: { type: String, trim: true } }],
    lostReason: { type: String, trim: true },

    // Set by the data importer: stable key used to guarantee insert-only, no-duplicate loads.
    importKey: { type: String, trim: true },
    importBatch: { type: mongoose.Schema.Types.ObjectId, ref: 'ImportBatch' },
    source: {
      type: String,
      enum: [
        'Channel Partner',
        'Management',
        'Direct',
        'Referral',
        'Marketing',
        'Cold Calling',
      ],
      default: 'Direct',
    },
    // 2026-06 refactor: extra detail captured behind the single "Add source
    // details" toggle. CP details still live in channelPartnerAttribution.
    sourceDetail: {
      text: { type: String, trim: true, default: '' },
      management: {
        contactName: { type: String, trim: true, default: '' },
        note: { type: String, trim: true, default: '' },
      },
    },
    status: {
      type: String,
      enum: [
        // 'pending' = CP-pushed intake queue (services/prospectService).
        // 2026-06 refactor: removed Contacted / Site Visit Scheduled /
        // Unqualified; added Revived. Internal terminal value stays 'Booked'
        // (UI labels it "Booking").
        'pending',
        'New',
        'Qualified',
        'Site Visit Completed',
        'Negotiating',
        'Booked',
        'Lost',
        'Revived',
      ],
      default: 'New',
    },

    // 2026-05-25 — timestamp of the last `status` change. Maintained by the
    // pre-save hook below. Used by the dev-side Leads list to surface aging
    // for stuck stages — especially "Site Visit Completed" leads that have
    // not yet moved on to Negotiating, and "Negotiating" leads that have
    // haven't moved on to Negotiating/Booked. Defaults to createdAt so
    // existing rows render a sensible number on first read.
    statusChangedAt: {
      type: Date,
      default: Date.now,
    },

    // 2026-06 refactor: append-only status history. Powers the "Lost → Revived"
    // report and a future status audit trail (previously changes were only
    // logged as Interactions).
    statusHistory: [
      {
        status: { type: String },
        changedAt: { type: Date, default: Date.now },
        changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        note: { type: String, trim: true },
      },
    ],
    // Number of times this lead has entered 'Revived'.
    revivedCount: { type: Number, default: 0 },

    // ====================================================================
    // EXISTING SCORING FIELDS - MAINTAINING CURRENT STRUCTURE
    // ====================================================================
    
    // Current AI scoring system
    score: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
    
    // Score grade for quick visual reference
    scoreGrade: {
      type: String,
      enum: ['A+', 'A', 'B+', 'B', 'C+', 'C', 'D'],
      default: 'D',
    },
    
    // Detailed breakdown of score components
    scoreBreakdown: {
      budgetAlignment: {
        rawScore: { type: Number, default: 0 },
        weightedScore: { type: Number, default: 0 },
        reasoning: { type: String, default: '' },
        budgetRange: { type: String, default: '' },
        avgUnitPrice: { type: String, default: '' },
        // NEW ENHANCED fields (safe to add)
        alignmentPercentage: { type: Number, default: 0 },
        deviation: { type: Number, default: 0 }
      },
      engagementLevel: {
        rawScore: { type: Number, default: 0 },
        weightedScore: { type: Number, default: 0 },
        reasoning: { type: String, default: '' },
        interactionCount: { type: Number, default: 0 },
        // NEW ENHANCED fields (safe to add)
        recencyBonus: { type: Number, default: 0 },
        lastInteractionDate: { type: Date, default: null },
        daysSinceLastInteraction: { type: Number, default: null }
      },
      timelineUrgency: {
        rawScore: { type: Number, default: 0 },
        weightedScore: { type: Number, default: 0 },
        reasoning: { type: String, default: '' },
        timeline: { type: String, default: '' }
      },
      sourceQuality: {
        rawScore: { type: Number, default: 0 },
        weightedScore: { type: Number, default: 0 },
        reasoning: { type: String, default: '' },
        source: { type: String, default: '' }
      },
      recencyFactor: {
        rawScore: { type: Number, default: 0 },
        weightedScore: { type: Number, default: 0 },
        reasoning: { type: String, default: '' },
        ageInDays: { type: Number, default: 0 },
        // NEW ENHANCED field (safe to add)
        createdDate: { type: Date, default: null }
      }
    },
    
    // Timestamp of last score calculation
    lastScoreUpdate: {
      type: Date,
      default: Date.now,
    },
    
    // ====================================================================
    // NEW ENHANCED FIELDS - ADDING GRADUALLY FOR COMPATIBILITY
    // ====================================================================
    
    // NEW: Priority level based on score (safe to add with default)
    priority: {
      type: String,
      // 2026-06 refactor: timeline-derived (see updatePriority). 'Critical'
      // removed — 4 levels only.
      enum: ['High', 'Medium', 'Low', 'Very Low'],
      default: 'Very Low',
      index: true
    },
    
    // NEW: Confidence level in the calculated score (safe to add with default)
    confidence: {
      type: Number,
      default: 60,
      min: 0,
      max: 100
    },
    
    // ====================================================================
    // EXISTING LEAD FIELDS - MAINTAINING COMPATIBILITY
    // ====================================================================
    
    // Budget information
    budget: {
      min: { type: Number },
      max: { type: Number },
      // Budget validation status
      isValidated: { type: Boolean, default: false },
      // Budget source
      budgetSource: {
        type: String,
        // 2026-06 refactor: two values only.
        enum: ['self_funded', 'bank_loan'],
        default: 'self_funded'
      },
      // NEW ENHANCED fields (safe to add)
      currency: { type: String, default: 'INR' },
      lastUpdated: { type: Date, default: Date.now },
      updatedBy: { 
        type: mongoose.Schema.Types.ObjectId, 
        ref: 'User',
        default: null 
      }
    },
    
    // Requirements and preferences
    requirements: {
      timeline: {
        type: String,
        enum: [
          'immediate',
          '1-3_months', 
          '3-6_months', 
          '6-12_months', 
          '12+_months'
        ]
      },
      unitType: { type: String }, // e.g., '2BHK', '3BHK'
      floor: {
        preference: {
          type: String,
          enum: ['low', 'medium', 'high', 'any'],
          default: 'any'
        }
        // `specific` floor number removed in 2026-06 refactor — floor is
        // category-only (Any / Lower / Mid / Higher); numbering differs per project.
      },
      facing: {
        type: String,
        enum: ['North', 'South', 'East', 'West', 'North-East', 'North-West', 'South-East', 'South-West', 'Any'],
        default: 'Any'
      },
      // NEW ENHANCED fields (safe to add)
      amenities: [{ type: String }], // Preferred amenities
      specialRequirements: { type: String } // Any special requirements
    },
    
    // Set when the buyer asks not to be called (via the AI voice agent or manually).
    doNotCall: { type: Boolean, default: false },

    // Qualification status
    qualificationStatus: {
      type: String,
      enum: ['Not Qualified', 'In Progress', 'Qualified', 'Pre-Approved'],
      default: 'Not Qualified'
    },
    
    // Lead engagement metrics
    engagementMetrics: {
      totalInteractions: { type: Number, default: 0 },
      lastInteractionDate: { type: Date },
      lastInteractionType: { type: String },
      responseRate: { type: Number, default: 0, min: 0, max: 100 },
      // NEW ENHANCED fields (safe to add)
      averageResponseTime: { type: Number, default: 0 }, // in hours
      preferredContactMethod: { 
        type: String, 
        enum: ['phone', 'email', 'whatsapp', 'in_person'],
        default: 'phone' 
      },
      lastResponseTime: { type: Number, default: 0 } // hours to respond
    },
    
    // Follow-up scheduling
    followUpSchedule: {
      nextFollowUpDate: { type: Date },
      followUpType: {
        type: String,
        // 2026-06 refactor: UI uses call/email/meeting/text; legacy site_visit/
        // whatsapp kept valid so un-migrated embedded docs still save.
        enum: ['call', 'email', 'meeting', 'text', 'whatsapp', 'site_visit'],
        default: 'call',
        // Normalise common UI casing/spacing variants — "Call" → "call",
        // "Site Visit" → "site_visit", "WhatsApp" → "whatsapp" — so the
        // frontend can send human-readable values without 400ing the API.
        set: (v) => {
          if (typeof v !== 'string') return v;
          return v.trim().toLowerCase().replace(/\s+/g, '_');
        },
      },
      notes: { type: String },
      // NEW ENHANCED fields (safe to add)
      isOverdue: { type: Boolean, default: false },
      overdueBy: { type: Number, default: 0 }, // days overdue
      remindersSent: { type: Number, default: 0 }
    },
    
    // Lead notes and comments
    notes: { type: String },
    
    // NEW ENHANCED: Structured activity tracking (safe to add)
    activitySummary: {
      callsCount: { type: Number, default: 0 },
      emailsCount: { type: Number, default: 0 },
      meetingsCount: { type: Number, default: 0 },
      siteVisitsCount: { type: Number, default: 0 },
      lastCallDate: { type: Date },
      lastEmailDate: { type: Date },
      lastMeetingDate: { type: Date },
      lastSiteVisitDate: { type: Date }
    },
    
    // NEW: Campaign and marketing attribution (safe to add)
    attribution: {
      campaign: { type: String },
      medium: { type: String },
      source: { type: String },
      content: { type: String },
      term: { type: String },
      firstTouchpoint: { type: String },
      lastTouchpoint: { type: String },
      touchpointCount: { type: Number, default: 1 }
    },

    // AI lead enrichment — background research from public web sources
    enrichment: {
      // User-supplied research source URLs (from the create form / re-run dialog)
      sources: {
        linkedinUrl: { type: String, trim: true, default: '' },
        companyWebsite: { type: String, trim: true, default: '' },
        articleUrls: [{ type: String, trim: true }],
      },
      // Background job lifecycle — drives the lead detail UI
      status: {
        type: String,
        enum: ['idle', 'pending', 'researching', 'completed', 'failed'],
        default: 'idle',
      },
      // AI output
      summary: { type: String, default: '' },
      signals: [
        {
          label: { type: String },
          category: {
            type: String,
            enum: ['seniority', 'industry', 'employer_scale', 'wealth', 'other'],
          },
        },
      ],
      sourcesUsed: [{ url: String, label: String }],
      error: { type: String, default: '' },
      researchedAt: { type: Date, default: null },
      researchedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
      },
    },

    // Channel partner attribution — which CP(s) sourced this lead
    channelPartnerAttribution: {
      viaChannelPartner: { type: Boolean, default: false },
      partners: [
        {
          channelPartner: { type: mongoose.Schema.Types.ObjectId, ref: 'ChannelPartner' },
          agent: { type: mongoose.Schema.Types.ObjectId, ref: 'ChannelPartnerAgent', default: null },
          // SP4: the CP-side User who originated the lead. Used by
          // partnerAccessScope to narrow CP Agents to their own attribution.
          // Coexists with the legacy `agent` (ChannelPartnerAgent ref) for
          // backward compatibility with pre-SP4 records.
          agentUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
          sharePct: { type: Number, default: 0, min: 0, max: 100 },
        },
      ],
      status: {
        type: String,
        enum: ['tagged', 'pending', 'approved', 'rejected'],
        default: 'tagged',
      },
      taggedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      taggedAt: { type: Date, default: null },
      history: [
        {
          at: { type: Date, default: Date.now },
          by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
          action: { type: String },
          note: { type: String },
          // Set when a lead edit changed the channel partner details: how
          // things stood just before, so the earlier attribution is not lost.
          previousViaChannelPartner: { type: Boolean },
          previousPartners: {
            type: [
              {
                _id: false,
                channelPartner: { type: mongoose.Schema.Types.ObjectId, ref: 'ChannelPartner' },
                agent: { type: mongoose.Schema.Types.ObjectId, ref: 'ChannelPartnerAgent', default: null },
                agentUser: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
                sharePct: { type: Number, default: 0 },
              },
            ],
            default: undefined,
          },
        },
      ],
    }
  },
  {
    timestamps: true, // Automatically adds createdAt and updatedAt fields
  }
);

// ====================================================================
// INDEXES — real schema.index() calls (the previous `indexes:[]` block
// inside schema options was inert; Mongoose only honors .index()).
// ====================================================================
leadSchema.index({ score: -1 });                              // Descending score for leaderboards
leadSchema.index({ priority: 1, score: -1 });                 // Priority + score composite
leadSchema.index({ organization: 1, assignedTo: 1 });         // Organization + assignedTo composite
leadSchema.index({ organization: 1, status: 1 });             // Organization + status composite
leadSchema.index({ lastScoreUpdate: -1 });                    // Recent score updates
leadSchema.index({ 'followUpSchedule.nextFollowUpDate': 1 }); // Follow-up scheduling
leadSchema.index({ createdAt: -1 });                          // Recent leads

// ====================================================================
// VIRTUAL FIELDS - COMPUTED PROPERTIES
// ====================================================================

// Virtual for full name
leadSchema.virtual('fullName').get(function() {
  return `${this.firstName} ${this.lastName || ''}`.trim();
});

// Score band as High/Medium/Low/Very Low (2026-06 refactor — no more
// Hot/Warm/Cold "temperature"). The primary signal on UI surfaces is the
// timeline-derived `priority`; this remains for any score-band consumer.
leadSchema.virtual('scoreStatus').get(function() {
  if (this.score >= 75) return 'High';
  if (this.score >= 50) return 'Medium';
  if (this.score >= 30) return 'Low';
  return 'Very Low';
});

// NEW: Virtual for follow-up urgency
leadSchema.virtual('followUpUrgency').get(function() {
  if (!this.followUpSchedule?.nextFollowUpDate) return 'Not Scheduled';
  
  const now = new Date();
  const followUpDate = new Date(this.followUpSchedule.nextFollowUpDate);
  const hoursDiff = (followUpDate - now) / (1000 * 60 * 60);
  
  if (hoursDiff < 0) return 'Overdue';
  if (hoursDiff < 24) return 'Today';
  if (hoursDiff < 72) return 'This Week';
  return 'Future';
});

// NEW: Virtual for engagement level
leadSchema.virtual('engagementLevel').get(function() {
  const interactions = this.engagementMetrics?.totalInteractions || 0;
  const daysSinceLastInteraction = this.scoreBreakdown?.engagementLevel?.daysSinceLastInteraction;
  
  if (interactions === 0) return 'No Engagement';
  if (daysSinceLastInteraction && daysSinceLastInteraction > 30) return 'Cold';
  if (interactions >= 8) return 'Very High';
  if (interactions >= 5) return 'High';
  if (interactions >= 3) return 'Medium';
  return 'Low';
});

// ====================================================================
// INSTANCE METHODS - UTILITY FUNCTIONS
// ====================================================================

// 2026-06 refactor: priority is derived from the occupancy timeline, not the
// score. Called by the pre-save hook so every .save() keeps priority in sync.
leadSchema.methods.updatePriority = function() {
  this.priority = derivePriorityFromTimeline(this.requirements?.timeline);
};

// Does the score need working out again? (GET /api/leads/:id/score reports it.)
leadSchema.methods.needsScoreRecalculation = function(now = new Date()) {
  return leadNeedsScoreRecalculation(this, now);
};

// NEW: Get score trend (requires score history - future implementation)
leadSchema.methods.getScoreTrend = function() {
  // For now, return a simple trend based on recent score updates
  // This would be enhanced when we add score history
  const hoursAgo = this.lastScoreUpdate ? (new Date() - this.lastScoreUpdate) / (1000 * 60 * 60) : 999;
  
  if (hoursAgo < 24 && this.score >= 70) return 'improving';
  if (hoursAgo < 24 && this.score < 40) return 'declining';
  return 'stable';
};

// NEW: Check if follow-up is overdue
leadSchema.methods.updateFollowUpStatus = function() {
  if (this.followUpSchedule?.nextFollowUpDate) {
    const now = new Date();
    const followUpDate = new Date(this.followUpSchedule.nextFollowUpDate);
    const isOverdue = followUpDate < now;
    const overdueDays = isOverdue ? Math.floor((now - followUpDate) / (1000 * 60 * 60 * 24)) : 0;
    
    this.followUpSchedule.isOverdue = isOverdue;
    this.followUpSchedule.overdueBy = overdueDays;
  }
};

// NEW: Update activity summary
leadSchema.methods.updateActivitySummary = function(activityType) {
  const now = new Date();
  
  switch (activityType) {
    case 'call':
      this.activitySummary.callsCount += 1;
      this.activitySummary.lastCallDate = now;
      break;
    case 'email':
      this.activitySummary.emailsCount += 1;
      this.activitySummary.lastEmailDate = now;
      break;
    case 'meeting':
      this.activitySummary.meetingsCount += 1;
      this.activitySummary.lastMeetingDate = now;
      break;
    case 'site_visit':
      this.activitySummary.siteVisitsCount += 1;
      this.activitySummary.lastSiteVisitDate = now;
      break;
  }
  
  // Update engagement metrics
  this.engagementMetrics.totalInteractions += 1;
  this.engagementMetrics.lastInteractionDate = now;
  this.engagementMetrics.lastInteractionType = activityType;
};

// ====================================================================
// STATIC METHODS - MODEL-LEVEL UTILITIES
// ====================================================================

// Get leads needing attention (existing functionality enhanced)
leadSchema.statics.getLeadsNeedingAttention = function(organizationId) {
  const threeDaysAgo = new Date();
  threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);
  
  return this.find({
    organization: organizationId,
    status: { $nin: ['Booked', 'Lost'] },
    $or: [
      { 'engagementMetrics.lastInteractionDate': { $lt: threeDaysAgo } },
      { 'followUpSchedule.nextFollowUpDate': { $lt: new Date() } },
      { score: { $lt: 40 } }
    ]
  })
  .sort({ score: -1, 'engagementMetrics.lastInteractionDate': 1 })
  .populate('assignedTo', 'firstName lastName')
  .populate('project', 'name');
};

// NEW: Get leads by priority
leadSchema.statics.getLeadsByPriority = function(organizationId, priority) {
  return this.find({ 
    organization: organizationId, 
    priority,
    status: { $nin: ['Booked', 'Lost'] }
  })
  .populate('assignedTo', 'firstName lastName')
  .populate('project', 'name')
  .sort({ score: -1, lastScoreUpdate: -1 });
};

// NEW: Get overdue follow-ups
leadSchema.statics.getOverdueFollowUps = function(organizationId) {
  const now = new Date();
  return this.find({
    organization: organizationId,
    'followUpSchedule.nextFollowUpDate': { $lt: now },
    status: { $nin: ['Booked', 'Lost'] }
  })
  .populate('assignedTo', 'firstName lastName')
  .sort({ 'followUpSchedule.nextFollowUpDate': 1 });
};

// ====================================================================
// MIDDLEWARE - AUTOMATIC PROCESSING
// ====================================================================

// Pre-save middleware to update priority and follow-up status
leadSchema.pre('save', function(next) {
  // 2026-05-25 — keep statusChangedAt in sync with status mutations so the
  // dev-side Leads list can show "stuck for N days" aging for Site Visit
  // Completed / Negotiating (and any other stage we want later).
  // isNew handles initial creation; isModified('status') catches updates.
  if (this.isNew && !this.statusChangedAt) {
    this.statusChangedAt = new Date();
  } else if (!this.isNew && this.isModified('status')) {
    this.statusChangedAt = new Date();
  }

  // Update priority from requirements.timeline (see updatePriority / leadPriority.js)
  this.updatePriority();

  // Update follow-up status if needed
  this.updateFollowUpStatus();

  // Update qualification status based on score and other factors
  if (this.score >= 80 && this.budget?.min && this.requirements?.timeline) {
    this.qualificationStatus = 'Pre-Approved';
  } else if (this.score >= 70) {
    this.qualificationStatus = 'Qualified';
  } else if (this.score >= 50) {
    this.qualificationStatus = 'In Progress';
  } else {
    this.qualificationStatus = 'Not Qualified';
  }

  next();
});

// Post-save middleware for logging
leadSchema.post('save', function(doc) {
  if (doc.isModified('score')) {
    console.log(`✅ Lead ${doc._id} saved with score: ${doc.score} (${doc.scoreGrade}, ${doc.priority})`);
  }
});

// ====================================================================
// CREATE AND EXPORT MODEL
// ====================================================================


leadSchema.index({ organization: 1, importKey: 1 }, { unique: true, partialFilterExpression: { importKey: { $type: 'string' } } });
leadSchema.plugin(encryptionPlugin, { fields: ['kyc.pan', 'coApplicants[].pan'] });

const Lead = mongoose.model('Lead', leadSchema);

export default Lead;