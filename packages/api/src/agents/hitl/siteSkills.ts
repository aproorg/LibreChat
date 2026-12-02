import { SITE_SKILL_APPROVAL_TOOLS } from 'librechat-data-provider';
import type { ToolApprovalHook } from './hooks';

const approvalTools: ReadonlySet<string> = new Set(SITE_SKILL_APPROVAL_TOOLS);

/** Always asks for the site skill tools that change or publish a skill; ignores args and context. */
export function createSiteSkillApprovalHook(): ToolApprovalHook {
  return async (input) => (approvalTools.has(input.toolName) ? { decision: 'ask' } : {});
}
