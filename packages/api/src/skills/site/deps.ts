import { PermissionBits, ResourceType } from 'librechat-data-provider';
import type { SiteSkillClient, SkillsSiteConfig } from './tools';
import type { SiteSkillCopyDeps } from './copy';
import type { SiteSkillHttp } from './client';
import type { ServerRequest } from '~/types';
import { createSkillsSiteClient } from './client';

type CopyParams = { req: ServerRequest; skillId: string };

/** The `siteSkills` shape the agent tool handlers consume. */
export interface SiteSkillDeps {
  siteUrl: string;
  getClient: (req: ServerRequest) => SiteSkillClient;
  copy: {
    deps: Omit<SiteSkillCopyDeps, 'grantOwner'>;
    grantOwner: (params: CopyParams) => Promise<unknown>;
    canViewSkill: (params: CopyParams) => Promise<boolean>;
  };
}
type IdTokens = { id_token?: string } | null;

export interface SiteSkillDepsParams {
  /** Null when the skills site is not configured; no site skills are offered then. */
  config: SkillsSiteConfig | null;
  db: SiteSkillDeps['copy']['deps'];
  checkPermission: (params: {
    userId: string;
    role?: string;
    resourceType: string;
    resourceId: string;
    requiredPermission: number;
  }) => Promise<boolean>;
  grantSkillOwner: SiteSkillDeps['copy']['grantOwner'];
  createTokenProvider: (params: {
    req: ServerRequest;
    res: unknown;
    user: unknown;
    tokenPreference: 'id_token';
  }) => (opts: { forceRefresh: boolean }) => Promise<IdTokens>;
  /** Called once, and only when the site is configured. */
  createHttp: () => SiteSkillHttp;
}

/** Builds the `siteSkills` tool dependencies; each call acts as the signed-in person. */
export function createSiteSkillDeps({
  config,
  db,
  checkPermission,
  grantSkillOwner,
  createTokenProvider,
  createHttp,
}: SiteSkillDepsParams): SiteSkillDeps | undefined {
  if (!config) return undefined;
  const http = createHttp();
  return {
    siteUrl: config.siteUrl,
    getClient: (req) => {
      const tokens = createTokenProvider({
        req,
        res: req.res,
        user: req.user,
        tokenPreference: 'id_token',
      });
      return createSkillsSiteClient({
        apiUrl: config.apiUrl,
        http,
        getIdToken: async ({ forceRefresh }) => (await tokens({ forceRefresh }))?.id_token,
      });
    },
    copy: {
      grantOwner: grantSkillOwner,
      canViewSkill: ({ req, skillId }) =>
        checkPermission({
          userId: req.user!.id!,
          role: req.user?.role,
          resourceType: ResourceType.SKILL,
          resourceId: skillId,
          requiredPermission: PermissionBits.VIEW,
        }),
      deps: db,
    },
  };
}
