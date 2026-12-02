import { z } from 'zod';

export const SITE_SKILL_TOOLS = {
  search: 'skills_site_search',
  read: 'skills_site_read',
  activate: 'skills_site_activate',
  save: 'skills_site_save',
  update: 'skills_site_update',
  share: 'skills_site_share',
  versions: 'skills_site_versions',
  restore: 'skills_site_restore',
} as const;

export type SiteSkillToolName = (typeof SITE_SKILL_TOOLS)[keyof typeof SITE_SKILL_TOOLS];

/** Tools that run only after the person presses approve. */
export const SITE_SKILL_APPROVAL_TOOLS: readonly SiteSkillToolName[] = [
  SITE_SKILL_TOOLS.update,
  SITE_SKILL_TOOLS.share,
  SITE_SKILL_TOOLS.restore,
];

/** Tools that read a sandbox folder, so they need a code session. */
export const SITE_SKILL_CODE_TOOLS: readonly SiteSkillToolName[] = [
  SITE_SKILL_TOOLS.save,
  SITE_SKILL_TOOLS.update,
];

export const SITE_SKILL_SEARCH_MAX_QUERY = 200;
export const SITE_SKILL_SHARE_MAX_GROUPS = 50;
export const SITE_SKILL_DESCRIPTION_MAX = 1024;

/** The site name travels with the id so the server can refuse a mismatch. */
const existingSkill = { id: z.string().min(1), name: z.string().min(1) };
const folder = z.string().min(1);

export const siteSkillArgs = {
  [SITE_SKILL_TOOLS.search]: z.object({ q: z.string().min(1).max(SITE_SKILL_SEARCH_MAX_QUERY) }),
  [SITE_SKILL_TOOLS.read]: z.object(existingSkill),
  [SITE_SKILL_TOOLS.activate]: z.object({ ...existingSkill, on: z.boolean() }),
  [SITE_SKILL_TOOLS.save]: z.object({ folder }),
  [SITE_SKILL_TOOLS.update]: z.object({ ...existingSkill, folder }),
  [SITE_SKILL_TOOLS.share]: z.object({
    ...existingSkill,
    sharing: z.discriminatedUnion('level', [
      z.object({ level: z.literal('private') }),
      z.object({
        level: z.literal('groups'),
        groups: z.array(z.string().min(1)).min(1).max(SITE_SKILL_SHARE_MAX_GROUPS),
      }),
      z.object({ level: z.literal('everyone') }),
    ]),
  }),
  [SITE_SKILL_TOOLS.versions]: z.object(existingSkill),
  [SITE_SKILL_TOOLS.restore]: z.object({ ...existingSkill, versionId: z.string().min(1) }),
};

export function siteSkillUrl(siteUrl: string, id: string): string {
  return `${siteUrl.replace(/\/+$/, '')}/#/skill/${encodeURIComponent(id)}`;
}
