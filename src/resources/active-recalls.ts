/**
 * Active FDA Recalls Resource
 * Live ongoing FDA drug recalls from OpenFDA Drug Enforcement API
 */

import { BaseResource, ResourceContent } from './base.js';
import { logger } from '../logging/index.js';
import { FdaApiClient, getSharedFdaClient } from '../api/client.js';
import { FdaRequestParams } from '../types/fda.js';

interface RecallSummary {
  recallNumber: string | null;
  eventId: string | null;
  classification: string;
  status: string | null;
  reportDate: string | null;
  recallInitiationDate: string | null;
  productDescription: string | null;
  recallingFirm: string | null;
  reasonForRecall: string | null;
  distributionPattern: string | null;
  productQuantity: string | null;
  state: string | null;
  country: string | null;
}

function mapRecallRecord(record: Record<string, any>, fallbackClass: string): RecallSummary {
  return {
    recallNumber: record.recall_number ?? null,
    eventId: record.event_id ?? null,
    classification: record.classification || fallbackClass,
    status: record.status ?? null,
    reportDate: record.report_date ?? null,
    recallInitiationDate: record.recall_initiation_date ?? null,
    productDescription: record.product_description ?? null,
    recallingFirm: record.recalling_firm ?? null,
    reasonForRecall: record.reason_for_recall ?? null,
    distributionPattern: record.distribution_pattern ?? null,
    productQuantity: record.product_quantity ?? null,
    state: record.state ?? null,
    country: record.country ?? null
  };
}

export class ActiveRecallsResource extends BaseResource {
  private fdaClient: FdaApiClient;

  constructor(fdaClient?: FdaApiClient) {
    super(
      'fda://recalls/active',
      'Active FDA Recalls',
      'Ongoing FDA drug recalls from OpenFDA Drug Enforcement database by classification',
      'application/json'
    );
    this.fdaClient = fdaClient ?? getSharedFdaClient();
  }

  async getContent(): Promise<ResourceContent> {
    const requestId = `recalls-${Date.now()}`;

    try {
      const classIParams: FdaRequestParams = {
        method: 'lookup_drug',
        search_term: 'status:"Ongoing" AND classification:"Class I"',
        search_type: 'recalls',
        limit: 15
      };

      const classIIParams: FdaRequestParams = {
        method: 'lookup_drug',
        search_term: 'status:"Ongoing" AND classification:"Class II"',
        search_type: 'recalls',
        limit: 20
      };

      const classIIIParams: FdaRequestParams = {
        method: 'lookup_drug',
        search_term: 'status:"Ongoing" AND classification:"Class III"',
        search_type: 'recalls',
        limit: 10
      };

      const [classIRes, classIIRes, classIIIRes] = await Promise.allSettled([
        this.fdaClient.search(classIParams, `${requestId}-class1`),
        this.fdaClient.search(classIIParams, `${requestId}-class2`),
        this.fdaClient.search(classIIIParams, `${requestId}-class3`)
      ]);

      const classIData = classIRes.status === 'fulfilled' ? classIRes.value : null;
      const classIIData = classIIRes.status === 'fulfilled' ? classIIRes.value : null;
      const classIIIData = classIIIRes.status === 'fulfilled' ? classIIIRes.value : null;

      // If all three upstream requests failed, surface an error rather than reporting zero recalls
      if (!classIData && !classIIData && !classIIIData) {
        const firstReason =
          (classIRes.status === 'rejected' && classIRes.reason) ||
          (classIIRes.status === 'rejected' && classIIRes.reason) ||
          (classIIIRes.status === 'rejected' && classIIIRes.reason);
        throw firstReason instanceof Error ? firstReason : new Error('All FDA recall API requests failed');
      }

      const classIRecalls = (classIData?.results || []).map((r) =>
        mapRecallRecord(r as unknown as Record<string, any>, 'Class I')
      );
      const classIIRecalls = (classIIData?.results || []).map((r) =>
        mapRecallRecord(r as unknown as Record<string, any>, 'Class II')
      );
      const classIIIRecalls = (classIIIData?.results || []).map((r) =>
        mapRecallRecord(r as unknown as Record<string, any>, 'Class III')
      );

      const classITotal = classIData ? (classIData.metadata?.total ?? classIRecalls.length) : null;
      const classIITotal = classIIData ? (classIIData.metadata?.total ?? classIIRecalls.length) : null;
      const classIIITotal = classIIIData ? (classIIIData.metadata?.total ?? classIIIRecalls.length) : null;

      const partialFailure = classITotal === null || classIITotal === null || classIIITotal === null;
      const knownOngoingDrugRecalls = (classITotal ?? 0) + (classIITotal ?? 0) + (classIIITotal ?? 0);
      const totalOngoingDrugRecalls = partialFailure ? null : knownOngoingDrugRecalls;

      const activeRecalls = {
        reportGenerated: new Date().toISOString(),
        scope: 'FDA Drug Enforcement API (status:"Ongoing")',
        partialFailure,
        totalOngoingDrugRecalls,
        ...(partialFailure ? { knownOngoingDrugRecallsFromSucceededClasses: knownOngoingDrugRecalls } : {}),
        classificationSummary: {
          classI: { status: classIData ? 'ok' : 'failed', total: classITotal, returned: classIData ? classIRecalls.length : null },
          classII: { status: classIIData ? 'ok' : 'failed', total: classIITotal, returned: classIIData ? classIIRecalls.length : null },
          classIII: { status: classIIIData ? 'ok' : 'failed', total: classIIITotal, returned: classIIIData ? classIIIRecalls.length : null }
        },
        criticalRecalls: classIRecalls,
        classIIRecallsSample: classIIRecalls,
        classIIIRecallsSample: classIIIRecalls,
        metadata: {
          dataSource: 'FDA OpenFDA API - Drug Enforcement Database (/drug/enforcement.json)',
          filterApplied: 'status:"Ongoing"',
          coverage: 'FDA-regulated drug products only (devices, biologics, and food are not queried by this resource)',
          apiCallsUsed: {
            classIRecalls: classIData ? 'success' : 'failed',
            classIIRecalls: classIIData ? 'success' : 'failed',
            classIIIRecalls: classIIIData ? 'success' : 'failed'
          }
        }
      };

      const serialized = JSON.stringify(activeRecalls);
      return {
        uri: this.resourceUri,
        mimeType: this.mimeType,
        text: serialized,
        metadata: {
          generatedAt: activeRecalls.reportGenerated,
          dataFreshness: partialFailure ? 'partial' : 'real-time',
          contentSize: serialized.length,
          classIRecalls: classITotal,
          totalRecalls: totalOngoingDrugRecalls
        }
      };
    } catch (error) {
      logger.error('Failed to generate active recalls resource', error as Error, {
        component: 'ACTIVE_RECALLS_RESOURCE'
      });

      const errorResponse = {
        error: 'Failed to retrieve active recalls data',
        message: (error as Error).message,
        timestamp: new Date().toISOString(),
        fallbackRecommendation: 'Check FDA recall database directly'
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
