import { describe, expect, it } from 'vitest';

import { loadConfig } from './config.js';

describe('loadConfig', () => {
  it('defaults the compose project to fwcoach-demo', () => {
    expect(loadConfig({}).project).toBe('fwcoach-demo');
  });

  it('takes the compose project from DEMO_PROJECT', () => {
    expect(loadConfig({ DEMO_PROJECT: 'fwcoach-demo_2' }).project).toBe('fwcoach-demo_2');
  });

  it.each(['Fwcoach', '-demo', 'demo two', 'demo.2', ''])(
    'refuses %j as a compose project name and says what to use',
    (name) => {
      expect(() => loadConfig({ DEMO_PROJECT: name })).toThrow(
        /DEMO_PROJECT[\s\S]*lowercase letters, digits, dashes and underscores/,
      );
    },
  );
});
