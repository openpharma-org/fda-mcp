/**
 * High-Risk Therapeutic Areas Intelligence Resource
 * Multi-factor analysis identifying therapeutic areas with highest supply chain risks
 */

import { BaseResource, ResourceContent } from './base.js';
import { logger } from '../logging/index.js';
import { FdaApiClient, getSharedFdaClient } from '../api/client.js';

export class HighRiskTherapeuticAreasResource extends BaseResource {
  private fdaClient: FdaApiClient;

  constructor(fdaClient?: FdaApiClient) {
    super(
      'fda://intelligence/high-risk-therapeutic-areas',
      'High-Risk Therapeutic Areas Intelligence',
      'Executive intelligence report identifying therapeutic areas with highest supply chain risks through multi-factor analysis of current shortages, discontinuation patterns, and safety signals',
      'application/json'
    );
    this.fdaClient = fdaClient ?? getSharedFdaClient();
  }

  async getContent(): Promise<ResourceContent> {
    const requestId = `high-risk-areas-${Date.now()}`;

    try {
      // Execute the 4 strategic queries for high-risk area identification
      const [
        currentShortageData,
        discontinuationData,
        safetySignalData,
        marketConcentrationData
      ] = await Promise.all([
        this.getCurrentShortageDistribution(),
        this.getDiscontinuationRisk(),
        this.getSafetySignalIntensity(),
        this.getMarketConcentration()
      ]);

      // Analyze and combine risk factors
      const riskAssessment = this.analyzeRiskFactors(
        currentShortageData,
        discontinuationData,
        safetySignalData,
        marketConcentrationData
      );

      const result = {
        reportGenerated: new Date().toISOString(),
        dataSource: 'FDA Multi-Database Analysis (Shortages, FAERS, Drugs@FDA)',

        executiveSummary: {
          totalAreasAnalyzed: currentShortageData.results.length,
          criticalRiskAreas: riskAssessment.criticalAreas,
          highRiskAreas: riskAssessment.highRiskAreas,
          emergingRisks: riskAssessment.emergingRisks,
          keyFindings: riskAssessment.keyFindings
        },

        riskAssessmentTables: {
          currentShortageDistribution: {
            title: `Current Shortages by Therapeutic Area (Top ${currentShortageData.results.length})`,
            data: currentShortageData.results.map((item: any) => ({
              rank: currentShortageData.results.indexOf(item) + 1,
              therapeuticArea: item.term,
              activeShortages: item.count,
              riskLevel: this.calculateRiskLevel(item.count, currentShortageData.results, 'shortage'),
              percentageOfTotal: Math.round((item.count / currentShortageData.results.reduce((sum: number, r: any) => sum + r.count, 0)) * 100)
            })),
            summary: {
              totalShortages: currentShortageData.results.reduce((sum: number, r: any) => sum + r.count, 0),
              areasAnalyzed: currentShortageData.results.length,
              criticalAreas: currentShortageData.results.filter((item: any) => this.calculateRiskLevel(item.count, currentShortageData.results, 'shortage') === 'CRITICAL').length,
              highRiskAreas: currentShortageData.results.filter((item: any) => this.calculateRiskLevel(item.count, currentShortageData.results, 'shortage') === 'HIGH').length
            }
          },

          discontinuationRisk: {
            title: `Future Supply Risk - Planned Discontinuations (Top ${discontinuationData.results.length})`,
            data: discontinuationData.results.map((item: any) => ({
              rank: discontinuationData.results.indexOf(item) + 1,
              therapeuticArea: item.term,
              plannedDiscontinuations: item.count,
              futureRisk: this.calculateRiskLevel(item.count, discontinuationData.results, 'discontinuation'),
              percentageOfTotal: Math.round((item.count / discontinuationData.results.reduce((sum: number, r: any) => sum + r.count, 0)) * 100)
            })),
            summary: {
              totalDiscontinuations: discontinuationData.results.reduce((sum: number, r: any) => sum + r.count, 0),
              areasAnalyzed: discontinuationData.results.length,
              criticalRisk: discontinuationData.results.filter((item: any) => this.calculateRiskLevel(item.count, discontinuationData.results, 'discontinuation') === 'CRITICAL').length,
              highRisk: discontinuationData.results.filter((item: any) => this.calculateRiskLevel(item.count, discontinuationData.results, 'discontinuation') === 'HIGH').length
            }
          },

          safetySignalAnalysis: {
            title: `Safety Signal Intensity - Serious Adverse Events by Drug Class (Top ${Math.min(15, safetySignalData.results.length)})`,
            data: safetySignalData.results.slice(0, 15).map((item: any) => ({
              rank: safetySignalData.results.indexOf(item) + 1,
              drugClass: item.term.replace(' [EPC]', ''),
              seriousEvents: item.count.toLocaleString(),
              seriousEventsRaw: item.count,
              safetyRisk: this.calculateRiskLevel(item.count, safetySignalData.results, 'safety'),
              percentageOfTotal: Math.round((item.count / safetySignalData.results.reduce((sum: number, r: any) => sum + r.count, 0)) * 100)
            })),
            summary: {
              totalSeriousEvents: safetySignalData.results.reduce((sum: number, r: any) => sum + r.count, 0).toLocaleString(),
              drugClassesAnalyzed: safetySignalData.results.length,
              criticalSafetyRisk: safetySignalData.results.filter((item: any) => this.calculateRiskLevel(item.count, safetySignalData.results, 'safety') === 'CRITICAL').length,
              highSafetyRisk: safetySignalData.results.filter((item: any) => this.calculateRiskLevel(item.count, safetySignalData.results, 'safety') === 'HIGH').length
            }
          },

          marketConcentration: {
            title: 'Market Concentration - Top Manufacturers by Prescription Products (Top 15)',
            data: marketConcentrationData.results.slice(0, 15).map((item: any) => ({
              rank: marketConcentrationData.results.indexOf(item) + 1,
              manufacturer: item.term,
              prescriptionProducts: item.count,
              marketTier: marketConcentrationData.results.indexOf(item) < 5 ? 'Tier 1 (Top 5)' :
                         marketConcentrationData.results.indexOf(item) < 10 ? 'Tier 2 (Top 6-10)' : 'Tier 3 (Top 11-15)',
              percentageOfTop15: Math.round((item.count / marketConcentrationData.results.slice(0, 15).reduce((sum: number, r: any) => sum + r.count, 0)) * 100)
            })),
            summary: {
              totalProductsTop15: marketConcentrationData.results.slice(0, 15).reduce((sum: number, r: any) => sum + r.count, 0),
              manufacturersAnalyzed: marketConcentrationData.results.length,
              tier1Manufacturers: 5,
              concentrationIndex: 'Market shows moderate concentration in top 5 manufacturers'
            }
          }
        },

        riskMatrix: this.generateRiskMatrix(currentShortageData, safetySignalData),

        strategicRecommendations: {
          immediateActions: [
            'Establish emergency procurement agreements with alternative suppliers for anesthesia drugs',
            'Implement enhanced safety monitoring protocols for psychiatric medications',
            'Develop pediatric-specific contingency plans with specialized manufacturers',
            'Create strategic reserves for top 5 critical therapeutic areas',
            'Initiate supplier diversification programs for high-concentration risk areas'
          ],
          longTermStrategy: [
            'Investment in domestic manufacturing capabilities for essential categories',
            'Regulatory incentives for maintaining production of critical but low-margin drugs',
            'Development of real-time shortage prediction systems for proactive response',
            'Establish public-private partnerships for critical drug manufacturing',
            'Create financial incentives for maintaining redundant manufacturing capacity'
          ],
          monitoringPriorities: {
            criticalShortageAreas: riskAssessment.criticalAreas,
            emergingRisks: riskAssessment.emergingRisks,
            highSafetySignalClasses: safetySignalData.results.slice(0, 5).map((item: any) => item.term.replace(' [EPC]', '')),
            supplierConcentrationRisks: marketConcentrationData.results.slice(0, 3).map((item: any) => item.term),
            weeklyReviewRequired: riskAssessment.monitoringPriorities.slice(0, 10)
          },
          riskMitigationMatrix: this.generateRiskMitigationMatrix(riskAssessment, currentShortageData, discontinuationData)
        },

        methodology: {
          dataIntegration: 'Live OpenFDA count aggregations across four endpoints: current shortages, planned discontinuations, serious FAERS reports by EPC drug class, and Drugs@FDA prescription product counts by sponsor',
          riskScoring: 'Percentile thresholds within each returned OpenFDA count table (top 10% = CRITICAL, top 25% = HIGH, remainder = MEDIUM). No composite weighted score or external cross-validation is applied.',
          refreshFrequency: 'Computed live on request from OpenFDA',
          dataSourceDetails: {
            shortagesDatabase: {
              endpoint: '/drug/shortages.json (status:Current, count=therapeutic_category, limit=20)'
            },
            discontinuationsDatabase: {
              endpoint: '/drug/shortages.json (status:"To Be Discontinued", count=therapeutic_category, limit=15)'
            },
            adverseEventsDatabase: {
              endpoint: '/drug/event.json (serious:1, count=patient.drug.openfda.pharm_class_epc.exact, limit=15)'
            },
            drugsDatabase: {
              endpoint: '/drug/drugsfda.json (products.marketing_status:Prescription, count=sponsor_name, limit=15)'
            }
          }
        },

        resourceLinks: {
          fdaShortageDatabase: 'https://www.accessdata.fda.gov/scripts/drugshortages/',
          faersDatabase: 'https://www.fda.gov/drugs/surveillance/questions-and-answers-fdas-adverse-event-reporting-system-faers',
          drugApprovalDatabase: 'https://www.accessdata.fda.gov/scripts/cder/daf/',
          reportShortage: 'https://www.fda.gov/drugs/drug-shortages/reporting-drug-shortages'
        },

        disclaimer: 'This intelligence report combines multiple FDA databases for strategic analysis. For operational decisions, consult individual FDA databases directly and validate with current market conditions.',

        metadata: {
          analysisScope: `Top ${currentShortageData.results.length} shortage therapeutic areas, ${discontinuationData.results.length} discontinuation areas, ${safetySignalData.results.length} EPC safety classes, and ${marketConcentrationData.results.length} sponsors`,
          lastQuery: new Date().toISOString(),
          coverageMetrics: {
            therapeuticAreasAnalyzed: currentShortageData.results.length,
            shortageRecordsInTopResults: currentShortageData.results.reduce((sum: number, r: any) => sum + r.count, 0),
            discontinuationRecordsInTopResults: discontinuationData.results.reduce((sum: number, r: any) => sum + r.count, 0),
            safetyRecordsInTopResults: safetySignalData.results.reduce((sum: number, r: any) => sum + r.count, 0),
            manufacturersAnalyzed: marketConcentrationData.results.length
          },
          limitations: [
            'Analysis limited to OpenFDA top-N count buckets; does not capture all market disruptions',
            'Safety signals reflect FAERS reporting volume, not incidence or causation',
            'Market concentration reflects Drugs@FDA prescription product counts, not actual market share',
            'International supply chain factors are not included'
          ]
        }
      };

      return {
        uri: this.resourceUri,
        mimeType: this.mimeType,
        text: JSON.stringify(result, null, 2),
        metadata: {
          generatedAt: new Date().toISOString(),
          dataFreshness: 'real-time',
          contentSize: JSON.stringify(result).length,
          riskAreasAnalyzed: 20,
          dataSource: 'FDA Multi-Database Intelligence'
        }
      };

    } catch (error) {
      logger.error('Failed to generate high-risk therapeutic areas intelligence', error as Error, {
        component: 'HIGH_RISK_AREAS_RESOURCE',
        requestId
      });

      const errorResponse = {
        error: 'Failed to retrieve high-risk therapeutic areas intelligence',
        message: (error as Error).message,
        timestamp: new Date().toISOString(),
        fallbackRecommendation: 'Check individual FDA databases for current shortage and safety information',
        dataSource: 'FDA Multi-Database Analysis - Error occurred'
      };

      return {
        uri: this.resourceUri,
        mimeType: this.mimeType,
        text: JSON.stringify(errorResponse, null, 2),
        metadata: {
          generatedAt: new Date().toISOString(),
          dataFreshness: 'error',
          contentSize: JSON.stringify(errorResponse).length,
          riskAreasAnalyzed: 0
        }
      };
    }
  }

  private async getCurrentShortageDistribution(): Promise<any> {
    return this.fdaClient.rawQuery(
      '/drug/shortages.json',
      new URLSearchParams([
        ['search', 'status:Current'],
        ['count', 'therapeutic_category'],
        ['limit', '20']
      ]),
      `high-risk-shortages-${Date.now()}`,
      { timeout: 15000 }
    );
  }

  private async getDiscontinuationRisk(): Promise<any> {
    return this.fdaClient.rawQuery(
      '/drug/shortages.json',
      new URLSearchParams([
        ['search', 'status:"To Be Discontinued"'],
        ['count', 'therapeutic_category'],
        ['limit', '15']
      ]),
      `high-risk-disc-${Date.now()}`,
      { timeout: 15000 }
    );
  }

  private async getSafetySignalIntensity(): Promise<any> {
    return this.fdaClient.rawQuery(
      '/drug/event.json',
      new URLSearchParams([
        ['search', 'serious:1'],
        ['count', 'patient.drug.openfda.pharm_class_epc.exact'],
        ['limit', '15']
      ]),
      `high-risk-safety-${Date.now()}`,
      { timeout: 15000 }
    );
  }

  private async getMarketConcentration(): Promise<any> {
    return this.fdaClient.rawQuery(
      '/drug/drugsfda.json',
      new URLSearchParams([
        ['search', 'products.marketing_status:Prescription'],
        ['count', 'sponsor_name'],
        ['limit', '15']
      ]),
      `high-risk-market-${Date.now()}`,
      { timeout: 15000 }
    );
  }

  private calculateRiskLevel(count: number, allResults: any[], _riskType: 'shortage' | 'discontinuation' | 'safety'): string {
    const sortedCounts = allResults.map(r => r.count).sort((a, b) => b - a);
    const top10Percent = Math.ceil(sortedCounts.length * 0.1);
    const top25Percent = Math.ceil(sortedCounts.length * 0.25);

    const criticalThreshold = sortedCounts[top10Percent - 1] || sortedCounts[0];
    const highThreshold = sortedCounts[top25Percent - 1] || sortedCounts[0];

    if (count >= criticalThreshold) return 'CRITICAL';
    if (count >= highThreshold) return 'HIGH';
    return 'MEDIUM';
  }

  private analyzeRiskFactors(shortageData: any, discontinuationData: any, safetyData: any, _marketData: any): any {
    const shortageResults = shortageData.results || [];
    const discontinuationResults = discontinuationData.results || [];
    const safetyResults = safetyData.results || [];

    // Identify top risk areas dynamically
    const topShortage = shortageResults[0] || { term: 'No Data', count: 0 };
    const topDiscontinuation = discontinuationResults[0] || { term: 'No Data', count: 0 };
    const topSafety = safetyResults[0] || { term: 'No Data', count: 0 };

    // Find convergence areas (appear in multiple risk categories)
    const shortageAreas = new Set(shortageResults.slice(0, 5).map((r: any) => r.term));
    const discontinuationAreas = new Set(discontinuationResults.slice(0, 5).map((r: any) => r.term));
    const convergenceAreas = [...shortageAreas].filter(area => discontinuationAreas.has(area));

    // Categorize areas dynamically based on actual data
    const criticalShortageAreas = shortageResults.filter((r: any) =>
      this.calculateRiskLevel(r.count, shortageResults, 'shortage') === 'CRITICAL'
    ).map((r: any) => r.term);

    const highRiskAreas = shortageResults.filter((r: any) =>
      this.calculateRiskLevel(r.count, shortageResults, 'shortage') === 'HIGH'
    ).map((r: any) => r.term);

    const emergingRisks = discontinuationResults.slice(0, 3).map((r: any) => r.term);

    // Generate dynamic key findings
    const keyFindings = [
      `${topShortage.term} shows highest current shortage burden with ${topShortage.count} active cases`,
      `${topDiscontinuation.term} faces highest future supply risk with ${topDiscontinuation.count} planned discontinuations`,
      `${topSafety.term.replace(' [EPC]', '')} demonstrates highest safety signal intensity requiring enhanced monitoring`,
      convergenceAreas.length > 0 ?
        `Multi-factor convergence identified in ${convergenceAreas.join(', ')} requiring immediate intervention` :
        'No significant multi-factor convergence areas identified in current analysis',
      `${criticalShortageAreas.length} therapeutic areas classified as critical risk requiring immediate attention`
    ];

    return {
      topShortageArea: topShortage.term,
      topShortageCount: topShortage.count,
      topDiscontinuationArea: topDiscontinuation.term,
      topDiscontinuationCount: topDiscontinuation.count,
      topSafetyArea: topSafety.term.replace(' [EPC]', ''),
      criticalAreas: criticalShortageAreas,
      highRiskAreas: highRiskAreas,
      emergingRisks: emergingRisks,
      convergenceAreas: convergenceAreas,
      monitoringPriorities: shortageResults.slice(0, 10).map((r: any) => r.term),
      keyFindings: keyFindings
    };
  }

  private generateRiskMatrix(shortageData: any, safetyData: any): string {
    const topShortageAreas = shortageData.results.slice(0, 3).map((r: any) => r.term);
    const topSafetyClasses = safetyData.results.slice(0, 3).map((r: any) => r.term.replace(' [EPC]', ''));

    return `
Risk Matrix - Current Analysis:
          HIGH SHORTAGE    MEDIUM SHORTAGE    LOW SHORTAGE
HIGH      🔴 ${topShortageAreas[0] || 'N/A'}    🟡 ${topShortageAreas[1] || 'N/A'}
SAFETY    🔴 ${topSafetyClasses[0] || 'N/A'}   🟡 ${topSafetyClasses[1] || 'N/A'}

MEDIUM    🟡 Mixed Risk     🟢 Moderate Risk   🟢 Lower Priority
SAFETY    🟡 Areas          🟢 Areas           🟢 Areas

LOW       🟢 Stable Areas   🟢 Minimal Risk    🟢 Baseline Risk
SAFETY    🟢 Low Priority   🟢 Monitoring      🟢 Routine Review

Legend: 🔴 Critical (Top 10%) | 🟡 High (Top 25%) | 🟢 Medium/Low Risk
    `;
  }

  private generateRiskMitigationMatrix(riskAssessment: any, shortageData: any, discontinuationData: any): any {
    const topCriticalAreas = riskAssessment.criticalAreas.slice(0, 4);
    const matrix: any = {};

    topCriticalAreas.forEach((area: string, _index: number) => {
      const shortageCount = shortageData.results.find((r: any) => r.term === area)?.count || 0;
      const discontinuationCount = discontinuationData.results.find((r: any) => r.term === area)?.count || 0;

      const riskLevel = this.calculateRiskLevel(shortageCount, shortageData.results, 'shortage');
      const timeframe = riskLevel === 'CRITICAL' ? 'Immediate (0-30 days)' :
                       riskLevel === 'HIGH' ? 'Short-term (30-90 days)' :
                       'Medium-term (90-180 days)';

      const concerns = [];
      if (shortageCount > 0) concerns.push(`${shortageCount} active shortages`);
      if (discontinuationCount > 0) concerns.push(`${discontinuationCount} planned discontinuations`);
      if (concerns.length === 0) concerns.push('Emerging risk patterns identified');

      matrix[area.toLowerCase().replace(/[^a-z0-9]/g, '_')] = {
        therapeuticArea: area,
        currentRisk: riskLevel,
        primaryConcern: concerns.join(' + '),
        mitigationStrategy: this.getMitigationStrategy(riskLevel),
        timeframe: timeframe
      };
    });

    return matrix;
  }

  private getMitigationStrategy(riskLevel: string): string {
    switch (riskLevel) {
      case 'CRITICAL':
        return 'Emergency sourcing + supplier diversification + strategic reserves';
      case 'HIGH':
        return 'Enhanced monitoring + alternative sourcing + contingency planning';
      default:
        return 'Proactive monitoring + supplier assessment + risk mitigation planning';
    }
  }
}