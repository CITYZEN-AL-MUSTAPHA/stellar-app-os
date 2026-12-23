import { z } from 'zod';
import { ProviderResponseError } from '../errors';
import type { ProviderHttpClient } from '../http-client';
import type {
  CertificationDocument,
  CertificationProject,
  CertificationProjectStatus,
  CertificationProviderAdapter,
  ProviderCredit,
  ProviderCreditStatus,
  ProviderRenewal,
  RenewalStatus,
} from '../types';

export const GOLD_STANDARD_PROVIDER_NAME = 'gold-standard' as const;

const nullableDate = z.string().datetime({ offset: true }).nullable().optional();

const documentSchema = z.object({
  documentId: z.string().min(1),
  category: z.string().min(1),
  title: z.string().min(1),
  reviewStatus: z.string().optional(),
  publishedAt: nullableDate,
  validUntil: nullableDate,
  downloadUrl: z.string().url().nullable().optional(),
});

const projectSchema = z.object({
  project: z.object({
    projectId: z.string().min(1),
    title: z.string().min(1),
    lifecycleStatus: z.string().min(1),
    country: z.string().length(2).nullable().optional(),
    methodology: z
      .object({ code: z.string().min(1), title: z.string().min(1).nullable().optional() })
      .nullable()
      .optional(),
    developer: z
      .union([z.string().min(1), z.object({ name: z.string().min(1) })])
      .nullable()
      .optional(),
    creditingPeriod: z.object({ start: nullableDate, end: nullableDate }).nullable().optional(),
    credits: z
      .object({
        issued: z.number().nonnegative(),
        available: z.number().nonnegative(),
        retired: z.number().nonnegative(),
      })
      .optional(),
    files: z.array(documentSchema).optional(),
    modifiedAt: nullableDate,
  }),
});

const creditSchema = z.object({
  serialNumber: z.string().min(1),
  projectId: z.string().min(1),
  status: z.string().min(1),
  vintage: z.number().int().min(1900).max(2200).nullable().optional(),
  quantity: z.number().positive(),
  unit: z.string().min(1),
  issuedAt: nullableDate,
  retiredAt: nullableDate,
});

const renewalSchema = z.object({
  projectId: z.string().min(1),
  status: z.string().min(1),
  dueAt: nullableDate,
  submittedAt: nullableDate,
  reviewedAt: nullableDate,
  documents: z.array(documentSchema).optional(),
});

function projectStatus(status: string): CertificationProjectStatus {
  const value = status.toLowerCase().replace(/[\s-]+/g, '_');
  if (value.includes('validation') || value.includes('listing')) return 'validation';
  if (['registered', 'certified'].includes(value)) return 'registered';
  if (['active', 'verified', 'issued'].includes(value)) return 'active';
  if (['suspended', 'on_hold', 'frozen'].includes(value)) return 'suspended';
  if (['completed', 'inactive', 'closed'].includes(value)) return 'completed';
  if (['cancelled', 'canceled', 'withdrawn', 'rejected'].includes(value)) return 'cancelled';
  return 'unknown';
}

function creditStatus(status: string): ProviderCreditStatus {
  const value = status.toLowerCase();
  if (['active', 'available', 'issued'].includes(value)) return 'active';
  if (value === 'retired') return 'retired';
  if (['cancelled', 'canceled', 'invalidated'].includes(value)) return 'cancelled';
  if (['pending', 'requested', 'reserved'].includes(value)) return 'pending';
  return 'unknown';
}

function renewalStatus(status: string): RenewalStatus {
  const value = status.toLowerCase().replace(/[\s-]+/g, '_');
  if (['not_due', 'current'].includes(value)) return 'not_due';
  if (value === 'due') return 'due';
  if (value === 'overdue') return 'overdue';
  if (['submitted', 'under_review', 'in_review'].includes(value)) return 'submitted';
  if (['accepted', 'approved'].includes(value)) return 'accepted';
  if (['rejected', 'changes_requested'].includes(value)) return 'rejected';
  return 'unknown';
}

function documentStatus(status?: string): CertificationDocument['status'] {
  const value = status?.toLowerCase();
  if (value === 'required') return 'required';
  if (['submitted', 'under_review', 'in_review', 'under review'].includes(value ?? ''))
    return 'submitted';
  if (['accepted', 'approved'].includes(value ?? '')) return 'accepted';
  if (['rejected', 'changes_requested'].includes(value ?? '')) return 'rejected';
  return 'unknown';
}

function mapDocument(document: z.infer<typeof documentSchema>): CertificationDocument {
  return {
    externalId: document.documentId,
    type: document.category,
    name: document.title,
    status: documentStatus(document.reviewStatus),
    issuedAt: document.publishedAt ?? null,
    expiresAt: document.validUntil ?? null,
    sourceUrl: document.downloadUrl ?? null,
  };
}

function developerName(
  developer: z.infer<typeof projectSchema.shape.project.shape.developer>
): string | null {
  if (!developer) return null;
  if (typeof developer === 'string') return developer;
  return developer.name;
}

function validated<T>(
  schema: z.ZodType<T>,
  value: unknown,
  map: (parsed: T) => CertificationProject | ProviderCredit | ProviderRenewal
) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ProviderResponseError(GOLD_STANDARD_PROVIDER_NAME);
  return map(parsed.data);
}

export class GoldStandardClient implements CertificationProviderAdapter {
  readonly provider = GOLD_STANDARD_PROVIDER_NAME;

  constructor(private readonly http: ProviderHttpClient) {}

  async getProject(projectId: string): Promise<CertificationProject> {
    const response = await this.http.getJson(`projects/${encodeURIComponent(projectId)}`);
    return validated(projectSchema, response, (wrapper) => {
      const project = wrapper.project;
      return {
        provider: GOLD_STANDARD_PROVIDER_NAME,
        projectId: project.projectId,
        name: project.title,
        status: projectStatus(project.lifecycleStatus),
        countryCode: project.country?.toUpperCase() ?? null,
        methodologyId: project.methodology?.code ?? null,
        methodologyName: project.methodology?.title ?? null,
        proponent: developerName(project.developer),
        creditingPeriodStart: project.creditingPeriod?.start ?? null,
        creditingPeriodEnd: project.creditingPeriod?.end ?? null,
        issuedCredits: project.credits?.issued ?? 0,
        availableCredits: project.credits?.available ?? 0,
        retiredCredits: project.credits?.retired ?? 0,
        documents: (project.files ?? []).map(mapDocument),
        providerUpdatedAt: project.modifiedAt ?? null,
        syncedAt: new Date().toISOString(),
      };
    }) as CertificationProject;
  }

  async getCredit(serialNumber: string): Promise<ProviderCredit> {
    const response = await this.http.getJson(`credits/${encodeURIComponent(serialNumber)}`);
    return validated(creditSchema, response, (credit) => ({
      provider: GOLD_STANDARD_PROVIDER_NAME,
      projectId: credit.projectId,
      serialNumber: credit.serialNumber,
      status: creditStatus(credit.status),
      vintage: credit.vintage ?? null,
      quantity: credit.quantity,
      unit: credit.unit,
      issuedAt: credit.issuedAt ?? null,
      retiredAt: credit.retiredAt ?? null,
    })) as ProviderCredit;
  }

  async getRenewal(projectId: string): Promise<ProviderRenewal> {
    const response = await this.http.getJson(`projects/${encodeURIComponent(projectId)}/renewal`);
    return validated(renewalSchema, response, (renewal) => ({
      provider: GOLD_STANDARD_PROVIDER_NAME,
      projectId: renewal.projectId,
      status: renewalStatus(renewal.status),
      dueAt: renewal.dueAt ?? null,
      submittedAt: renewal.submittedAt ?? null,
      reviewedAt: renewal.reviewedAt ?? null,
      documents: (renewal.documents ?? []).map(mapDocument),
    })) as ProviderRenewal;
  }
}
