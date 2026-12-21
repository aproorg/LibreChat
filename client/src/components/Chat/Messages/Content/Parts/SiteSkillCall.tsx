import { useMemo } from 'react';
import { ScrollText } from 'lucide-react';
import { parseJsonField } from '@librechat/chat';
import { TOOL_ROW_CLASSES } from '@librechat/chat/components';
import { toolPanelSpacingClassName } from '@librechat/chat/react';
import type { PartMetadata } from 'librechat-data-provider';
import ProgressText from '~/components/Chat/Messages/Content/ProgressText';
import useToolCallState from './useToolCallState';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const SEARCH_CAP = 25;
const KINDS: Record<string, 'search' | 'read' | 'share' | 'versions' | 'restore'> = {
  skills_site_search: 'search',
  skills_site_read: 'read',
  skills_site_share: 'share',
  skills_site_versions: 'versions',
  skills_site_restore: 'restore',
};
const ERROR_KEYS: Record<string, string> = {
  login_expired: 'com_ui_site_skill_error_login_expired',
  not_allowed: 'com_ui_site_skill_error_not_allowed',
  not_found: 'com_ui_site_skill_error_not_found',
};

type CardSkill = { name: string; url?: string; sharingLevel?: string; groups: string[] };
type CardVersion = { id: string; savedAt: string; savedBy: string; cause?: string };
type CardResult = { skills: CardSkill[] } | { versions: CardVersion[] } | { errorCode: string };

function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

function toCardSkill(raw: unknown): CardSkill | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const { name, url, sharing, sharedGroups } = raw as Record<string, unknown>;
  if (typeof name !== 'string') {
    return null;
  }
  const level = (sharing as { level?: unknown } | undefined)?.level;
  return {
    name,
    url: isHttpUrl(url) ? url : undefined,
    sharingLevel: typeof level === 'string' ? level : undefined,
    groups: Array.isArray(sharedGroups)
      ? sharedGroups.flatMap((g) => (typeof g?.name === 'string' ? [g.name] : []))
      : [],
  };
}

function toCardVersion(raw: unknown): CardVersion | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const { id, savedAt, savedByDisplayName, cause } = raw as Record<string, unknown>;
  if (typeof id !== 'string') {
    return null;
  }
  return {
    id,
    savedAt: typeof savedAt === 'string' ? savedAt : '',
    savedBy: typeof savedByDisplayName === 'string' ? savedByDisplayName : '',
    cause: typeof cause === 'string' ? cause : undefined,
  };
}

function parseOutput(output: string): CardResult | null {
  if (!output) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return { errorCode: 'unparsed' };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { errorCode: 'unparsed' };
  }
  const body = parsed as {
    ok?: unknown;
    code?: unknown;
    skills?: unknown;
    skill?: unknown;
    versions?: unknown;
  };
  if (body.ok !== true) {
    return { errorCode: typeof body.code === 'string' ? body.code : 'unparsed' };
  }
  if (Array.isArray(body.versions)) {
    return {
      versions: body.versions.map(toCardVersion).filter((v): v is CardVersion => v !== null),
    };
  }
  const raw = Array.isArray(body.skills) ? body.skills : [body.skill];
  return { skills: raw.map(toCardSkill).filter((s): s is CardSkill => s !== null) };
}

function formatSavedAt(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

export default function SiteSkillCall({
  toolName,
  isSubmitting,
  runStepStatus,
  runStepDurationMs,
  initialProgress = 0.1,
  args,
  output = '',
  onExpand,
}: {
  toolName: string;
  initialProgress: number;
  isSubmitting: boolean;
  runStepStatus?: PartMetadata['runStepStatus'];
  runStepDurationMs?: PartMetadata['runStepDurationMs'];
  args?: string | Record<string, unknown>;
  output?: string;
  onExpand?: () => void;
}) {
  const localize = useLocalize();
  const skillName = useMemo(() => parseJsonField(args, 'name'), [args]);
  const result = useMemo(() => parseOutput(output), [output]);
  const errorCode = result && 'errorCode' in result ? result.errorCode : null;

  const { showCode, toggleCode, expandStyle, expandRef, phase, hasOutput } = useToolCallState({
    initialProgress,
    isSubmitting,
    output,
    hasInput: !!skillName,
    onExpand,
    runStepStatus,
    extraError: errorCode != null,
  });

  const kind = KINDS[toolName] ?? null;
  const runningText = kind
    ? localize(`com_ui_site_skill_${kind}_running` as 'com_ui_site_skill_search_running', {
        0: skillName,
      })
    : localize('com_ui_site_skill_default');
  const skills = result && 'skills' in result ? result.skills : [];
  const versions = result && 'versions' in result ? result.versions : null;
  let searchDoneText = localize('com_ui_site_skill_empty');
  if (skills.length >= SEARCH_CAP) {
    searchDoneText = localize('com_ui_site_skill_found_capped', { count: SEARCH_CAP });
  } else if (skills.length > 0) {
    searchDoneText = localize(
      skills.length === 1 ? 'com_ui_site_skill_found_one' : 'com_ui_site_skill_found',
      { count: skills.length },
    );
  }
  const finishedKey = kind ? `com_ui_site_skill_${kind}_finished` : 'com_ui_site_skill_default';
  const doneText =
    kind === 'search' && result
      ? searchDoneText
      : localize(finishedKey as 'com_ui_site_skill_read_finished', { 0: skillName });
  const errorText =
    errorCode != null
      ? localize((ERROR_KEYS[errorCode] ?? 'com_ui_site_skill_error_generic') as 'com_ui_cancelled')
      : null;

  return (
    <>
      <div className={TOOL_ROW_CLASSES}>
        <ProgressText
          phase={phase}
          onClick={toggleCode}
          inProgressText={runningText}
          finishedText={
            phase === 'cancelled' ? localize('com_ui_cancelled') : (errorText ?? doneText)
          }
          durationMs={runStepDurationMs}
          icon={
            <ScrollText
              className={cn(
                'text-text-secondary size-4 shrink-0',
                phase === 'running' && 'animate-pulse',
              )}
              aria-hidden="true"
            />
          }
          hasInput={!!skillName || hasOutput}
          isExpanded={showCode}
        />
      </div>
      <div style={expandStyle}>
        <div className="overflow-hidden" ref={expandRef}>
          {result && !errorCode && (
            <div
              className={cn(
                toolPanelSpacingClassName,
                'border-border-light bg-surface-secondary text-text-primary overflow-hidden rounded-lg border p-4 text-xs',
              )}
            >
              {versions?.length === 0 && <div>{localize('com_ui_site_skill_no_versions')}</div>}
              {versions == null && skills.length === 0 && (
                <div>{localize('com_ui_site_skill_empty')}</div>
              )}
              <ul className="space-y-1.5">
                {versions?.map((version) => (
                  <li key={version.id} data-testid="site-skill-version" className="flex gap-2">
                    {version.cause && (
                      <span className="font-medium">
                        {localize(`com_ui_site_skill_cause_${version.cause}` as 'com_ui_cancelled')}
                      </span>
                    )}
                    <span className="text-text-secondary">
                      {[version.savedBy, formatSavedAt(version.savedAt)]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </li>
                ))}
              </ul>
              <ul className={cn('space-y-1.5', versions != null && 'hidden')}>
                {skills.map((skill, i) => (
                  <li key={`${skill.name}-${i}`} className="flex items-center gap-2">
                    <span data-testid="site-skill-name" className="font-medium">
                      {skill.name}
                    </span>
                    {skill.sharingLevel && (
                      <span className="text-text-secondary">
                        {[
                          localize(
                            `com_ui_site_skill_sharing_${skill.sharingLevel}` as 'com_ui_cancelled',
                          ),
                          ...skill.groups,
                        ].join(' · ')}
                      </span>
                    )}
                    {skill.url && (
                      <a
                        href={skill.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-text-secondary ml-auto underline"
                      >
                        {localize('com_ui_site_skill_open')}
                      </a>
                    )}
                  </li>
                ))}
              </ul>
              {kind === 'search' && skills.length >= SEARCH_CAP && (
                <div className="text-text-secondary mt-2">
                  {localize('com_ui_site_skill_capped', { 0: SEARCH_CAP })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
