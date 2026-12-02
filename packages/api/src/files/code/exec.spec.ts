import type { AxiosInstance } from 'axios';
import type { ExecSandboxCommandDeps } from './exec';
import { execSandboxCommand } from './exec';

function makeDeps(data?: unknown) {
  const request = jest.fn().mockResolvedValue({ data });
  const deps: ExecSandboxCommandDeps = {
    request: request as unknown as AxiosInstance,
    getBaseURL: () => 'http://default',
    getAuthHeaders: jest.fn().mockResolvedValue({ Authorization: 'Bearer t' }),
    logAxiosError: jest.fn(),
  };
  return { request, deps };
}

describe('execSandboxCommand', () => {
  it('returns null without calling the API when no base URL resolves', async () => {
    const { request, deps } = makeDeps();
    const out = await execSandboxCommand({ code: 'ls' }, { ...deps, getBaseURL: () => undefined });
    expect(out).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('posts a bash body with auth headers and a 15s timeout, coercing output to strings', async () => {
    const { request, deps } = makeDeps({ stdout: 12, stderr: null });
    const out = await execSandboxCommand(
      {
        code: 'ls',
        session_id: 's1',
        runtime_session_hint: 'h',
        files: [{ id: 'f', name: 'n' }],
      },
      deps,
    );
    expect(out).toEqual({ stdout: '12', stderr: '' });
    const call = request.mock.calls[0][0];
    expect(call).toMatchObject({
      method: 'post',
      url: 'http://default/exec',
      timeout: 15000,
      data: {
        lang: 'bash',
        code: 'ls',
        session_id: 's1',
        runtime_session_hint: 'h',
        files: [{ id: 'f', name: 'n' }],
      },
    });
    expect(call.headers.Authorization).toBe('Bearer t');
    expect(call.headers['User-Agent']).toBe('LibreChat/1.0');
  });

  it('omits optional fields and uses the caller base URL, with no profile headers by default', async () => {
    const { request, deps } = makeDeps({});
    const out = await execSandboxCommand(
      { code: 'ls', files: [], codeApiBaseUrl: 'http://custom', bridgeWorkerId: 'w' },
      deps,
    );
    expect(out).toEqual({ stdout: '', stderr: '' });
    const call = request.mock.calls[0][0];
    expect(call.url).toBe('http://custom/exec');
    expect(call.data).toEqual({ lang: 'bash', code: 'ls' });
    expect(Object.keys(call.headers).sort()).toEqual([
      'Authorization',
      'Content-Type',
      'User-Agent',
    ]);
    expect(deps.getAuthHeaders).toHaveBeenCalledWith(undefined, 'w');
  });

  it('logs and rethrows a request failure', async () => {
    const { request, deps } = makeDeps();
    const boom = new Error('boom');
    request.mockRejectedValue(boom);
    await expect(execSandboxCommand({ code: 'ls' }, deps)).rejects.toBe(boom);
    expect(deps.logAxiosError).toHaveBeenCalledWith({
      message: 'Error running sandbox command',
      error: boom,
    });
  });
});
