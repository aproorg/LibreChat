import type { TCustomConfig } from 'librechat-data-provider';

describe('loadMemoryConfig warnings', () => {
  it('warns about an implicit memory agent once, not on every config load', () => {
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const logger = require('~/config/winston').default;
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { loadMemoryConfig } = require('./memory');
      const config: TCustomConfig['memory'] = { agent: { id: 'memory-agent' } };

      loadMemoryConfig(config);
      loadMemoryConfig(config);
      loadMemoryConfig(config);

      expect(warn).toHaveBeenCalledTimes(1);
    });
  });
});
