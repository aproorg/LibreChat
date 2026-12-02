import React from 'react';
import { render, screen } from '@testing-library/react';
import SiteSkillCall from '../SiteSkillCall';

jest.mock('~/hooks', () => ({
  useLocalize:
    () =>
    (key: string, params?: Record<string, string | number>): string => {
      const translations: Record<string, string> = {
        com_ui_site_skill_search_running: 'Searching skills',
        com_ui_site_skill_search_finished: 'Searched skills',
        com_ui_site_skill_read_running: `Reading ${params?.[0]}`,
        com_ui_site_skill_read_finished: `Read ${params?.[0]}`,
        com_ui_site_skill_default: 'Skills site',
        com_ui_site_skill_found: `Found ${params?.count} skills`,
        com_ui_site_skill_found_capped: `Found ${params?.count}+ skills`,
        com_ui_site_skill_empty: 'No skills found',
        com_ui_site_skill_capped: `Showing first ${params?.[0]}`,
        com_ui_site_skill_open: 'Open on skills site',
        com_ui_site_skill_error_login_expired: 'Sign in again',
        com_ui_site_skill_error_not_allowed: 'Not allowed',
        com_ui_site_skill_error_not_found: 'Skill not found',
        com_ui_site_skill_error_generic: 'Skills site failed',
        com_ui_site_skill_share_running: `Sharing ${params?.[0]}`,
        com_ui_site_skill_share_finished: `Shared ${params?.[0]}`,
        com_ui_site_skill_versions_running: `Listing versions of ${params?.[0]}`,
        com_ui_site_skill_versions_finished: `Listed versions of ${params?.[0]}`,
        com_ui_site_skill_restore_running: `Restoring ${params?.[0]}`,
        com_ui_site_skill_restore_finished: `Restored ${params?.[0]}`,
        com_ui_site_skill_no_versions: 'No saved versions',
        com_ui_site_skill_cause_save: 'Saved',
        com_ui_site_skill_cause_upload: 'Uploaded',
        com_ui_site_skill_cause_restore: 'Restored by site',
        com_ui_cancelled: 'Cancelled',
        com_ui_site_skill_sharing_private: 'Only me',
        com_ui_site_skill_sharing_groups: 'Groups',
        com_ui_site_skill_sharing_everyone: 'Everyone',
      };
      return translations[key] ?? key;
    },
}));

jest.mock('~/utils', () => ({
  cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' '),
}));

jest.mock('~/components/Chat/Messages/Content/ProgressText', () => ({
  __esModule: true,
  default: ({
    phase,
    inProgressText,
    finishedText,
  }: {
    phase: string;
    inProgressText: string;
    finishedText: string;
  }) => (
    <div data-testid="progress-text">{phase === 'running' ? inProgressText : finishedText}</div>
  ),
}));

jest.mock('../useToolCallState', () => ({
  __esModule: true,
  default: ({ initialProgress, output }: { initialProgress: number; output: string }) => ({
    showCode: true,
    toggleCode: jest.fn(),
    expandStyle: {},
    expandRef: { current: null },
    phase: initialProgress < 1 ? 'running' : 'completed',
    hasOutput: output.length > 0,
  }),
}));

const skill = (n: number, level = 'private') => ({
  id: `id-${n}`,
  name: `skill-${n}`,
  ownerDisplayName: 'Jón',
  sharing: { level },
  url: `https://skills.example/#/skill/id-${n}`,
});

const run = (name: string, output: string, args: Record<string, unknown> = {}, progress = 1) =>
  render(
    <SiteSkillCall
      toolName={name}
      initialProgress={progress}
      isSubmitting={false}
      args={args}
      output={output}
    />,
  );

describe('SiteSkillCall', () => {
  it('lists search results in the API order with a site link each', () => {
    run('skills_site_search', JSON.stringify({ ok: true, skills: [skill(2), skill(1)] }));
    const links = screen.getAllByRole('link', { name: /Open on skills site/ });
    // catches: sorting or reversing the list instead of keeping the API order
    expect(screen.getAllByTestId('site-skill-name').map((n) => n.textContent)).toEqual([
      'skill-2',
      'skill-1',
    ]);
    // catches: dropping the link or building it from the name
    expect(links.map((l) => l.getAttribute('href'))).toEqual([
      'https://skills.example/#/skill/id-2',
      'https://skills.example/#/skill/id-1',
    ]);
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Found 2 skills');
    expect(screen.queryByText('Showing first 25')).not.toBeInTheDocument();
  });

  it('shows the sharing level of each result', () => {
    run('skills_site_search', JSON.stringify({ ok: true, skills: [skill(1, 'everyone')] }));
    expect(screen.getByText('Everyone')).toBeInTheDocument();
  });

  it('shows the empty state for no matches', () => {
    run('skills_site_search', JSON.stringify({ ok: true, skills: [] }));
    // catches: rendering an empty card
    expect(screen.getByTestId('progress-text')).toHaveTextContent('No skills found');
    expect(screen.getAllByText('No skills found')).toHaveLength(2);
  });

  it('does not say capped at 24 results', () => {
    const skills = Array.from({ length: 24 }, (_, i) => skill(i));
    run('skills_site_search', JSON.stringify({ ok: true, skills }));
    // catches: a cap notice on every non-empty list, or a threshold below 25
    expect(screen.queryByText('Showing first 25')).not.toBeInTheDocument();
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Found 24 skills');
  });

  it('says capped at exactly 25 results', () => {
    const skills = Array.from({ length: 25 }, (_, i) => skill(i));
    run('skills_site_search', JSON.stringify({ ok: true, skills }));
    // catches: > 25 instead of >= 25
    expect(screen.getByText('Showing first 25')).toBeInTheDocument();
    expect(screen.getAllByTestId('site-skill-name')).toHaveLength(25);
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Found 25+ skills');
  });

  it('shows one skill for a read, labelled with the arg name', () => {
    run('skills_site_read', JSON.stringify({ ok: true, skill: skill(7) }), {
      id: 'id-7',
      name: 'skill-7',
    });
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Read skill-7');
    expect(screen.getAllByTestId('site-skill-name')).toHaveLength(1);
  });

  it('labels a running read before any output', () => {
    run('skills_site_read', '', { id: 'id-7', name: 'skill-7' }, 0.5);
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Reading skill-7');
  });

  it('shows the re-login line for login_expired and no results', () => {
    run('skills_site_search', JSON.stringify({ ok: false, code: 'login_expired', hint: 'x' }));
    // catches: swallowing the error or showing the model hint / raw code
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Sign in again');
    expect(screen.queryByText('No skills found')).not.toBeInTheDocument();
    expect(screen.queryByText('x')).not.toBeInTheDocument();
    expect(screen.queryByText('login_expired')).not.toBeInTheDocument();
  });

  it('shows the re-login line for a failed read with login_expired', () => {
    run('skills_site_read', JSON.stringify({ ok: false, code: 'login_expired' }), { name: 'x' });
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Sign in again');
    expect(screen.queryByTestId('site-skill-name')).not.toBeInTheDocument();
  });

  it('maps not_allowed and not_found to their own lines', () => {
    const first = run('skills_site_read', JSON.stringify({ ok: false, code: 'not_allowed' }));
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Not allowed');
    first.unmount();
    run('skills_site_read', JSON.stringify({ ok: false, code: 'not_found' }));
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Skill not found');
  });

  it('falls back to the generic line for any other code', () => {
    run('skills_site_search', JSON.stringify({ ok: false, code: 'store_unavailable' }));
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Skills site failed');
  });

  it('shows the generic line, not raw text, when output is not JSON', () => {
    run('skills_site_search', 'Error: boom');
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Skills site failed');
    expect(screen.queryByText(/boom/)).not.toBeInTheDocument();
  });

  it('refuses a javascript: link', () => {
    const bad = { ...skill(1), url: 'javascript:alert(1)' };
    run('skills_site_search', JSON.stringify({ ok: true, skills: [bad] }));
    // catches: rendering an unchecked url from tool output as an href
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('shows the new sharing level and group names after a share', () => {
    const shared = {
      ...skill(1, 'groups'),
      sharedGroups: [
        { id: 'g1', name: 'Design' },
        { id: 'g2', name: 'Ops' },
      ],
    };
    run('skills_site_share', JSON.stringify({ ok: true, skill: shared }), {
      id: 'id-1',
      name: 'skill-1',
    });
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Shared skill-1');
    // catches: showing the level without the groups it names
    expect(screen.getByText('Groups · Design · Ops')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /Open on skills site/ })).toHaveLength(1);
  });

  it('lists versions in the API order with cause, author and no skill list', () => {
    const versions = [
      { id: 'v2', savedAt: '2026-01-02T03:04:05Z', savedByDisplayName: 'Jón', cause: 'restore' },
      { id: 'v1', savedAt: 'not a date', savedByDisplayName: 'Anna', cause: 'save' },
    ];
    run('skills_site_versions', JSON.stringify({ ok: true, versions }), {
      id: 'id-1',
      name: 'skill-1',
    });
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Listed versions of skill-1');
    const rows = screen.getAllByTestId('site-skill-version');
    // catches: sorting, or an invalid date rendering as "Invalid Date"
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Restored by site');
    expect(rows[0]).toHaveTextContent('Jón');
    expect(rows[1]).toHaveTextContent('Saved');
    expect(rows[1]).toHaveTextContent('Anna');
    expect(rows[1]).not.toHaveTextContent('Invalid');
    // catches: falling through to the skills empty state
    expect(screen.queryByText('No skills found')).not.toBeInTheDocument();
  });

  it('says there are no saved versions for an empty list', () => {
    run('skills_site_versions', JSON.stringify({ ok: true, versions: [] }), { name: 'skill-1' });
    expect(screen.getByText('No saved versions')).toBeInTheDocument();
    expect(screen.queryByText('No skills found')).not.toBeInTheDocument();
  });

  it('labels a restore with the skill name and shows the restored skill', () => {
    run('skills_site_restore', JSON.stringify({ ok: true, skill: skill(3) }), {
      id: 'id-3',
      name: 'skill-3',
      versionId: 'v1',
    });
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Restored skill-3');
    expect(screen.getAllByTestId('site-skill-name')).toHaveLength(1);
  });

  it('maps a failed restore to the error line, not a card', () => {
    run('skills_site_restore', JSON.stringify({ ok: false, code: 'not_found' }), { name: 'x' });
    expect(screen.getByTestId('progress-text')).toHaveTextContent('Skill not found');
    expect(screen.queryByTestId('site-skill-name')).not.toBeInTheDocument();
  });
});
