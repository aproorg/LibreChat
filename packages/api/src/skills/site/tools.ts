import {
  SITE_SKILL_TOOLS,
  SITE_SKILL_SEARCH_MAX_QUERY,
  siteSkillArgs,
  siteSkillUrl,
} from 'librechat-data-provider';
import type { LCTool } from '@librechat/agents';
import type { SiteSkill, SiteSkillResult, SiteSkillErrorCode } from './contracts';
import type { createSkillsSiteClient } from './client';
import { readSandboxFolder } from './folder';

export type SiteSkillClient = ReturnType<typeof createSkillsSiteClient>;
export type SiteSkillReadToolName = typeof SITE_SKILL_TOOLS.search | typeof SITE_SKILL_TOOLS.read;

const SEARCH_CAP = 25;

export interface SkillsSiteConfig {
  apiUrl: string;
  siteUrl: string;
}

export function readSkillsSiteConfig(env: {
  SKILLS_API_URL?: string;
  SKILLS_SITE_URL?: string;
}): SkillsSiteConfig | null {
  const { SKILLS_API_URL: apiUrl, SKILLS_SITE_URL: siteUrl } = env;
  return apiUrl && siteUrl ? { apiUrl, siteUrl } : null;
}

export function isSiteSkillReadTool(name: string): name is SiteSkillReadToolName {
  return name === SITE_SKILL_TOOLS.search || name === SITE_SKILL_TOOLS.read;
}

const SEARCH_DEF: LCTool = Object.freeze({
  name: SITE_SKILL_TOOLS.search,
  toolType: 'builtin',
  description:
    "Search the skills site for skills by words (the skill name or when to use it). Returns at most 25 matches, the signed-in person's own skills first. Use this when the person asks whether a skill exists for something.",
  parameters: Object.freeze({
    type: 'object',
    properties: {
      q: {
        type: 'string',
        minLength: 1,
        maxLength: SITE_SKILL_SEARCH_MAX_QUERY,
        description: 'Words to look for, such as "offers" or "pricing".',
      },
    },
    required: ['q'],
  }) as LCTool['parameters'],
}) as LCTool;

const READ_DEF: LCTool = Object.freeze({
  name: SITE_SKILL_TOOLS.read,
  toolType: 'builtin',
  description:
    'Read one skill from the skills site with all of its files. Pass the id and name exactly as a search returned them.',
  parameters: Object.freeze({
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'The skill id from a search result.' },
      name: { type: 'string', minLength: 1, description: 'The skill name from the same result.' },
    },
    required: ['id', 'name'],
  }) as LCTool['parameters'],
}) as LCTool;

const ACTIVATE_DEF: LCTool = Object.freeze({
  name: SITE_SKILL_TOOLS.activate,
  toolType: 'builtin',
  description:
    "Turn one skill from the skills site on or off in the person's skill list, for every new chat. Pass the id and name exactly as a search returned them, and on true to turn it on or false to turn it off.",
  parameters: Object.freeze({
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'The skill id from a search result.' },
      name: { type: 'string', minLength: 1, description: 'The skill name from the same result.' },
      on: { type: 'boolean', description: 'true turns the skill on, false turns it off.' },
    },
    required: ['id', 'name', 'on'],
  }) as LCTool['parameters'],
}) as LCTool;

const SAVE_DEF: LCTool = Object.freeze({
  name: SITE_SKILL_TOOLS.save,
  toolType: 'builtin',
  description:
    'Save a skill folder from the code sandbox to the skills site as a new private draft, and return its link. The folder must be under /mnt/data and hold SKILL.md.',
  parameters: Object.freeze({
    type: 'object',
    properties: {
      folder: {
        type: 'string',
        minLength: 1,
        description: 'The sandbox folder, such as /mnt/data/offers.',
      },
    },
    required: ['folder'],
  }) as LCTool['parameters'],
}) as LCTool;

const UPDATE_DEF: LCTool = Object.freeze({
  name: SITE_SKILL_TOOLS.update,
  toolType: 'builtin',
  description:
    "Replace one of the person's skills on the skills site with a folder from the code sandbox. The person approves it first. Pass the id and name exactly as a search returned them; the folder must be under /mnt/data and hold SKILL.md.",
  parameters: Object.freeze({
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'The skill id from a search result.' },
      name: { type: 'string', minLength: 1, description: 'The skill name from the same result.' },
      folder: {
        type: 'string',
        minLength: 1,
        description: 'The sandbox folder, such as /mnt/data/offers.',
      },
    },
    required: ['id', 'name', 'folder'],
  }) as LCTool['parameters'],
}) as LCTool;

export function getSiteSkillActivateToolDefinition(): LCTool {
  return ACTIVATE_DEF;
}

export function getSiteSkillSaveToolDefinition(): LCTool {
  return SAVE_DEF;
}

export function getSiteSkillUpdateToolDefinition(): LCTool {
  return UPDATE_DEF;
}

export function getSiteSkillToolDefinitions(): LCTool[] {
  return [SEARCH_DEF, READ_DEF];
}

export const HINTS: Record<SiteSkillErrorCode, string> = {
  login_expired: 'The person must sign in again before the skills site can be used.',
  not_allowed: 'The person is not allowed to see this skill.',
  not_found: 'No such skill. Search again and use the id and name from a result.',
  name_taken_own: 'The person already has a skill with this name.',
  name_taken_other: 'Another person already has a skill with this name.',
  name_taken_chat:
    'The person already has a chat skill with this name. Rename or delete that skill, then turn this one on again.',
  skill_states_full:
    'The person has too many skills turned on or off. Ask them to clear some in their skill list.',
  refused: 'The skills site refused the files.',
  too_large: 'The skill is too large for the skills site.',
  folder_unreadable: 'The folder could not be read.',
  name_mismatch: 'The name does not match the id. Search again and use both from one result.',
  unknown_group: 'No single group has that name.',
  bad_request: 'The arguments are invalid. Check them against the tool definition.',
  store_unavailable: 'The skills site is not answering. Try again later.',
};

export const failure = (
  code: SiteSkillErrorCode,
  hint: string = HINTS[code],
): { ok: false; code: SiteSkillErrorCode; hint: string } => ({ ok: false, code, hint });

export const listed = (
  siteUrl: string,
  s: SiteSkill,
): Pick<SiteSkill, 'id' | 'name' | 'description' | 'ownerDisplayName' | 'sharing'> & {
  url: string;
} => ({
  id: s.id,
  name: s.name,
  description: s.description,
  ownerDisplayName: s.ownerDisplayName,
  sharing: s.sharing,
  url: siteSkillUrl(siteUrl, s.id),
});

/** Used while the site has no search call: own skills first, then shared ones not already listed. */
async function searchLocally(
  client: SiteSkillClient,
  q: string,
): Promise<SiteSkillResult<SiteSkill[]>> {
  const [mine, shared] = await Promise.all([client.list('mine'), client.list('shared')]);
  if (!mine.ok) return mine;
  if (!shared.ok) return shared;
  const own = new Set(mine.value.map((s) => s.id));
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = [...mine.value, ...shared.value.filter((s) => !own.has(s.id))].filter((s) => {
    const text = `${s.name} ${s.description}`.toLowerCase();
    return terms.some((t) => text.includes(t));
  });
  return { ok: true, value: matches };
}

async function search(client: SiteSkillClient, siteUrl: string, args: unknown) {
  const parsed = siteSkillArgs[SITE_SKILL_TOOLS.search].safeParse(args);
  if (!parsed.success) return failure('bad_request');
  let found = await client.search(parsed.data.q);
  if (!found.ok && found.error.code === 'not_found') {
    found = await searchLocally(client, parsed.data.q);
  }
  if (!found.ok) return failure(found.error.code);
  return { ok: true, skills: found.value.slice(0, SEARCH_CAP).map((s) => listed(siteUrl, s)) };
}

async function read(client: SiteSkillClient, siteUrl: string, args: unknown) {
  const parsed = siteSkillArgs[SITE_SKILL_TOOLS.read].safeParse(args);
  if (!parsed.success) return failure('bad_request');
  const found = await client.read(parsed.data.id);
  if (!found.ok) return failure(found.error.code);
  if (found.value.name !== parsed.data.name) return failure('name_mismatch');
  // Binary bytes would only fill the model's context; the path and flag are what it can use.
  const files = found.value.files.map((f) => (f.binary ? { path: f.path, binary: true } : f));
  return { ok: true, skill: { ...listed(siteUrl, found.value), files } };
}

/** Returns the JSON text the model reads and the tool card parses. */
export async function handleSiteSkillToolCall({
  name,
  args,
  client,
  siteUrl,
}: {
  name: SiteSkillReadToolName;
  args: unknown;
  client: SiteSkillClient;
  siteUrl: string;
}): Promise<string> {
  const result =
    name === SITE_SKILL_TOOLS.search
      ? await search(client, siteUrl, args)
      : await read(client, siteUrl, args);
  return JSON.stringify(result);
}

/** Returns null when the code API is not configured. */
export type SiteSkillSandboxExec = (
  code: string,
) => Promise<{ stdout: string; stderr: string } | null>;

// An empty reply fails the folder parse, which is how an unset code API becomes folder_unreadable.
const readFolder = (folder: string, exec: SiteSkillSandboxExec) =>
  readSandboxFolder({
    folder,
    exec: async (code) => (await exec(code)) ?? { stdout: '', stderr: '' },
  });

/** Reads the sandbox folder and imports it as a private draft; returns the JSON text the model reads. */
export async function handleSiteSkillSave({
  args,
  client,
  siteUrl,
  exec,
}: {
  args: unknown;
  client: SiteSkillClient;
  siteUrl: string;
  exec: SiteSkillSandboxExec;
}): Promise<string> {
  const parsed = siteSkillArgs[SITE_SKILL_TOOLS.save].safeParse(args);
  if (!parsed.success) return JSON.stringify(failure('bad_request'));
  const files = await readFolder(parsed.data.folder, exec);
  if (!files.ok) return JSON.stringify(failure(files.error.code));
  const saved = await client.importSkill(files.value);
  if (!saved.ok) return JSON.stringify(failure(saved.error.code));
  return JSON.stringify({ ok: true, skill: listed(siteUrl, saved.value) });
}

/** Replaces a skill's files with the sandbox folder once the id and name agree; runs only after approval. */
export async function handleSiteSkillUpdate({
  args,
  client,
  siteUrl,
  exec,
}: {
  args: unknown;
  client: SiteSkillClient;
  siteUrl: string;
  exec: SiteSkillSandboxExec;
}): Promise<string> {
  const parsed = siteSkillArgs[SITE_SKILL_TOOLS.update].safeParse(args);
  if (!parsed.success) return JSON.stringify(failure('bad_request'));
  const { id, name, folder } = parsed.data;
  const current = await client.read(id);
  if (!current.ok) return JSON.stringify(failure(current.error.code));
  if (current.value.name !== name) return JSON.stringify(failure('name_mismatch'));
  const files = await readFolder(folder, exec);
  if (!files.ok) return JSON.stringify(failure(files.error.code));
  const saved = await client.update(id, files.value);
  if (!saved.ok) return JSON.stringify(failure(saved.error.code));
  return JSON.stringify({ ok: true, skill: listed(siteUrl, saved.value) });
}
