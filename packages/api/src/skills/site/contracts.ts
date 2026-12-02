import { z } from 'zod';
import { SITE_SKILL_DESCRIPTION_MAX, SITE_SKILL_SHARE_MAX_GROUPS } from 'librechat-data-provider';

export type SiteSkillId = string & { readonly __brand: 'SiteSkillId' };

export type SiteSkillErrorCode =
  | 'login_expired'
  | 'not_allowed'
  | 'not_found'
  | 'name_taken_own'
  | 'name_taken_other'
  | 'refused'
  | 'too_large'
  | 'folder_unreadable'
  | 'name_mismatch'
  | 'unknown_group'
  | 'bad_request'
  | 'store_unavailable';

export type SiteSkillResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: SiteSkillErrorCode; message?: string } };

const siteSkillId = z
  .string()
  .min(1)
  .transform((id) => id as SiteSkillId);

export const siteSkillFileSchema = z.object({
  path: z.string(),
  content: z.string(),
  binary: z.boolean(),
});
export type SiteSkillFile = z.infer<typeof siteSkillFileSchema>;

export const siteSkillSharingSchema = z.discriminatedUnion('level', [
  z.object({ level: z.literal('private') }),
  z.object({
    level: z.literal('groups'),
    groups: z.array(z.string().min(1).max(256)).max(SITE_SKILL_SHARE_MAX_GROUPS),
  }),
  z.object({ level: z.literal('everyone') }),
]);
export type SiteSkillSharing = z.infer<typeof siteSkillSharingSchema>;

export const siteGroupSchema = z.object({ id: z.string().min(1), name: z.string() });
export type SiteGroup = z.infer<typeof siteGroupSchema>;

export const siteSkillSummarySchema = z.object({
  id: siteSkillId,
  name: z.string(),
  description: z.string().min(1).max(SITE_SKILL_DESCRIPTION_MAX),
  ownerId: z.string(),
  ownerDisplayName: z.string(),
  visibility: z.enum(['draft', 'shared']),
  sharing: siteSkillSharingSchema,
  sharedGroups: z.array(siteGroupSchema).optional(),
  delivery: z.enum(['delivered', 'pending', 'failed']),
  updatedAt: z.string(),
});
export type SiteSkill = z.infer<typeof siteSkillSummarySchema>;

/** `files` is empty and the files arrive in `filesParts` pieces when the skill is paged. */
export const siteSkillReadSchema = siteSkillSummarySchema.extend({
  files: z.array(siteSkillFileSchema),
  filesParts: z.number().int().min(1).max(27).optional(),
  filesVersion: z.string().optional(),
});
export type SiteSkillRead = z.infer<typeof siteSkillReadSchema>;

export const siteSkillListSchema = z.array(siteSkillSummarySchema);
export const siteGroupListSchema = z.array(siteGroupSchema);
export const siteFilePartSchema = z.object({ data: z.string() });

export const siteSkillVersionSchema = z.object({
  id: z.string().min(1),
  savedAt: z.string(),
  savedByDisplayName: z.string(),
  cause: z.enum(['save', 'upload', 'restore']),
});
export type SiteSkillVersion = z.infer<typeof siteSkillVersionSchema>;
export const siteSkillVersionListSchema = z.array(siteSkillVersionSchema);
