import type { AxiosInstance } from 'axios';
import type { CodeExecutionContext } from '~/agents/execution';
import type { logAxiosError } from '~/utils/axios';
import type { ServerRequest } from '~/types';
import { codeServerHttpAgent, codeServerHttpsAgent } from '~/utils/code';
import { codeExecutionHeaders } from '~/agents/execution';

export interface SandboxExecFileRef {
  id: string;
  name: string;
  session_id?: string;
}

export interface ExecSandboxCommandParams {
  /** Bash source to run. */
  code: string;
  /** Sandbox session id from the seeded context. */
  session_id?: string;
  /** File refs to mount. */
  files?: SandboxExecFileRef[];
  runtime_session_hint?: string;
  codeApiBaseUrl?: string;
  executionProfile?: CodeExecutionContext['executionProfile'];
  bridgeWorkerId?: string;
  /** Current authenticated request, used to mint Code API auth. */
  req?: ServerRequest;
}

export interface ExecSandboxCommandDeps {
  request: AxiosInstance;
  getBaseURL: () => string | undefined;
  getAuthHeaders: (req?: ServerRequest, bridgeWorkerId?: string) => Promise<Record<string, string>>;
  logAxiosError: typeof logAxiosError;
}

/** Runs one bash command in the code-execution sandbox; `null` when the code API is unavailable. */
export async function execSandboxCommand(
  {
    code,
    session_id,
    files,
    runtime_session_hint,
    codeApiBaseUrl,
    executionProfile,
    bridgeWorkerId,
    req,
  }: ExecSandboxCommandParams,
  { request, getBaseURL, getAuthHeaders, logAxiosError: logError }: ExecSandboxCommandDeps,
): Promise<{ stdout: string; stderr: string } | null> {
  const baseURL = codeApiBaseUrl ?? getBaseURL();
  if (!baseURL) {
    return null;
  }

  const postData: Record<string, unknown> = { lang: 'bash', code };
  if (session_id) {
    postData.session_id = session_id;
  }
  if (runtime_session_hint) {
    postData.runtime_session_hint = runtime_session_hint;
  }
  if (files && files.length > 0) {
    postData.files = files;
  }

  try {
    const authHeaders = await getAuthHeaders(req, bridgeWorkerId);
    const response = await request<{ stdout?: unknown; stderr?: unknown }>({
      method: 'post',
      url: `${baseURL}/exec`,
      data: postData,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'LibreChat/1.0',
        ...authHeaders,
        ...(executionProfile ? codeExecutionHeaders({ executionProfile, bridgeWorkerId }) : {}),
      },
      httpAgent: codeServerHttpAgent,
      httpsAgent: codeServerHttpsAgent,
      timeout: 15000,
    });
    const result = response?.data ?? {};
    return {
      stdout: result.stdout == null ? '' : String(result.stdout),
      stderr: result.stderr == null ? '' : String(result.stderr),
    };
  } catch (error) {
    logError({ message: 'Error running sandbox command', error });
    throw error;
  }
}
