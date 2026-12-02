import { z } from 'zod';
import type { AxiosInstance, AxiosResponse } from 'axios';
import type {
  SiteSkillId,
  SiteSkillFile,
  SiteSkillResult,
  SiteSkillSharing,
  SiteSkillErrorCode,
} from './contracts';
import {
  siteGroupListSchema,
  siteFilePartSchema,
  siteSkillFileSchema,
  siteSkillListSchema,
  siteSkillReadSchema,
  siteSkillVersionListSchema,
} from './contracts';
import { parseSkillMarkdown } from '../parse';

const TIMEOUT_MS = 15000;
const MESSAGE_MAX = 500;

export type SiteSkillHttp = Pick<AxiosInstance, 'request'>;

export interface SkillsSiteClientDeps {
  apiUrl: string;
  getIdToken: (opts: { forceRefresh: boolean }) => Promise<string | null | undefined>;
  http: SiteSkillHttp;
}

const filesSchema = z.array(siteSkillFileSchema);
const failureBody = z.object({ message: z.string().optional() });

const fail = (code: SiteSkillErrorCode, message?: string): SiteSkillResult<never> => ({
  ok: false,
  error: message === undefined ? { code } : { code, message },
});

const statusCode = (status: number): SiteSkillErrorCode => {
  if (status === 401) return 'login_expired';
  if (status === 403) return 'not_allowed';
  if (status === 404) return 'not_found';
  if (status === 409) return 'name_taken_other';
  if (status === 413) return 'too_large';
  if (status === 400 || status === 422) return 'refused';
  return 'store_unavailable';
};

const frontmatterName = (files: SiteSkillFile[]): string | undefined => {
  const main = files.find((f) => f.path === 'SKILL.md');
  return main ? parseSkillMarkdown(main.content).name || undefined : undefined;
};

const skillPath = (id: SiteSkillId | string) => `/skills/${encodeURIComponent(id)}`;

function createCaller({ apiUrl, getIdToken, http }: SkillsSiteClientDeps) {
  const base = apiUrl.replace(/\/+$/, '');

  async function send(
    method: string,
    path: string,
    data: unknown,
    forceRefresh: boolean,
  ): Promise<{ res: AxiosResponse; token: string } | 'no_token' | 'unreachable'> {
    let token: string | null | undefined;
    try {
      token = await getIdToken({ forceRefresh });
    } catch {
      return 'no_token';
    }
    if (!token) return 'no_token';
    try {
      const res = await http.request({
        method,
        url: `${base}${path}`,
        data,
        timeout: TIMEOUT_MS,
        headers: { Authorization: `Bearer ${token}` },
        maxRedirects: 0,
        validateStatus: () => true,
      });
      return { res, token };
    } catch {
      return 'unreachable';
    }
  }

  /** `takenName`, when given, tells a 409 on the person's own name apart from someone else's. */
  async function call<S extends z.ZodType>(
    schema: S,
    method: string,
    path: string,
    body?: unknown,
    takenName?: string,
  ): Promise<SiteSkillResult<z.output<S>>> {
    let sentTo = await send(method, path, body, false);
    if (typeof sentTo !== 'string' && sentTo.res.status === 401) {
      sentTo = await send(method, path, body, true);
    }
    if (sentTo === 'no_token') return fail('login_expired');
    if (sentTo === 'unreachable') return fail('store_unavailable');
    const { res, token } = sentTo;
    if (res.status < 200 || res.status >= 300) {
      if (res.status === 409 && takenName) {
        const mine = await call(siteSkillListSchema, 'GET', '/skills?scope=mine');
        if (mine.ok && mine.value.some((s) => s.name === takenName)) return fail('name_taken_own');
      }
      const code = statusCode(res.status);
      const parsed = failureBody.safeParse(res.data);
      const message = parsed.success ? parsed.data.message : undefined;
      const safe = message?.split(token).join('');
      return fail(code, code === 'refused' ? safe?.slice(0, MESSAGE_MAX) : undefined);
    }
    const parsed = schema.safeParse(res.data);
    return parsed.success ? { ok: true, value: parsed.data } : fail('store_unavailable');
  }

  return call;
}

type Call = ReturnType<typeof createCaller>;

async function readSkill(call: Call, id: SiteSkillId | string) {
  const first = await call(siteSkillReadSchema, 'GET', skillPath(id));
  if (!first.ok || first.value.filesParts === undefined) return first;
  const { filesParts, filesVersion = '' } = first.value;
  const pieces: Buffer[] = [];
  for (let k = 0; k < filesParts; k++) {
    const part = await call(
      siteFilePartSchema,
      'GET',
      `${skillPath(id)}/files/parts/${k}?version=${encodeURIComponent(filesVersion)}`,
    );
    if (!part.ok) return part;
    pieces.push(Buffer.from(part.value.data, 'base64'));
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(pieces));
    const files = filesSchema.parse(JSON.parse(text));
    return { ok: true, value: { ...first.value, files } } as const;
  } catch {
    return fail('store_unavailable');
  }
}

type Reply<S extends z.ZodType> = Promise<SiteSkillResult<z.output<S>>>;
type SkillReply = Reply<typeof siteSkillReadSchema>;

export interface SkillsSiteClient {
  search: (q: string) => Reply<typeof siteSkillListSchema>;
  list: (scope: 'mine' | 'shared') => Reply<typeof siteSkillListSchema>;
  read: (id: SiteSkillId | string) => SkillReply;
  importSkill: (files: SiteSkillFile[]) => SkillReply;
  update: (id: SiteSkillId | string, files: SiteSkillFile[]) => SkillReply;
  share: (id: SiteSkillId | string, sharing: SiteSkillSharing) => SkillReply;
  groups: () => Reply<typeof siteGroupListSchema>;
  versions: (id: SiteSkillId | string) => Reply<typeof siteSkillVersionListSchema>;
  restore: (id: SiteSkillId | string, versionId: string) => SkillReply;
}

export function createSkillsSiteClient(deps: SkillsSiteClientDeps): SkillsSiteClient {
  const call = createCaller(deps);

  return {
    search: (q: string) =>
      call(siteSkillListSchema, 'GET', `/search/skills?q=${encodeURIComponent(q)}`),
    list: (scope: 'mine' | 'shared') => call(siteSkillListSchema, 'GET', `/skills?scope=${scope}`),
    read: (id: SiteSkillId | string) => readSkill(call, id),
    importSkill: (files: SiteSkillFile[]) =>
      call(siteSkillReadSchema, 'POST', '/skills/import', { files }, frontmatterName(files)),
    update: (id: SiteSkillId | string, files: SiteSkillFile[]) =>
      call(siteSkillReadSchema, 'PUT', skillPath(id), { files, cause: 'save' }),
    share: (id: SiteSkillId | string, sharing: SiteSkillSharing) =>
      call(siteSkillReadSchema, 'PUT', `${skillPath(id)}/sharing`, sharing),
    groups: () => call(siteGroupListSchema, 'GET', '/groups'),
    versions: (id: SiteSkillId | string) =>
      call(siteSkillVersionListSchema, 'GET', `${skillPath(id)}/versions`),
    restore: (id: SiteSkillId | string, versionId: string) =>
      call(siteSkillReadSchema, 'POST', `${skillPath(id)}/restore`, { versionId }),
  };
}
