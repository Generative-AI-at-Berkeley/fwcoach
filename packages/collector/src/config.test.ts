import { describe, expect, it } from 'vitest';

import { loadConfig } from './config.js';

const minimal = { FWCOACH_INGEST_URL: 'http://localhost:4318', FWCOACH_STATE_DIR: '/tmp/x' };

describe('loadConfig', () => {
  it('defaults to the pipeline cadence and L1', () => {
    const config = loadConfig(minimal);
    expect(config.flushIntervalSeconds).toBe(300);
    expect(config.contentLevel).toBe('L1');
  });

  it('never defaults to L2', () => {
    expect(loadConfig(minimal).contentLevel).not.toBe('L2');
  });

  it('refuses L2 until it is built and reviewed', () => {
    expect(() => loadConfig({ ...minimal, FWCOACH_CONTENT_LEVEL: 'L2' })).toThrow(/FWCOACH_/);
  });

  it('reads the Jamf registration credential path', () => {
    const config = loadConfig({ ...minimal, FWCOACH_REGISTRATION_CREDENTIAL_PATH: '/x/jamf' });
    expect(config.registrationCredentialPath).toBe('/x/jamf');
  });

  it('defaults the device paths to the mock and reads the pipeline paths when set', () => {
    expect(loadConfig(minimal)).toMatchObject({
      registerPath: '/v1/devices/register',
      rotatePath: '/v1/devices/credential',
    });
    const config = loadConfig({
      ...minimal,
      FWCOACH_REGISTER_PATH: '/devices/enroll',
      FWCOACH_ROTATE_PATH: '/devices/renew',
    });
    expect(config).toMatchObject({ registerPath: '/devices/enroll', rotatePath: '/devices/renew' });
  });

  it('uploads the pipeline harnesses and its own events by default, and reads a list', () => {
    expect(loadConfig(minimal).uploadIdes).toEqual(['claude-code', 'cursor', 'fwcoach']);
    expect(loadConfig({ ...minimal, FWCOACH_UPLOAD_IDES: 'claude-code, kiro' }).uploadIdes).toEqual(
      ['claude-code', 'kiro'],
    );
  });

  it('refuses an empty or unknown upload ide rather than holding everything', () => {
    expect(() => loadConfig({ ...minimal, FWCOACH_UPLOAD_IDES: '' })).toThrow(/uploadIdes/);
    expect(() => loadConfig({ ...minimal, FWCOACH_UPLOAD_IDES: 'claude-code,kirro' })).toThrow(
      /uploadIdes/,
    );
  });

  it('fails with the variable name when something is missing', () => {
    expect(() => loadConfig({})).toThrow(/FWCOACH_/);
  });
});
