import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'fs';
import {
  SITE_FOLDER_MAX_BYTES,
  normalizeFolder,
  parseFolderListing,
  readSandboxFolder,
} from './folder';

/** Runs the generated command in real bash with /mnt/data pointed at a temp dir. */
let root: string;
let calls: string[];
const run = async (code: string) => {
  calls.push(code);
  const stdout = execFileSync('bash', ['-c', code.split('/mnt/data').join(root)], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return { stdout, stderr: '' };
};

const put = (rel: string, data: string | Buffer) => {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, data);
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'folder-')));
  calls = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const errorCode = (r: Awaited<ReturnType<typeof readSandboxFolder>>) =>
  r.ok ? 'ok' : r.error.code;

describe('readSandboxFolder', () => {
  it('reads nested files and keeps Icelandic text intact', async () => {
    const text = '---\nname: fundargerð\n---\nÞetta er æfing á íslensku: þ ð æ Þ Ð Æ ö\n';
    put('fundargerd/SKILL.md', text);
    put('fundargerd/refs/a.md', 'x');
    const r = await readSandboxFolder({ folder: '/mnt/data/fundargerd/', exec: run });
    expect(r).toEqual({
      ok: true,
      value: [
        { path: 'SKILL.md', content: text, binary: false },
        { path: 'refs/a.md', content: 'x', binary: false },
      ],
    });
  });

  it('sends invalid UTF-8 and NUL-bearing files as base64 binary', async () => {
    put('s/SKILL.md', 'ok');
    put('s/bad.bin', Buffer.from([0xff, 0xfe, 0x41]));
    put('s/nul.txt', Buffer.from([0x61, 0x00, 0x62]));
    const r = await readSandboxFolder({ folder: '/mnt/data/s', exec: run });
    expect(r).toEqual({
      ok: true,
      value: [
        { path: 'SKILL.md', content: 'ok', binary: false },
        { path: 'bad.bin', content: '//5B', binary: true },
        { path: 'nul.txt', content: 'YQBi', binary: true },
      ],
    });
  });

  it('skips .git, __pycache__ and .DS_Store', async () => {
    put('s/SKILL.md', 'ok');
    put('s/.git/config', 'g');
    put('s/sub/__pycache__/x.pyc', 'p');
    put('s/sub/.DS_Store', 'd');
    put('s/sub/keep.md', 'k');
    const r = await readSandboxFolder({ folder: '/mnt/data/s', exec: run });
    expect(r.ok && r.value.map((f) => f.path)).toEqual(['SKILL.md', 'sub/keep.md']);
  });

  it('reads a folder whose name holds quotes and shell syntax without running it', async () => {
    const name = `it's "q" $(touch pwned) \`touch pwned2\``;
    put(`${name}/SKILL.md`, 'ok');
    const r = await readSandboxFolder({ folder: `/mnt/data/${name}`, exec: run });
    expect(r.ok && r.value).toEqual([{ path: 'SKILL.md', content: 'ok', binary: false }]);
    expect(() => realpathSync(join(root, 'pwned'))).toThrow();
  });

  it.each([
    ['dot-dot escape', '/mnt/data/s/../../etc'],
    ['dot-dot to the root itself', '/mnt/data/s/..'],
    ['the root itself', '/mnt/data'],
    ['the root with a slash', '/mnt/data/'],
    ['sibling sharing the prefix', '/mnt/data-evil/s'],
    ['sibling prefix without separator', '/mnt/datax'],
    ['relative path', 'mnt/data/s'],
    ['outside path', '/etc'],
    ['NUL byte', '/mnt/data/s\0/x'],
  ])('refuses %s before touching the sandbox', async (_label, folder) => {
    const r = await readSandboxFolder({ folder, exec: run });
    expect(errorCode(r)).toBe('folder_unreadable');
    expect(calls).toHaveLength(0);
  });

  it('refuses a symlink inside the folder that points outside it', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    writeFileSync(join(outside, 'secret'), 'top secret');
    put('s/SKILL.md', 'ok');
    symlinkSync(join(outside, 'secret'), join(root, 's/leak.md'));
    const r = await readSandboxFolder({ folder: '/mnt/data/s', exec: run });
    rmSync(outside, { recursive: true, force: true });
    expect(errorCode(r)).toBe('folder_unreadable');
    expect(JSON.stringify(r)).not.toContain('secret');
  });

  it('refuses a folder that is itself a symlink out of /mnt/data', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    writeFileSync(join(outside, 'SKILL.md'), 'x');
    symlinkSync(outside, join(root, 'link'));
    const r = await readSandboxFolder({ folder: '/mnt/data/link', exec: run });
    rmSync(outside, { recursive: true, force: true });
    expect(errorCode(r)).toBe('folder_unreadable');
  });

  it('refuses a symlink to a sibling folder that shares the folder name as a prefix', async () => {
    put('s/SKILL.md', 'ok');
    put('s-evil/secret.md', 'top secret');
    symlinkSync(join(root, 's-evil/secret.md'), join(root, 's/leak.md'));
    const r = await readSandboxFolder({ folder: '/mnt/data/s', exec: run });
    expect(errorCode(r)).toBe('folder_unreadable');
    expect(JSON.stringify(r)).not.toContain('secret');
  });

  it('refuses a folder symlink to a sibling of /mnt/data that shares its prefix', async () => {
    const evil = `${root}-evil`;
    mkdirSync(evil);
    writeFileSync(join(evil, 'SKILL.md'), 'x');
    symlinkSync(evil, join(root, 'link'));
    const r = await readSandboxFolder({ folder: '/mnt/data/link', exec: run });
    rmSync(evil, { recursive: true, force: true });
    expect(errorCode(r)).toBe('folder_unreadable');
  });

  it('accepts a symlink to a file that stays inside the folder', async () => {
    put('s/real.md', 'in');
    symlinkSync(join(root, 's/real.md'), join(root, 's/alias.md'));
    const r = await readSandboxFolder({ folder: '/mnt/data/s', exec: run });
    expect(r.ok && r.value.map((f) => f.path)).toEqual(['alias.md', 'real.md']);
  });

  it('fails a missing folder and an empty folder', async () => {
    expect(errorCode(await readSandboxFolder({ folder: '/mnt/data/nope', exec: run }))).toBe(
      'folder_unreadable',
    );
    mkdirSync(join(root, 'empty'));
    expect(errorCode(await readSandboxFolder({ folder: '/mnt/data/empty', exec: run }))).toBe(
      'folder_unreadable',
    );
  });

  it('allows exactly 200 files and refuses 201', async () => {
    for (let i = 0; i < 200; i++) put(`s/f${i}.md`, 'x');
    const at = await readSandboxFolder({ folder: '/mnt/data/s', exec: run });
    expect(at.ok && at.value).toHaveLength(200);
    put('s/f200.md', 'x');
    expect(errorCode(await readSandboxFolder({ folder: '/mnt/data/s', exec: run }))).toBe(
      'too_large',
    );
  });

  describe('body size', () => {
    /** `[{"path":"a.txt","content":"","binary":false}]` is 46 bytes before the content. */
    const OVERHEAD = 46;

    it('allows a body of exactly the limit', async () => {
      put('s/a.txt', 'a'.repeat(SITE_FOLDER_MAX_BYTES - OVERHEAD));
      const r = await readSandboxFolder({ folder: '/mnt/data/s', exec: run });
      expect(errorCode(r)).toBe('ok');
    });

    it('refuses a body one byte over the limit', async () => {
      put('s/a.txt', 'a'.repeat(SITE_FOLDER_MAX_BYTES - OVERHEAD + 1));
      const r = await readSandboxFolder({ folder: '/mnt/data/s', exec: run });
      expect(errorCode(r)).toBe('too_large');
    });

    it('refuses on listed sizes alone, before reading any file', async () => {
      put('s/a.txt', 'a'.repeat(SITE_FOLDER_MAX_BYTES / 2 + 1));
      put('s/b.txt', 'b'.repeat(SITE_FOLDER_MAX_BYTES / 2));
      const r = await readSandboxFolder({ folder: '/mnt/data/s', exec: run });
      expect(errorCode(r)).toBe('too_large');
      expect(calls).toHaveLength(1);
    });

    it('counts multi-byte characters as bytes, not characters', async () => {
      put('s/a.txt', 'þ'.repeat((SITE_FOLDER_MAX_BYTES - OVERHEAD) / 2));
      const r = await readSandboxFolder({ folder: '/mnt/data/s', exec: run });
      expect(errorCode(r)).toBe('ok');
      put('s/a.txt', `${'þ'.repeat((SITE_FOLDER_MAX_BYTES - OVERHEAD) / 2)}a`);
      expect(errorCode(await readSandboxFolder({ folder: '/mnt/data/s', exec: run }))).toBe(
        'too_large',
      );
    });
  });

  it.each([
    ['garbage stdout', { stdout: 'not json', stderr: '' }],
    ['stderr only', { stdout: '', stderr: 'python3: not found' }],
    ['wrong shape', { stdout: '{"files":"x"}', stderr: '' }],
  ])('maps %s to folder_unreadable', async (_label, reply) => {
    const r = await readSandboxFolder({ folder: '/mnt/data/s', exec: async () => reply });
    expect(errorCode(r)).toBe('folder_unreadable');
  });

  it('maps unreadable read output to folder_unreadable', async () => {
    const replies = [
      { stdout: '{"files":[["SKILL.md",1]]}', stderr: '' },
      { stdout: 'x', stderr: '' },
    ];
    const r = await readSandboxFolder({
      folder: '/mnt/data/s',
      exec: async () => replies.shift() ?? { stdout: '', stderr: '' },
    });
    expect(errorCode(r)).toBe('folder_unreadable');
  });

  it('lets a transport failure propagate instead of calling it an empty folder', async () => {
    await expect(
      readSandboxFolder({
        folder: '/mnt/data/s',
        exec: async () => {
          throw new Error('sandbox down');
        },
      }),
    ).rejects.toThrow('sandbox down');
  });
});

describe('normalizeFolder', () => {
  it('collapses trailing slashes and dot segments under the root', () => {
    expect(normalizeFolder('/mnt/data/a/./b//')).toBe('/mnt/data/a/b');
  });
});

describe('parseFolderListing', () => {
  it('rejects a negative size', () => {
    expect(parseFolderListing('{"files":[["a",-1]]}').ok).toBe(false);
  });
});
