/**
 * Top Drugs by Adverse Events Resource
 * Real-time analysis showing top 10 drugs with most adverse event mentions in FAERS
 */

import { BaseResource, ResourceContent } from './base.js';
import { logger } from '../logging/index.js';
import { FdaApiClient, getSharedFdaClient } from '../api/client.js';

interface WindowedTopDrugs {
  data: any;
  windowDays: number;
  startDate: string;
  endDate: string;
  fellBackFrom30Days: boolean;
}

export class TopDrugsByAdverseEventsResource extends BaseResource {
  private fdaClient: FdaApiClient;

  constructor(fdaClient?: FdaApiClient) {
    super(
      'fda://safety/top-drugs-aes',
      'Top Drugs by Adverse Events',
      'Top 10 drugs with the most adverse event drug mentions in FAERS over the most recent available window',
      'application/json'
    );
    this.fdaClient = fdaClient ?? getSharedFdaClient();
  }

  private formatDate(date: Date): string {
    return date.getFullYear().toString() +
           (date.getMonth() + 1).toString().padStart(2, '0') +
           date.getDate().toString().padStart(2, '0');
  }

  private formatIsoDate(yyyymmdd: string): string {
    return `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}`;
  }

  private calculateDateRange(days: number): { startDate: string; endDate: string } {
    const today = new Date();
    const start = new Date(today);
    // OpenFDA [start TO end] is inclusive of both endpoints, so an N-day window spans (N - 1) days back
    start.setDate(today.getDate() - Math.max(0, days - 1));
    return {
      startDate: this.formatDate(start),
      endDate: this.formatDate(today)
    };
  }

  private async fetchTopDrugsByAdverseEvents(requestId: string): Promise<WindowedTopDrugs> {
    const windows = [30, 90, 365];

    for (let i = 0; i < windows.length; i++) {
      const windowDays = windows[i];
      const { startDate, endDate } = this.calculateDateRange(windowDays);
      const queryParams = new URLSearchParams([
        ['search', `receivedate:[${startDate} TO ${endDate}]`],
        ['count', 'patient.drug.medicinalproduct.exact'],
        ['limit', '10']
      ]);

      const data = await this.fdaClient.rawQuery('/drug/event.json', queryParams, `${requestId}-w${windowDays}`, {
        timeout: 15000
      });

      if (data._notFound && i < windows.length - 1) {
        // Only widen window on HTTP 404 NOT_FOUND, never on 429/5xx or HTTP 200 error payloads
        continue;
      }

      if (data.error) {
        const errObj = data.error as { message?: string; code?: string };
        throw new Error(`FDA API error: ${errObj.message || errObj.code || 'Unknown error'}`);
      }
      if (!data.results || data.results.length === 0) {
        throw new Error('No adverse events data found in the specified time period');
      }

      return {
        data,
        windowDays,
        startDate,
        endDate,
        fellBackFrom30Days: windowDays !== 30
      };
    }

    throw new Error('No adverse events data found in the specified time period');
  }

  private async fetchSeriousEventsBreakdown(
    topDrugs: string[],
    startDate: string,
    endDate: string,
    requestId: string
  ): Promise<Array<{ drug: string; topReactions: any[] }>> {
    const candidates = topDrugs.slice(0, 5);

    const results = await Promise.allSettled(
      candidates.map(async (drug, idx) => {
        const escapedDrug = drug.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        const queryParams = new URLSearchParams([
          ['search', `patient.drug.medicinalproduct:"${escapedDrug}" AND serious:1 AND receivedate:[${startDate} TO ${endDate}]`],
          ['count', 'patient.reaction.reactionmeddrapt.exact'],
          ['limit', '5']
        ]);

        const data = await this.fdaClient.rawQuery('/drug/event.json', queryParams, `${requestId}-serious-${idx}`, {
          timeout: 15000
        });
        if (data.results && data.results.length > 0) {
          return {
            drug,
            topReactions: data.results
          };
        }
        return null;
      })
    );

    const seriousEventsData: Array<{ drug: string; topReactions: any[] }> = [];
    for (let i = 0; i < results.length; i++) {
      const outcome = results[i];
      if (outcome.status === 'fulfilled' && outcome.value) {
        seriousEventsData.push(outcome.value);
      } else if (outcome.status === 'rejected') {
        logger.warn(`Failed to fetch serious events for drug: ${candidates[i]}`, {
          error: (outcome.reason as Error)?.message || String(outcome.reason)
        }, {
          component: 'TOP_DRUGS_AES_RESOURCE'
        });
      }
    }

    return seriousEventsData;
  }

  async getContent(): Promise<ResourceContent> {
    const requestId = `trending-aes-${Date.now()}`;

    try {
      logger.info('Fetching top drugs by adverse events', {
        component: 'TOP_DRUGS_AES_RESOURCE',
        requestId
      });

      const { data: topDrugsData, windowDays, startDate, endDate, fellBackFrom30Days } =
        await this.fetchTopDrugsByAdverseEvents(requestId);
      const topDrugs = topDrugsData?.results || [];
      const drugNames = topDrugs.map((result: any) => result.term);

      const seriousEventsData = await this.fetchSeriousEventsBreakdown(drugNames, startDate, endDate, requestId);

      const totalDrugMentionsTop10 = topDrugs.reduce((sum: number, drug: any) => sum + drug.count, 0);
      const analysisWindow = `${this.formatIsoDate(startDate)} to ${this.formatIsoDate(endDate)}`;

      const trendingAnalysis = {
        reportGenerated: new Date().toISOString(),
        analysisWindow,
        analysisPeriod: `Last ${windowDays} days`,
        windowDays,
        fellBackFrom30Days,
        dataSource: 'FDA Adverse Event Reporting System (FAERS)',

        summary: {
          totalTopDrugs: topDrugs.length,
          totalDrugMentionsTop10,
          averageMentionsPerDrug: topDrugs.length > 0 ? Math.round(totalDrugMentionsTop10 / topDrugs.length) : 0,
          countUnit: 'drug_mentions (not unique reports; a single report can list multiple drugs)',
          dataFreshness: 'Real-time from FAERS database'
        },

        topDrugsByAdverseEvents: topDrugs.map((drug: any, index: number) => ({
          rank: index + 1,
          drugName: drug.term,
          drugMentionCount: drug.count,
          percentageOfTop10Mentions: totalDrugMentionsTop10 > 0
            ? ((drug.count / totalDrugMentionsTop10) * 100).toFixed(1)
            : '0.0'
        })),

        seriousEventsAnalysis: seriousEventsData.map(drugData => ({
          drugName: drugData.drug,
          windowDays,
          topSeriousReactions: drugData.topReactions.slice(0, 3).map((reaction: any) => ({
            reaction: reaction.term,
            count: reaction.count
          }))
        })),

        trendingInsights: this.generateTrendingInsights(topDrugs, totalDrugMentionsTop10, windowDays),

        methodology: {
          dataSource: 'FDA FAERS (Adverse Event Reporting System)',
          countMethod: 'Aggregated by medicinalproduct.exact using OpenFDA count API',
          timeWindow: `Rolling ${windowDays}-day window (${analysisWindow})`,
          includedEvents: 'All adverse events (serious and non-serious); serious breakdown filtered by serious:1 over the same window',
          limitations: [
            'Voluntary reporting system - underreporting expected',
            'Counts reflect drug mention volume, not incidence rates or unique patient reports',
            'FAERS data has a reporting lag, so 30-day queries may fall back to 90 or 365 days',
            'Drug name variations may affect aggregation'
          ]
        },

        metadata: {
          queryDate: new Date().toISOString(),
          fdaApiEndpoint: 'drug/event.json with count parameter',
          processingNote: 'Data includes all medicinal products reported in adverse events',
          updateFrequency: 'Real-time (updated when resource is accessed)'
        }
      };

      const serialized = JSON.stringify(trendingAnalysis);
      return {
        uri: this.resourceUri,
        mimeType: this.mimeType,
        text: serialized,
        metadata: {
          generatedAt: trendingAnalysis.reportGenerated,
          dataFreshness: 'real-time',
          contentSize: serialized.length,
          analysisWindow,
          windowDays,
          totalDrugsAnalyzed: topDrugs.length
        }
      };
    } catch (error) {
      logger.error('Failed to fetch top drugs by adverse events data', error as Error, {
        component: 'TOP_DRUGS_AES_RESOURCE',
        requestId
      });

      const errorResponse = {
        error: 'Failed to retrieve top drugs by adverse events data',
        message: (error as Error).message,
        timestamp: new Date().toISOString(),
        fallbackRecommendation: 'Check FDA FAERS database directly or try again later',
        dataSource: 'FDA Adverse Event Reporting System (FAERS)'
      };
      const serialized = JSON.stringify(errorResponse);

      return {
        uri: this.resourceUri,
        mimeType: this.mimeType,
        text: serialized,
        metadata: {
          generatedAt: errorResponse.timestamp,
          dataFreshness: 'error',
          contentSize: serialized.length
        }
      };
    }
  }

  private generateTrendingInsights(topDrugs: any[], totalMentions: number, windowDays: number): string[] {
    const insights: string[] = [];

    if (topDrugs.length > 0 && totalMentions > 0) {
      const topDrug = topDrugs[0];
      const topDrugPercentage = ((topDrug.count / totalMentions) * 100).toFixed(1);
      insights.push(`${topDrug.term} leads with ${topDrug.count} drug mentions (${topDrugPercentage}% of top 10 mentions over the last ${windowDays} days)`);
    }

    if (topDrugs.length >= 3 && totalMentions > 0) {
      const top3Total = topDrugs.slice(0, 3).reduce((sum: number, drug: any) => sum + drug.count, 0);
      const top3Percentage = ((top3Total / totalMentions) * 100).toFixed(1);
      insights.push(`Top 3 drugs account for ${top3Percentage}% of top-10 drug mentions in this ${windowDays}-day window`);
    }

    insights.push(`Analysis based on ${totalMentions} total drug mentions across the top ${topDrugs.length} drugs in FAERS`);
    return insights;
  }
}
