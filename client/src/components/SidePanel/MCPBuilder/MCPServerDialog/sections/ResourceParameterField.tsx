import { Checkbox } from '@librechat/client';
import { useFormContext, useWatch } from 'react-hook-form';
import type { MCPServerFormData } from '../hooks/useMCPServerForm';
import { useLocalize } from '~/hooks';

/**
 * Toggle for the RFC 8707 `resource` parameter on the OAuth flow. On by default;
 * Microsoft Entra ID v2.0 rejects a request carrying both `resource` and `scope`
 * with `invalid_target`, so Entra-backed servers turn it off.
 */
export default function ResourceParameterField() {
  const localize = useLocalize();
  const { setValue } = useFormContext<MCPServerFormData>();
  const sendResourceParameter = useWatch<MCPServerFormData, 'auth.oauth_send_resource_parameter'>({
    name: 'auth.oauth_send_resource_parameter',
  });

  return (
    <div className="flex items-start gap-2">
      <Checkbox
        id="oauth_send_resource_parameter"
        checked={sendResourceParameter !== false}
        onCheckedChange={(checked) =>
          setValue('auth.oauth_send_resource_parameter', checked === true, { shouldDirty: true })
        }
        aria-labelledby="oauth_send_resource_parameter_label"
        aria-describedby="oauth_send_resource_parameter_hint"
      />
      <div className="space-y-0.5">
        <label
          id="oauth_send_resource_parameter_label"
          htmlFor="oauth_send_resource_parameter"
          className="cursor-pointer text-sm"
        >
          {localize('com_ui_mcp_send_resource_parameter')}
        </label>
        <p id="oauth_send_resource_parameter_hint" className="text-xs text-text-secondary">
          {localize('com_ui_mcp_send_resource_parameter_hint')}
        </p>
      </div>
    </div>
  );
}
