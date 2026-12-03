import { AppConfig } from '../../src/config/app-config.js';

/**
 * Builds an AppConfig from the given environment overrides. AppConfig reads process.env when it
 * is constructed, so the overrides are applied for the duration of construction only.
 */
export function configWith(overrides: Record<string, string | undefined> = {}): AppConfig {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) {
    saved[key] = process.env[key];
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }

  try {
    return new AppConfig();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
