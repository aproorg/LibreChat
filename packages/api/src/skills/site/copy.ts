import { SITE_SKILL_TOOLS, siteSkillArgs } from 'librechat-data-provider';
import type { SiteSkillClient } from './tools';
import { toSkillStatesRecord } from '~/skills/skillStates';
import { failure, listed } from './tools';

type Id = { toString(): string };

/** Database methods arrive from the caller; the shapes are the ones data-schemas returns. */
export interface SiteSkillCopyDeps {
  findSiteSkillCopy: (p: {
    authorId: string;
    siteSkillId: string;
  }) => Promise<{ _id: Id; sourceMetadata?: Record<string, unknown> } | null>;
  upsertSiteSkillCopy: (p: {
    authorId: string;
    siteSkillId: string;
    name: string;
    description: string;
    files: Array<{ path: string; content: string; binary: boolean }>;
    updatedAt: string;
  }) => Promise<{ _id: Id }>;
  findFeedSkillBySiteId: (siteSkillId: string) => Promise<{ _id: Id } | null>;
  getUserById: (
    userId: string,
    fields: string,
  ) => Promise<{ skillStates?: Map<string, boolean> | Record<string, boolean> } | null>;
  /** Must drop the auth user document cache, as data-schemas' `updateUser` does. */
  updateUser: (userId: string, data: { skillStates: Record<string, boolean> }) => Promise<unknown>;
}

const isDuplicateKey = (err: unknown) =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;

/**
 * Turns a site skill on for the person: reuses the company-feed skill that carries the site id
 * when they can see it, else keeps one read-only copy (refreshed when the site's `updatedAt`
 * moved), then sets the skill's state to on.
 */
export async function activateSiteSkill({
  args,
  client,
  siteUrl,
  userId,
  canView,
  deps,
}: {
  args: unknown;
  client: SiteSkillClient;
  siteUrl: string;
  userId: string;
  canView: (skillId: string) => Promise<boolean>;
  deps: SiteSkillCopyDeps;
}): Promise<string> {
  const parsed = siteSkillArgs[SITE_SKILL_TOOLS.activate].safeParse(args);
  if (!parsed.success) return JSON.stringify(failure('bad_request'));
  const { id, name } = parsed.data;
  const found = await client.read(id);
  if (!found.ok) return JSON.stringify(failure(found.error.code));
  const site = found.value;
  if (site.name !== name) return JSON.stringify(failure('name_mismatch'));

  const feed = await deps.findFeedSkillBySiteId(id);
  let skillId: string;
  if (feed && (await canView(feed._id.toString()))) {
    skillId = feed._id.toString();
  } else {
    const copy = await deps.findSiteSkillCopy({ authorId: userId, siteSkillId: id });
    if (copy && copy.sourceMetadata?.siteUpdatedAt === site.updatedAt) {
      skillId = copy._id.toString();
    } else {
      try {
        const saved = await deps.upsertSiteSkillCopy({
          authorId: userId,
          siteSkillId: id,
          name: site.name,
          description: site.description,
          files: site.files,
          updatedAt: site.updatedAt,
        });
        skillId = saved._id.toString();
      } catch (err) {
        if (isDuplicateKey(err)) return JSON.stringify(failure('name_taken_chat'));
        throw err;
      }
    }
  }

  const user = await deps.getUserById(userId, 'skillStates');
  const skillStates = { ...toSkillStatesRecord(user?.skillStates), [skillId]: true };
  await deps.updateUser(userId, { skillStates });
  return JSON.stringify({ ok: true, skill: { ...listed(siteUrl, site), active: true } });
}
