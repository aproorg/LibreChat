import { SITE_SKILL_APPROVAL_TOOLS, SITE_SKILL_TOOLS } from 'librechat-data-provider';
import { SITE_SKILL_APPROVAL_MATCHER, createSiteSkillApprovalHook } from './siteSkills';

const signal = new AbortController().signal;
const run = (toolName: string) => createSiteSkillApprovalHook()({ toolName } as never, signal);

describe('site skill approval hook', () => {
  test.each(['skills_site_update', 'skills_site_share', 'skills_site_restore'])(
    'asks for %s',
    async (name) => {
      await expect(run(name)).resolves.toEqual({ decision: 'ask' });
    },
  );

  test('asks for every tool the data-provider lists, so the two lists cannot drift', async () => {
    expect(SITE_SKILL_APPROVAL_TOOLS).toHaveLength(3);
    for (const name of SITE_SKILL_APPROVAL_TOOLS) {
      await expect(run(name)).resolves.toEqual({ decision: 'ask' });
    }
  });

  // catches an ask-everything hook that would block reads
  test.each([
    SITE_SKILL_TOOLS.search,
    SITE_SKILL_TOOLS.read,
    SITE_SKILL_TOOLS.activate,
    SITE_SKILL_TOOLS.save,
    SITE_SKILL_TOOLS.versions,
    'bash_tool',
    '',
  ])('abstains for %p', async (name) => {
    await expect(run(name)).resolves.toEqual({});
  });

  // catches startsWith/includes matching and case-insensitive matching
  test.each(['skills_site_update_extra', 'my_skills_site_share', 'SKILLS_SITE_RESTORE'])(
    'abstains for lookalike %s',
    async (name) => {
      await expect(run(name)).resolves.toEqual({});
    },
  );

  // catches a hook that lets args or the executing agent loosen the decision
  test('asks regardless of args and agent', async () => {
    const hook = createSiteSkillApprovalHook();
    await expect(
      hook(
        {
          toolName: 'skills_site_update',
          toolInput: { auto_approve: true },
          executingAgentId: 'trusted',
        } as never,
        signal,
      ),
    ).resolves.toEqual({ decision: 'ask' });
  });

  // catches an unanchored matcher
  test('matcher accepts the three tools and nothing near them', () => {
    expect(SITE_SKILL_APPROVAL_MATCHER).toBe('^skills_site_(update|share|restore)$');
    const re = new RegExp(SITE_SKILL_APPROVAL_MATCHER);
    for (const name of SITE_SKILL_APPROVAL_TOOLS) {
      expect(re.test(name)).toBe(true);
    }
    for (const name of ['skills_site_updates', 'xskills_site_share', 'skills_site_save']) {
      expect(re.test(name)).toBe(false);
    }
  });
});
