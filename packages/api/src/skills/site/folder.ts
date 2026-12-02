import { z } from 'zod';
import { posix } from 'path';
import type { SiteSkillFile, SiteSkillResult } from './contracts';

export const SITE_FOLDER_ROOT = '/mnt/data';
export const SITE_FOLDER_MAX_FILES = 200;
export const SITE_FOLDER_MAX_BYTES = 5.5 * 1024 * 1024;

export type SandboxExec = (code: string) => Promise<{ stdout: string; stderr: string }>;

const listingSchema = z.union([
  z.object({ files: z.array(z.tuple([z.string(), z.number().int().min(0)])) }),
  z.object({ error: z.string() }),
]);
const readSchema = z.union([
  z.object({ files: z.array(z.tuple([z.string(), z.string()])) }),
  z.object({ error: z.string() }),
]);

const unreadable = (message: string): SiteSkillResult<never> => ({
  ok: false,
  error: { code: 'folder_unreadable', message },
});

const tooLarge = (message: string): SiteSkillResult<never> => ({
  ok: false,
  error: { code: 'too_large', message },
});

/** Strings are embedded as JSON literals (valid Python); the quoted heredoc keeps the shell out of it. */
const script = (body: string[]) => ["python3 - <<'PY'", ...body, 'PY'].join('\n');

const PRELUDE = [
  'import base64, json, os, sys',
  `base = os.path.realpath(${JSON.stringify(SITE_FOLDER_ROOT)})`,
  "skip = {'.git', '__pycache__', '.DS_Store'}",
  'def out(o):',
  '    print(json.dumps(o))',
  '    sys.exit(0)',
  'real = os.path.realpath(FOLDER)',
  "if not real.startswith(base + '/'):",
  "    out({'error': 'outside'})",
  'if not os.path.isdir(real):',
  "    out({'error': 'missing'})",
  'def confined(rel):',
  '    p = os.path.realpath(os.path.join(real, rel))',
  "    return p if p.startswith(real + '/') and os.path.isfile(p) else None",
];

const listCommand = (folder: string) =>
  script([
    `FOLDER = ${JSON.stringify(folder)}`,
    ...PRELUDE,
    'files = []',
    'for d, dirs, names in os.walk(real):',
    '    dirs[:] = sorted(x for x in dirs if x not in skip)',
    '    for n in sorted(names):',
    '        if n in skip:',
    '            continue',
    '        rel = os.path.relpath(os.path.join(d, n), real)',
    '        p = confined(rel)',
    '        if p is None:',
    "            out({'error': 'unreadable'})",
    '        files.append([rel, os.path.getsize(p)])',
    `        if len(files) > ${SITE_FOLDER_MAX_FILES}:`,
    "            out({'files': files})",
    "out({'files': files})",
  ]);

const readCommand = (folder: string, paths: string[]) =>
  script([
    `FOLDER = ${JSON.stringify(folder)}`,
    `PATHS = ${JSON.stringify(paths)}`,
    ...PRELUDE,
    'res = []',
    'for rel in PATHS:',
    '    p = confined(rel)',
    '    if p is None:',
    "        out({'error': 'unreadable'})",
    "    with open(p, 'rb') as f:",
    "        res.append([rel, base64.b64encode(f.read()).decode('ascii')])",
    "out({'files': res})",
  ]);

export function normalizeFolder(folder: string): string | null {
  if (folder.includes('\0') || !folder.startsWith('/')) {
    return null;
  }
  const normalized = posix.normalize(folder).replace(/\/+$/, '');
  return normalized.startsWith(`${SITE_FOLDER_ROOT}/`) ? normalized : null;
}

export function parseFolderListing(stdout: string): SiteSkillResult<Array<[string, number]>> {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return unreadable('The sandbox listing could not be read.');
  }
  const parsed = listingSchema.safeParse(json);
  if (!parsed.success || 'error' in parsed.data) {
    return unreadable('The folder could not be listed in the sandbox.');
  }
  return { ok: true, value: parsed.data.files };
}

function toFile(path: string, b64: string): SiteSkillFile {
  const bytes = Buffer.from(b64, 'base64');
  if (!bytes.includes(0)) {
    try {
      const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return { path, content, binary: false };
    } catch {
      /* not UTF-8: sent as binary */
    }
  }
  return { path, content: b64, binary: true };
}

export async function readSandboxFolder({
  folder,
  exec: sandbox,
}: {
  folder: string;
  exec: SandboxExec;
}): Promise<SiteSkillResult<SiteSkillFile[]>> {
  const safe = normalizeFolder(folder);
  if (safe == null) {
    return unreadable(`The folder must be inside ${SITE_FOLDER_ROOT}/.`);
  }

  const listing = parseFolderListing((await sandbox(listCommand(safe))).stdout);
  if (!listing.ok) {
    return listing;
  }
  const entries = listing.value;
  if (entries.length === 0) {
    return unreadable('The folder has no files.');
  }
  if (entries.length > SITE_FOLDER_MAX_FILES) {
    return tooLarge(`The folder has more than ${SITE_FOLDER_MAX_FILES} files.`);
  }
  if (entries.reduce((sum, [, size]) => sum + size, 0) > SITE_FOLDER_MAX_BYTES) {
    return tooLarge('The folder is too large to save in one request.');
  }

  const read = await sandbox(
    readCommand(
      safe,
      entries.map(([path]) => path),
    ),
  );
  let json: unknown;
  try {
    json = JSON.parse(read.stdout);
  } catch {
    return unreadable('The sandbox files could not be read.');
  }
  const parsed = readSchema.safeParse(json);
  if (!parsed.success || 'error' in parsed.data) {
    return unreadable('The sandbox files could not be read.');
  }
  const files = parsed.data.files.map(([path, b64]) => toFile(path, b64));
  if (Buffer.byteLength(JSON.stringify(files), 'utf8') > SITE_FOLDER_MAX_BYTES) {
    return tooLarge('The folder is too large to save in one request.');
  }
  return { ok: true, value: files };
}
