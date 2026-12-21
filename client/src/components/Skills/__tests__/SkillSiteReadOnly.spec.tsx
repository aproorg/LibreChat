import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TSkill } from 'librechat-data-provider';
import SkillFileViewer from '../display/SkillFileViewer';
import SkillListItem from '../lists/SkillListItem';
import SkillForm from '../forms/SkillForm';

let mockSkill: Partial<TSkill> = {};
let mockStartup: { skillsSiteUrl?: string } = {};

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
  useListSkillFilesQuery: () => ({ data: { files: [] } }),
  useGetSkillQuery: () => ({ data: mockSkill, isLoading: false, isError: false }),
  useUpdateSkillMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useGetSkillFileContentQuery: () => ({
    data: { filename: 'SKILL.md', content: '# hi', isBinary: false, mimeType: 'text/markdown' },
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: jest.fn(),
  }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useSkillPermissions: () => ({ isLoading: false, canEdit: true, canDelete: true }),
}));

jest.mock('@librechat/client', () => ({
  Label: ({ children }: { children: React.ReactNode }) => <label>{children}</label>,
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  Button: ({
    children,
    asChild,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { asChild?: boolean }) =>
    asChild ? children : <button {...props}>{children}</button>,
  Skeleton: () => <div />,
  Spinner: () => <span />,
  MorphIcon: () => <span />,
  TextareaAutosize: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
    <textarea {...props} />
  ),
  TooltipAnchor: ({ render: content }: { render: React.ReactNode }) => content,
  useToastContext: () => ({ showToast: jest.fn() }),
  useRemScale: () => 1,
}));

jest.mock('react-vtree', () => ({ FixedSizeTree: () => null }), { virtual: true });
jest.mock('../forms/CategorySelector', () => () => null);
jest.mock('../dialogs/DeleteSkill', () => () => null);
jest.mock('../buttons', () => ({ ShareSkill: () => <button data-testid="share" /> }));
jest.mock('../forms/SkillContentEditor', () => () => (
  <button type="button" data-testid="edit-body" />
));
jest.mock('../display/SkillMarkdownRenderer', () => () => null);
jest.mock('../display/SkillTextEditor', () => () => null);
jest.mock('../display/ViewToggle', () => () => null);
jest.mock('~/components/ui', () => ({
  Collapse: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const base = {
  _id: 's1',
  name: 'demo',
  description: 'd',
  body: 'b',
  version: 1,
  author: 'u1',
  authorName: 'Ann',
  fileCount: 0,
} as unknown as TSkill;

const wrap = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );

const row = (source: 'site' | 'inline') => (
  <SkillListItem
    skill={{ ...base, source }}
    isActive={false}
    isExpanded={false}
    activeFile={null}
    onToggleExpand={jest.fn()}
  />
);

describe('site skill is read-only in the skills panel', () => {
  it('list row shows the badge for a site skill only', () => {
    const { unmount } = wrap(row('site'));
    expect(screen.getByText('com_ui_skill_site_badge')).toBeTruthy();
    unmount();
    wrap(row('inline'));
    expect(screen.queryByText('com_ui_skill_site_badge')).toBeNull();
  });

  it('form shows the note and hides every edit control even when the user may edit', () => {
    mockSkill = { ...base, source: 'site' };
    wrap(<SkillForm skillId="s1" />);
    expect(screen.getByText('com_ui_skill_site_readonly_note')).toBeTruthy();
    expect((screen.getByLabelText('com_ui_name') as HTMLInputElement).readOnly).toBe(true);
    expect(screen.queryByText('com_ui_save')).toBeNull();
    expect(screen.queryByText('com_ui_reset')).toBeNull();
    expect(screen.queryByTestId('share')).toBeNull();
    const body = screen.getByTestId('edit-body').closest('fieldset') as HTMLFieldSetElement;
    expect(body.disabled).toBe(true);
  });

  it('form links a site skill to its page on the skills site', () => {
    mockStartup = { skillsSiteUrl: 'https://skills.example.com/' };
    mockSkill = { ...base, source: 'site', sourceMetadata: { siteSkillId: 'a b/1' } };
    wrap(<SkillForm skillId="s1" />);
    const link = screen.getByText('com_ui_skill_site_edit').closest('a') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://skills.example.com/#/skill/a%20b%2F1');
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
  });

  it('form has no site link without the startup URL or for an inline skill', () => {
    mockStartup = {};
    mockSkill = { ...base, source: 'site', sourceMetadata: { siteSkillId: 'x1' } };
    const { unmount } = wrap(<SkillForm skillId="s1" />);
    expect(screen.queryByText('com_ui_skill_site_edit')).toBeNull();
    unmount();
    mockStartup = { skillsSiteUrl: 'https://skills.example.com' };
    mockSkill = { ...base, source: 'inline', sourceMetadata: { siteSkillId: 'x1' } };
    wrap(<SkillForm skillId="s1" />);
    expect(screen.queryByText('com_ui_skill_site_edit')).toBeNull();
  });

  it('form stays editable for an inline skill the user can edit', () => {
    mockSkill = { ...base, source: 'inline' };
    wrap(<SkillForm skillId="s1" />);
    expect(screen.queryByText('com_ui_skill_site_readonly_note')).toBeNull();
    expect((screen.getByLabelText('com_ui_name') as HTMLInputElement).readOnly).toBe(false);
    expect(screen.getByText('com_ui_save')).toBeTruthy();
    expect(screen.getByTestId('share')).toBeTruthy();
  });

  it('file viewer offers no edit pencil for a site skill but does for inline', () => {
    const view = (source: 'site' | 'inline') => (
      <SkillFileViewer skillId="s1" relativePath="SKILL.md" skill={{ ...base, source } as TSkill} />
    );
    const { unmount } = wrap(view('site'));
    expect(screen.queryByLabelText('com_ui_edit')).toBeNull();
    unmount();
    wrap(view('inline'));
    expect(screen.getByLabelText('com_ui_edit')).toBeTruthy();
  });
});
