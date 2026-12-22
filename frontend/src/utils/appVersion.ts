/** Application version injected at build time from frontend/package.json. */
declare const __APP_VERSION__: string | undefined;

export const APP_VERSION: string =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim() ? __APP_VERSION__.trim() : '0.0.0';

export const appVersionLabel = (): string => `v${APP_VERSION}`;
