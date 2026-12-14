// File: controllers/predictiveController.js
// Description: Controller for predictive analytics endpoints
// Version: 1.0 - Complete implementation for PropVantage AI
// Location: controllers/predictiveController.js

import asyncHandler from 'express-async-handler';
import mongoose from 'mongoose';

const toObjectId = (id) => (id instanceof mongoose.Types.ObjectId ? id : new mongoose.Types.ObjectId(String(id)));
import { generateSalesForecast, calculateRevenueProjection, calculateLeadConversionProbabilities } from '../services/predictiveAnalyticsService.js';

/**
 * @desc    Generate sales forecast for organization or specific project
 * @route   GET /api/analytics/predictions/sales-forecast
 * @access  Private (Management roles)
 */
const getSalesForecast = asyncHandler(async (req, res) => {
  const { 
    projectId = null,
    period = '3_months',
    format = 'detailed',
    includeScenarios = 'true',
    includeConfidence = 'true'
  } = req.query;

  try {
    console.log('🔮 Generating sales forecast...', { 
      organizationId: req.user.organization, 
      projectId, 
      period 
    });

    const forecastOptions = {
      organizationId: req.user.organization,
      projectId: projectId || null,
      forecastPeriod: period,
      includeConfidenceInterval: includeConfidence === 'true',
      includeScenarios: includeScenarios === 'true'
    };

    const forecast = await generateSalesForecast(forecastOptions);

    // Format response based on requested format
    let response;
    switch (format) {
      case 'summary':
        response = {
          success: true,
          data: {
            totalForecastedSales: forecast.forecast.totalForecastedSales,
            averageMonthlySales: forecast.forecast.averageMonthlySales,
            confidence: forecast.confidence?.confidence80 || null,
            keyInsights: forecast.insights.slice(0, 3), // Top 3 insights
            dataQuality: forecast.metadata.dataQuality,
            period: period
          },
          message: 'Sales forecast summary generated successfully'
        };
        break;

      case 'chart':
        response = {
          success: true,
          data: {
            chartData: forecast.forecast.monthlyBreakdown.map(month => ({
              month: month.date.toLocaleDateString('en-US', { month: 'short', year: 'numeric' }),
              forecastedSales: month.aiAdjustedSales || month.forecastedSales,
              confidence: month.confidence,
              trendComponent: month.trendComponent,
              pipelineComponent: month.pipelineComponent
            })),
            scenarios: forecast.scenarios,
            totalForecast: forecast.forecast.totalForecastedSales
          },
          message: 'Chart data for sales forecast generated successfully'
        };
        break;

      default: // detailed
        response = {
          success: true,
          data: forecast,
          message: 'Detailed sales forecast generated successfully'
        };
    }

    res.json(response);

  } catch (error) {
    console.error('❌ Sales forecast generation failed:', error);
    res.status(500);
    throw new Error(`Failed to generate sales forecast: ${error.message}`);
  }
});

/**
 * @desc    Generate revenue projection based on sales forecast
 * @route   GET /api/analytics/predictions/revenue-projection
 * @access  Private (Management roles)
 */
const getRevenueProjection = asyncHandler(async (req, res) => {
  const { 
    projectId = null,
    period = '3_months',
    includeBreakdown = 'true'
  } = req.query;

  try {
    console.log('💰 Generating revenue projection...', { 
      organizationId: req.user.organization, 
      projectId, 
      period 
    });

    // Get sales forecast first
    const forecastOptions = {
      organizationId: req.user.organization,
      projectId: projectId || null,
      forecastPeriod: period,
      includeConfidenceInterval: true,
      includeScenarios: true
    };

    const salesForecast = await generateSalesForecast(forecastOptions);

    // Calculate revenue projections based on sales forecast
    const revenueProjection = await calculateRevenueProjection(
      salesForecast, 
      req.user.organization, 
      projectId
    );

    const response = {
      success: true,
      data: {
        totalProjectedRevenue: revenueProjection.totalRevenue,
        monthlyBreakdown: includeBreakdown === 'true' ? revenueProjection.monthlyBreakdown : null,
        scenarios: revenueProjection.scenarios,
        confidence: revenueProjection.confidence,
        assumptions: revenueProjection.assumptions,
        basedOnSalesForecast: {
          totalSales: salesForecast.forecast.totalForecastedSales,
          averagePrice: revenueProjection.averageUnitPrice
        }
      },
      message: 'Revenue projection generated successfully'
    };

    res.json(response);

  } catch (error) {
    console.error('❌ Revenue projection generation failed:', error);
    res.status(500);
    throw new Error(`Failed to generate revenue projection: ${error.message}`);
  }
});

/**
 * @desc    Get lead conversion probability predictions
 * @route   GET /api/analytics/predictions/lead-conversion-probability
 * @access  Private (Sales & Management roles)
 */
const getLeadConversionProbability = asyncHandler(async (req, res) => {
  const { 
    leadId = null,
    scoreThreshold = 70,
    timeframe = '30_days'
  } = req.query;

  try {
    console.log('🎯 Calculating lead conversion probabilities...', { 
      organizationId: req.user.organization, 
      leadId, 
      timeframe 
    });

    const conversionData = await calculateLeadConversionProbabilities(
      req.user.organization,
      leadId,
      scoreThreshold,
      timeframe
    );

    const response = {
      success: true,
      data: conversionData,
      message: leadId ? 
        'Lead conversion probability calculated successfully' : 
        'Lead conversion probabilities calculated for all leads'
    };

    res.json(response);

  } catch (error) {
    console.error('❌ Lead conversion probability calculation failed:', error);
    res.status(500);
    throw new Error(`Failed to calculate lead conversion probability: ${error.message}`);
  }
});

/**
 * @desc    Get inventory turnover predictions
 * @route   GET /api/analytics/predictions/inventory-turnover
 * @access  Private (Management roles)
 */
const getInventoryTurnoverPrediction = asyncHandler(async (req, res) => {
  const { 
    projectId = null,
    period = '6_months',
    unitType = 'all'
  } = req.query;

  if (projectId && !mongoose.isValidObjectId(projectId)) {
    res.status(400);
    throw new Error('Choose a project from the list.');
  }

  try {
    console.log('🏠 Generating inventory turnover prediction...', { 
      organizationId: req.user.organization, 
      projectId, 
      period 
    });

    const turnoverPrediction = await calculateInventoryTurnover(
      req.user.organization,
      projectId,
      period,
      unitType
    );

    const response = {
      success: true,
      data: turnoverPrediction,
      message: 'Inventory turnover prediction generated successfully'
    };

    res.json(response);

  } catch (error) {
    console.error('❌ Inventory turnover prediction failed:', error);
    res.status(500);
    throw new Error(`Failed to predict inventory turnover: ${error.message}`);
  }
});

// ================================
// HELPER FUNCTIONS
// ================================

/**
 * The $match for counting a project's units. Aggregate pipelines are not cast
 * by Mongoose, so ids must be ObjectIds here — with the project id as text the
 * match found no units and every count was 0. Pure.
 */
export const inventoryMatchQuery = (organizationId, projectId, unitType = 'all') => {
  const matchQuery = { organization: toObjectId(organizationId) };
  if (projectId) {
    matchQuery.project = toObjectId(projectId);
  }
  if (unitType && unitType !== 'all') {
    matchQuery.type = unitType;
  }
  return matchQuery;
};

/**
 * Calculate inventory turnover prediction
 */
const calculateInventoryTurnover = async (organizationId, projectId, period, unitType) => {
  try {
    // Import models
    const { default: Unit } = await import('../models/unitModel.js');
    const { default: Sale } = await import('../models/salesModel.js');

    const matchQuery = inventoryMatchQuery(organizationId, projectId, unitType);

    // Get current inventory
    const inventoryData = await Unit.aggregate([
      { $match: matchQuery },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          types: { $addToSet: '$type' }
        }
      }
    ]);

    // Real run-rate: the last 12 CALENDAR months (months without a booking count as zero), this
    // project only, cancelled and undated bookings left out — the same basis the sales forecast uses.
    const { getHistoricalSalesData, initializePredictiveModels } = await import('../services/predictiveAnalyticsService.js');
    await initializePredictiveModels();
    const history = await getHistoricalSalesData(organizationId, projectId);
    const availableUnits = inventoryData.find(item => item._id === 'available')?.count || 0;
    const averageMonthlySales = history.averageMonthlySales || 0;

    const months = period === '3_months' ? 3 : period === '6_months' ? 6 : 12;
    const projectedSales = averageMonthlySales * months;
    const turnoverRate = availableUnits > 0 ? (projectedSales / availableUnits) * 100 : 0;

    return {
      currentInventory: {
        available: availableUnits,
        sold: inventoryData.find(item => item._id === 'sold')?.count || 0,
        booked: inventoryData.find(item => item._id === 'booked')?.count || 0,
        blocked: inventoryData.find(item => item._id === 'blocked')?.count || 0,
        total: inventoryData.reduce((sum, item) => sum + item.count, 0)
      },
      turnoverPrediction: {
        period: period,
        projectedSales: Math.round(projectedSales),
        turnoverRate: Math.round(turnoverRate * 100) / 100,
        averageMonthlySales: Math.round(averageMonthlySales * 10) / 10,
        monthsToSellOut: availableUnits > 0 && averageMonthlySales > 0 ? 
          Math.round((availableUnits / averageMonthlySales) * 10) / 10 : null
      },
      insights: generateInventoryInsights(availableUnits, averageMonthlySales, turnoverRate)
    };

  } catch (error) {
    console.error('🏠 Inventory turnover calculation failed:', error);
    throw error;
  }
};

// ================================
// UTILITY FUNCTIONS
// ================================

const generateInventoryInsights = (availableUnits, averageMonthlySales, turnoverRate) => {
  const insights = [];
  
  if (turnoverRate > 50) {
    insights.push({
      type: 'positive',
      message: 'High turnover rate indicates strong demand',
      action: 'Consider premium pricing strategies'
    });
  } else if (turnoverRate < 20) {
    insights.push({
      type: 'warning',
      message: 'Low turnover rate may indicate oversupply',
      action: 'Review pricing and marketing strategies'
    });
  }
  
  const monthsToSellOut = averageMonthlySales > 0 ? availableUnits / averageMonthlySales : Infinity;
  if (availableUnits > 0 && monthsToSellOut < 6) {
    insights.push({
      type: 'alert',
      message: 'Inventory may run out soon',
      action: 'Plan for next phase or adjust sales pace'
    });
  }
  
  return insights;
};

// ================================
// EXPORTS
// ================================

export {
  getSalesForecast,
  getRevenueProjection,
  getLeadConversionProbability,
  getInventoryTurnoverPrediction
};