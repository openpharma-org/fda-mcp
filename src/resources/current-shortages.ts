/**
 * Current Drug Shortages Resource
 * Real-time FDA drug shortage data from OpenFDA database
 */

import { BaseResource, ResourceContent } from './base.js';
import { logger } from '../logging/index.js';
import { FdaApiClient, getSharedFdaClient } from '../api/client.js';

export class CurrentShortagesResource extends BaseResource {
  private fdaClient: FdaApiClient;

  constructor(fdaClient?: FdaApiClient) {
    super(
      'fda://shortages/current',
      'Current Drug Shortages',
      'Current active drug shortages from FDA Drug Shortage Database with accurate total and sample disclosures',
      'application/json'
    );
    this.fdaClient = fdaClient ?? getSharedFdaClient();
  }

  async getContent(): Promise<ResourceContent> {
    const requestId = `shortages-current-${Date.now()}`;

    try {
      const shortageResponse = await this.fdaClient.rawQuery(
        '/drug/shortages.json',
        new URLSearchParams([
          ['search', 'status:"Current"'],
          ['limit', '100']
        ]),
        requestId,
        { timeout: 15000 }
      );
      const shortageData = (shortageResponse?.results || []) as Array<Record<string, any>>;
      const totalMatching = (shortageResponse?.meta?.results as { total?: number } | undefined)?.total ?? shortageData.length;

      const therapeuticAreas = this.analyzeTherapeuticAreas(shortageData);
      const shortagesByStatus = this.categorizeShortagesByStatus(shortageData);

      const returnedList = shortageData.slice(0, 20);
      const isUpstreamSampleTruncated = totalMatching > shortageData.length;
      const isReturnedListTruncated = totalMatching > returnedList.length;

      const result = {
        reportGenerated: new Date().toISOString(),
        totalCurrentShortages: totalMatching,
        sampledCount: shortageData.length,
        returnedCount: returnedList.length,
        isTruncated: isReturnedListTruncated,
        isUpstreamSampleTruncated,
        isReturnedListTruncated,
        dataSource: 'FDA Drug Shortage Database (OpenFDA)',

        currentShortages: returnedList.map((shortage: any) => ({
          productName: shortage.proprietary_name || shortage.generic_name || 'Unknown Product',
          genericName: shortage.generic_name || 'Not specified',
          ndc: shortage.package_ndc || 'Not available',
          presentation: shortage.presentation || 'Not specified',
          status: shortage.status || 'Unknown',
          company: shortage.company_name || 'Not specified',
          therapeuticCategory: shortage.therapeutic_category?.join(', ') || 'Not specified',
          lastUpdate: shortage.update_date || shortage.change_date || null,
          resolvedNote: shortage.resolved_note || null
        })),

        sampleBreakdownByStatus: shortagesByStatus,
        sampleTherapeuticImpact: therapeuticAreas,

        recentUpdatesInSample: [...shortageData]
          .sort((a: any, b: any) => new Date(b.update_date || b.change_date || 0).getTime() - new Date(a.update_date || a.change_date || 0).getTime())
          .slice(0, 10)
          .map((shortage: any) => ({
            productName: shortage.proprietary_name || shortage.generic_name,
            genericName: shortage.generic_name,
            status: shortage.status,
            company: shortage.company_name,
            lastUpdate: shortage.update_date || shortage.change_date || null,
            resolvedNote: shortage.resolved_note || null
          })),

        summary: {
          totalCurrentShortagesInFda: totalMatching,
          recordsExaminedInSample: shortageData.length,
          returnedSampleSize: returnedList.length,
          isTruncated: isReturnedListTruncated,
          isUpstreamSampleTruncated,
          isReturnedListTruncated
        },

        resourceLinks: {
          fdaShortageDatabase: 'https://www.accessdata.fda.gov/scripts/drugshortages/',
          reportShortage: 'https://www.fda.gov/drugs/drug-shortages/reporting-drug-shortages',
          guidanceDocuments: 'https://www.fda.gov/drugs/drug-shortages'
        },

        disclaimer: 'This data is sourced from the FDA Drug Shortage Database via OpenFDA API. Summary breakdowns reflect the sampled records returned by OpenFDA, not necessarily all records when truncated.',

        metadata: {
          apiSource: 'OpenFDA Drug Shortages endpoint (/drug/shortages.json?search=status:"Current"&limit=100)',
          updateFrequency: 'Updated as manufacturers report to FDA',
          lastQuery: new Date().toISOString()
        }
      };

      const serialized = JSON.stringify(result);
      return {
        uri: this.resourceUri,
        mimeType: this.mimeType,
        text: serialized,
        metadata: {
          generatedAt: result.reportGenerated,
          dataFreshness: 'real-time',
          contentSize: serialized.length,
          totalShortages: totalMatching,
          sampledShortages: shortageData.length,
          dataSource: 'FDA OpenFDA API'
        }
      };
    } catch (error) {
      logger.error('Failed to fetch current drug shortages', error as Error, {
        component: 'CURRENT_SHORTAGES_RESOURCE',
        requestId
      });

      const errorResponse = {
        error: 'Failed to retrieve current drug shortage data',
        message: (error as Error).message,
        timestamp: new Date().toISOString(),
        fallbackRecommendation: 'Check FDA Drug Shortage Database directly at https://www.accessdata.fda.gov/scripts/drugshortages/',
        dataSource: 'FDA Drug Shortage Database (OpenFDA) - Error occurred'
      };
      const serialized = JSON.stringify(errorResponse);

      return {
        uri: this.resourceUri,
        mimeType: this.mimeType,
        text: serialized,
        metadata: {
          generatedAt: errorResponse.timestamp,
          dataFreshness: 'error',
          contentSize: serialized.length,
          totalShortages: 0
        }
      };
    }
  }

  private categorizeShortagesByStatus(shortages: any[]): Record<string, number> {
    const statusCounts: Record<string, number> = {};
    shortages.forEach(shortage => {
      const status = shortage.status || 'Unknown';
      statusCounts[status] = (statusCounts[status] || 0) + 1;
    });
    return statusCounts;
  }

  private analyzeTherapeuticAreas(shortages: any[]): any {
    const genericGroups: Record<string, number> = {};
    shortages.forEach(shortage => {
      const generic = shortage.generic_name;
      if (generic) {
        genericGroups[generic] = (genericGroups[generic] || 0) + 1;
      }
    });

    const sortedGenerics = Object.entries(genericGroups)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 10);

    return {
      mostAffectedDrugsInSample: sortedGenerics.map(([name, count]) => ({
        genericName: name,
        shortageCountInSample: count
      })),
      distinctGenericsInSample: Object.keys(genericGroups).length
    };
  }
}
