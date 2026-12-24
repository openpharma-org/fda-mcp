/**
 * Current FDA Safety Alerts Resource
 * Provides live boxed-warning labels and ongoing Class I recalls from OpenFDA
 */

import { BaseResource, ResourceContent } from './base.js';
import { logger } from '../logging/index.js';
import { FdaApiClient, getSharedFdaClient } from '../api/client.js';
import { FdaRequestParams } from '../types/fda.js';

function formatOpenFdaDate(raw?: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^\d{8}$/.test(trimmed)) {
    return `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
  }
  return trimmed;
}

export class CurrentSafetyAlertsResource extends BaseResource {
  private fdaClient: FdaApiClient;

  constructor(fdaClient?: FdaApiClient) {
    super(
      'fda://safety/alerts/current',
      'Current FDA Safety Alerts',
      'Sample of FDA boxed-warning drug labels and ongoing Class I drug recalls from OpenFDA',
      'application/json'
    );
    this.fdaClient = fdaClient ?? getSharedFdaClient();
  }

  async getContent(): Promise<ResourceContent> {
    const requestId = `safety-alerts-${Date.now()}`;

    try {
      const blackBoxParams: FdaRequestParams = {
        method: 'lookup_drug',
        search_term: '_exists_:boxed_warning',
        search_type: 'label',
        limit: 10
      };

      const recallParams: FdaRequestParams = {
        method: 'lookup_drug',
        search_term: 'status:"Ongoing" AND classification:"Class I"',
        search_type: 'recalls',
        limit: 5
      };

      const [blackBoxResponse, recallResponse] = await Promise.allSettled([
        this.fdaClient.search(blackBoxParams, `${requestId}-blackbox`),
        this.fdaClient.search(recallParams, `${requestId}-recalls`)
      ]);

      const blackBoxData = blackBoxResponse.status === 'fulfilled' ? blackBoxResponse.value : null;
      const recallData = recallResponse.status === 'fulfilled' ? recallResponse.value : null;

      const recentAlerts: Array<Record<string, unknown>> = [];
      let criticalCount = 0;

      if (blackBoxData?.results) {
        for (const drug of blackBoxData.results.slice(0, 5)) {
          const drugRecord = drug as Record<string, any>;
          const brandName = drugRecord?.openfda?.brand_name?.[0] || 'Unknown Brand';
          const genericName = drugRecord?.openfda?.generic_name?.[0] || 'Unknown Generic';
          const boxedWarning = drugRecord?.boxed_warning?.[0] || '';

          if (boxedWarning) {
            const severity = boxedWarning.toLowerCase().includes('death') ||
                           boxedWarning.toLowerCase().includes('life-threatening') ? 'critical' : 'warning';

            if (severity === 'critical') criticalCount++;

            recentAlerts.push({
              id: drugRecord?.set_id || drugRecord?.id || null,
              effectiveDate: formatOpenFdaDate(drugRecord?.effective_time),
              type: 'Black Box Warning',
              severity,
              title: `Black Box Warning for ${brandName} (${genericName})`,
              summary: boxedWarning.substring(0, 200) + (boxedWarning.length > 200 ? '...' : ''),
              affectedProducts: [brandName],
              fdaUrl: 'https://www.fda.gov/drugs/drug-safety-and-availability'
            });
          }
        }
      }

      if (recallData?.results) {
        for (const recall of recallData.results.slice(0, 5)) {
          const recallRecord = recall as Record<string, any>;
          const productDescription = recallRecord?.product_description || 'Unknown Product';
          const reason = recallRecord?.reason_for_recall || 'Safety concern';

          criticalCount++;
          recentAlerts.push({
            id: recallRecord?.recall_number || recallRecord?.event_id || null,
            reportDate: formatOpenFdaDate(recallRecord?.report_date),
            recallInitiationDate: formatOpenFdaDate(recallRecord?.recall_initiation_date),
            status: recallRecord?.status || null,
            type: 'Class I Recall Alert',
            severity: 'critical',
            title: `Class I Recall: ${productDescription}`,
            summary: reason.substring(0, 200) + (reason.length > 200 ? '...' : ''),
            affectedProducts: [productDescription],
            fdaUrl: 'https://www.fda.gov/safety/recalls-market-withdrawals-safety-alerts'
          });
        }
      }

      const safetyAlerts = {
        retrievedAt: new Date().toISOString(),
        alertCount: recentAlerts.length,
        criticalAlerts: criticalCount,
        totalMatchingBoxedWarningLabels: blackBoxData?.metadata?.total ?? null,
        totalMatchingOngoingClassIRecalls: recallData?.metadata?.total ?? null,
        recentAlerts,
        metadata: {
          dataSource: 'FDA OpenFDA API - Drug Labels (/drug/label.json) and Drug Enforcement (/drug/enforcement.json)',
          note: 'Boxed warning labels are an unsorted OpenFDA sample; dates reflect label effective_time or recall report_date when present.',
          apiCallsUsed: {
            blackBoxWarnings: blackBoxData ? 'success' : 'failed',
            recalls: recallData ? 'success' : 'failed'
          }
        }
      };

      const serialized = JSON.stringify(safetyAlerts);
      return {
        uri: this.resourceUri,
        mimeType: this.mimeType,
        text: serialized,
        metadata: {
          generatedAt: safetyAlerts.retrievedAt,
          dataFreshness: 'real-time',
          contentSize: serialized.length,
          criticalAlertsCount: safetyAlerts.criticalAlerts
        }
      };
    } catch (error) {
      logger.error('Failed to generate safety alerts resource', error as Error, {
        component: 'SAFETY_ALERTS_RESOURCE'
      });

      const errorResponse = {
        error: 'Failed to retrieve current safety alerts',
        message: (error as Error).message,
        timestamp: new Date().toISOString(),
        fallbackRecommendation: 'Check FDA.gov safety communications directly'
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
}
