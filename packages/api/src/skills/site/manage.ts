import {
  SITE_SKILL_TOOLS,
  SITE_SKILL_SHARE_MAX_GROUPS,
  siteSkillArgs,
} from 'librechat-data-provider';
import type { LCTool } from '@librechat/agents';
import type { SiteSkillRead, SiteSkillSharing } from './contracts';
import type { SiteSkillClient } from './tools';
import { HINTS, failure, listed } from './tools';

const existingSkillProps = {
  id: { type: 'string', minLength: 1, description: 'The skill id from a search result.' },
  name: { type: 'string', minLength: 1, description: 'The skill name from the same result.' },
};

const SHARE_DEF: LCTool = Object.freeze({
  name: SITE_SKILL_TOOLS.share,
  toolType: 'builtin',
  description:
    "Change who can see one of the person's skills on the skills site: only them, the named groups, or everyone. The person approves it first. Pass the id and name exactly as a search returned them, and groups by name.",
  parameters: Object.freeze({
    type: 'object',
    properties: {
      ...existingSkillProps,
      sharing: {
        type: 'object',
        properties: {
          level: { type: 'string', enum: ['private', 'groups', 'everyone'] },
          groups: {
            type: 'array',
            minItems: 1,
            maxItems: SITE_SKILL_SHARE_MAX_GROUPS,
            items: { type: 'string', minLength: 1 },
            description: 'Group names, only with level "groups".',
          },
        },
        required: ['level'],
      },
    },
    required: ['id', 'name', 'sharing'],
  }) as LCTool['parameters'],
}) as LCTool;

const VERSIONS_DEF: LCTool = Object.freeze({
  name: SITE_SKILL_TOOLS.versions,
  toolType: 'builtin',
  description:
    'List the saved versions of one skill on the skills site, newest first. Pass the id and name exactly as a search returned them.',
  parameters: Object.freeze({
    type: 'object',
    properties: existingSkillProps,
    required: ['id', 'name'],
  }) as LCTool['parameters'],
}) as LCTool;

const RESTORE_DEF: LCTool = Object.freeze({
  name: SITE_SKILL_TOOLS.restore,
  toolType: 'builtin',
  description:
    "Restore one of the person's skills on the skills site to an earlier version. The person approves it first. Pass the id and name exactly as a search returned them, and a version id from the versions list.",
  parameters: Object.freeze({
    type: 'object',
    properties: {
      ...existingSkillProps,
      versionId: { type: 'string', minLength: 1, description: 'The version id to restore.' },
    },
    required: ['id', 'name', 'versionId'],
  }) as LCTool['parameters'],
}) as LCTool;

export function getSiteSkillShareToolDefinition(): LCTool {
  return SHARE_DEF;
}

export function getSiteSkillRestoreToolDefinition(): LCTool {
  return RESTORE_DEF;
}

export function getSiteSkillVersionsToolDefinition(): LCTool {
  return VERSIONS_DEF;
}

/** The failure to answer with when the id is gone or the name is not the id's; null when they agree. */
async function checkIdentity(client: SiteSkillClient, id: string, name: string) {
  const current = await client.read(id);
  if (!current.ok) return failure(current.error.code);
  return current.value.name === name ? null : failure('name_mismatch');
}

const changed = (siteUrl: string, s: SiteSkillRead) => ({
  ok: true,
  skill: { ...listed(siteUrl, s), sharedGroups: s.sharedGroups },
});

/** A name that is not exactly one group's name counts as unknown, so no group is guessed. */
async function resolveGroups(client: SiteSkillClient, names: string[]) {
  const all = await client.groups();
  if (!all.ok) return failure(all.error.code);
  const ids = new Set<string>();
  const unknown: string[] = [];
  for (const wanted of names) {
    const hits = all.value.filter((g) => g.name === wanted);
    if (hits.length === 1) ids.add(hits[0].id);
    else unknown.push(wanted);
  }
  if (unknown.length === 0) return [...ids];
  const existing = [...new Set(all.value.map((g) => g.name))].join(', ');
  return failure(
    'unknown_group',
    `${HINTS.unknown_group} Unknown: ${unknown.join(', ')}. Existing groups: ${existing}`,
  );
}

/** Resolves group names to ids once the id and name agree; runs only after approval. */
export async function handleSiteSkillShare({
  args,
  client,
  siteUrl,
}: {
  args: unknown;
  client: SiteSkillClient;
  siteUrl: string;
}): Promise<string> {
  const parsed = siteSkillArgs[SITE_SKILL_TOOLS.share].safeParse(args);
  if (!parsed.success) return JSON.stringify(failure('bad_request'));
  const { id, name, sharing } = parsed.data;
  const refused = await checkIdentity(client, id, name);
  if (refused) return JSON.stringify(refused);
  let target: SiteSkillSharing;
  if (sharing.level === 'groups') {
    const groups = await resolveGroups(client, sharing.groups);
    if (!Array.isArray(groups)) return JSON.stringify(groups);
    target = { level: 'groups', groups };
  } else {
    target = sharing;
  }
  const saved = await client.share(id, target);
  if (!saved.ok) return JSON.stringify(failure(saved.error.code));
  return JSON.stringify(changed(siteUrl, saved.value));
}

export async function handleSiteSkillVersions({
  args,
  client,
}: {
  args: unknown;
  client: SiteSkillClient;
  siteUrl?: string;
}): Promise<string> {
  const parsed = siteSkillArgs[SITE_SKILL_TOOLS.versions].safeParse(args);
  if (!parsed.success) return JSON.stringify(failure('bad_request'));
  const { id, name } = parsed.data;
  const refused = await checkIdentity(client, id, name);
  if (refused) return JSON.stringify(refused);
  const found = await client.versions(id);
  if (!found.ok) return JSON.stringify(failure(found.error.code));
  return JSON.stringify({ ok: true, versions: found.value });
}

/** Restores one saved version once the id and name agree; runs only after approval. */
export async function handleSiteSkillRestore({
  args,
  client,
  siteUrl,
}: {
  args: unknown;
  client: SiteSkillClient;
  siteUrl: string;
}): Promise<string> {
  const parsed = siteSkillArgs[SITE_SKILL_TOOLS.restore].safeParse(args);
  if (!parsed.success) return JSON.stringify(failure('bad_request'));
  const { id, name, versionId } = parsed.data;
  const refused = await checkIdentity(client, id, name);
  if (refused) return JSON.stringify(refused);
  const saved = await client.restore(id, versionId);
  if (!saved.ok) return JSON.stringify(failure(saved.error.code));
  return JSON.stringify(changed(siteUrl, saved.value));
}
