import { z } from 'zod';
import { SITE_SKILL_SHARE_MAX_GROUPS } from 'librechat-data-provider';

export type SiteSkillId = string & { readonly __brand: 'SiteSkillId' };

export type SiteSkillErrorCode =
  | 'login_expired'
  | 'not_allowed'
  | 'not_found'
  | 'name_taken_own'
  | 'name_taken_other'
  | 'name_taken_chat'
  | 'skill_states_full'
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

type Schema<T> = z.ZodType<T, z.ZodTypeDef, unknown>;

export type SiteSkillFile = { path: string; content: string; binary: boolean };
export type SiteSkillSharing =
  | { level: 'private' }
  | { level: 'groups'; groups: string[] }
  | { level: 'everyone' };
export type SiteGroup = { id: string; name: string };
export type SiteSkill = {
  id: SiteSkillId;
  name: string;
  description: string;
  ownerId: string;
  ownerDisplayName: string;
  visibility?: string;
  sharing: SiteSkillSharing;
  sharedGroups?: SiteGroup[];
  delivery?: string;
  updatedAt: string;
};
/** `files` is empty and the files arrive in `filesParts` pieces when the skill is paged. */
export type SiteSkillRead = SiteSkill & {
  files: SiteSkillFile[];
  filesParts?: number;
  filesVersion?: string;
};
export type SiteSkillVersion = {
  id: string;
  savedAt: string;
  savedByDisplayName: string;
  cause: 'save' | 'upload' | 'restore';
};

export const siteSkillFileSchema: Schema<SiteSkillFile> = z.object({
  path: z.string(),
  content: z.string(),
  binary: z.boolean(),
});

export const siteSkillSharingSchema: Schema<SiteSkillSharing> = z.discriminatedUnion('level', [
  z.object({ level: z.literal('private') }),
  z.object({
    level: z.literal('groups'),
    groups: z.array(z.string().min(1).max(256)).max(SITE_SKILL_SHARE_MAX_GROUPS),
  }),
  z.object({ level: z.literal('everyone') }),
]);

export const siteGroupSchema: Schema<SiteGroup> = z.object({
  id: z.string().min(1),
  name: z.string(),
});

const siteSkillSummaryShape = {
  id: siteSkillId,
  name: z.string(),
  description: z.string(),
  ownerId: z.string(),
  ownerDisplayName: z.string(),
  visibility: z.string().optional(),
  sharing: siteSkillSharingSchema,
  sharedGroups: z.array(siteGroupSchema).optional(),
  delivery: z.string().optional(),
  updatedAt: z.string(),
};
export const siteSkillSummarySchema: Schema<SiteSkill> = z.object(siteSkillSummaryShape);

export const siteSkillReadSchema: Schema<SiteSkillRead> = z.object({
  ...siteSkillSummaryShape,
  files: z.array(siteSkillFileSchema),
  filesParts: z.number().int().min(1).max(27).optional(),
  filesVersion: z.string().optional(),
});

export const siteSkillListSchema: Schema<SiteSkill[]> = z.array(siteSkillSummarySchema);
export const siteGroupListSchema: Schema<SiteGroup[]> = z.array(siteGroupSchema);
export const siteFilePartSchema: Schema<{ data: string }> = z.object({ data: z.string() });

export const siteSkillVersionSchema: Schema<SiteSkillVersion> = z.object({
  id: z.string().min(1),
  savedAt: z.string(),
  savedByDisplayName: z.string(),
  cause: z.enum(['save', 'upload', 'restore']),
});
export const siteSkillVersionListSchema: Schema<SiteSkillVersion[]> =
  z.array(siteSkillVersionSchema);
