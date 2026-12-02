import { SITE_SKILL_TOOLS, siteSkillArgs } from 'librechat-data-provider';
import type { SiteSkillRead } from './contracts';
import type { SiteSkillClient } from './tools';
import { MAX_SKILL_STATES } from '~/skills/skillStates';
import { deleteSkillWithRetry } from '~/skills/cleanup';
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
  /** Grants the person SKILL_OWNER on the copy; run-time lookup is ACL based. Idempotent. */
  grantOwner: (skillId: string) => Promise<unknown>;
  /** Removes a copy whose owner grant failed, so no unreachable row is left behind. */
  deleteSkill: Parameters<typeof deleteSkillWithRetry>[0];
  /**
   * Sets one skill-state key without rewriting the map, drops the auth user document cache, and
   * answers `skill_states_full` when a new key would pass `maxEntries` and `user_not_found` when
   * the user is gone.
   */
  setSkillState: (
    userId: string,
    skillId: string,
    active: boolean,
    maxEntries: number,
  ) => Promise<SetSkillStateResult>;
}

type SetSkillStateResult =
  | { ok: true }
  | { ok: false; error: { code: 'skill_states_full' | 'user_not_found' } };

/** The cap is the one failure the model can act on; a missing user is an invariant violation. */
async function setState(
  deps: Pick<SiteSkillCopyDeps, 'setSkillState'>,
  userId: string,
  skillId: string,
  active: boolean,
): Promise<'ok' | 'full'> {
  const result = await deps.setSkillState(userId, skillId, active, MAX_SKILL_STATES);
  if (result.ok) return 'ok';
  if (result.error.code === 'skill_states_full') return 'full';
  throw new Error(`Cannot set skill state: ${result.error.code}`);
}

const isDuplicateKey = (err: unknown) =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 11000;

/**
 * Turns a site skill on for the person: reuses the company-feed skill that carries the site id
 * when they can see it, else keeps one read-only copy (refreshed when the site's `updatedAt`
 * moved), then sets the skill's state to on, or to off when `on` is false (no copy is made for that).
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
  const { id, name, on } = parsed.data;
  if (!on) return turnOff({ id, name, userId, canView, deps });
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
        skillId = (await upsertCopy(deps, userId, site))._id.toString();
        await grantCopyOwner(deps, skillId, copy == null);
      } catch (err) {
        if (isDuplicateKey(err)) return JSON.stringify(failure('name_taken_chat'));
        throw err;
      }
    }
  }

  if ((await setState(deps, userId, skillId, true)) === 'full') {
    return JSON.stringify(failure('skill_states_full'));
  }
  return JSON.stringify({ ok: true, skill: { ...listed(siteUrl, site), active: true } });
}

/** A grant that fails on a brand-new copy deletes it again; an existing copy keeps its earlier grant. */
async function grantCopyOwner(
  deps: Pick<SiteSkillCopyDeps, 'grantOwner' | 'deleteSkill'>,
  skillId: string,
  isNew: boolean,
): Promise<void> {
  try {
    await deps.grantOwner(skillId);
  } catch (err) {
    if (isNew) await deleteSkillWithRetry(deps.deleteSkill, skillId).catch(() => undefined);
    throw err;
  }
}

const upsertCopy = (
  deps: Pick<SiteSkillCopyDeps, 'upsertSiteSkillCopy'>,
  userId: string,
  site: SiteSkillRead,
) =>
  deps.upsertSiteSkillCopy({
    authorId: userId,
    siteSkillId: site.id,
    name: site.name,
    description: site.description,
    files: site.files,
    updatedAt: site.updatedAt,
  });

/** Turns off every skill the person has for the site id (their copy and the visible feed skill); with none stored there is nothing to turn off. */
async function turnOff({
  id,
  name,
  userId,
  canView,
  deps,
}: {
  id: string;
  name: string;
  userId: string;
  canView: (skillId: string) => Promise<boolean>;
  deps: SiteSkillCopyDeps;
}): Promise<string> {
  const [feed, copy] = await Promise.all([
    deps.findFeedSkillBySiteId(id),
    deps.findSiteSkillCopy({ authorId: userId, siteSkillId: id }),
  ]);
  const targets = [copy];
  if (feed && (await canView(feed._id.toString()))) targets.push(feed);
  for (const target of targets) {
    if (target && (await setState(deps, userId, target._id.toString(), false)) === 'full') {
      return JSON.stringify(failure('skill_states_full'));
    }
  }
  return JSON.stringify({ ok: true, skill: { id, name, active: false } });
}

export type SiteSkillRefresh = 'rewritten' | 'current' | 'gone';

/**
 * Rewrites a turned-on site copy when the site's `updatedAt` moved, so a run uses current files
 * ('rewritten'). When the site answers not_found or not_allowed the skill is turned off for the
 * person and 'gone' tells the caller to refuse it. Any other failure, or a name now taken, leaves
 * the stored copy in use ('current'); feed-mirrored skills (source 'github') are never touched here.
 */
export async function refreshSiteSkillCopy({
  skill,
  client,
  userId,
  deps,
}: {
  skill: { _id: Id; source?: string; sourceMetadata?: Record<string, unknown> };
  client: SiteSkillClient;
  userId: string;
  deps: Pick<SiteSkillCopyDeps, 'findSiteSkillCopy' | 'upsertSiteSkillCopy' | 'setSkillState'>;
}): Promise<SiteSkillRefresh> {
  const siteSkillId = skill.sourceMetadata?.siteSkillId;
  if (skill.source !== 'site' || typeof siteSkillId !== 'string') return 'current';
  const found = await client.read(siteSkillId);
  if (!found.ok) {
    if (found.error.code !== 'not_found' && found.error.code !== 'not_allowed') return 'current';
    await setState(deps, userId, skill._id.toString(), false);
    return 'gone';
  }
  if (found.value.updatedAt === skill.sourceMetadata?.siteUpdatedAt) return 'current';
  const own = await deps.findSiteSkillCopy({ authorId: userId, siteSkillId });
  if (own?._id.toString() !== skill._id.toString()) return 'current';
  try {
    await upsertCopy(deps, userId, found.value);
  } catch (err) {
    if (isDuplicateKey(err)) return 'current';
    throw err;
  }
  return 'rewritten';
}
