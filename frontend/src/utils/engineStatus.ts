import type { UiMessageKey } from '../i18n/useUiText';
import type { EngineInstance } from '../stores/useEngineStore';

type EngineStatus = EngineInstance['status'];

export const ENGINE_STATUS_KEYS: Record<EngineStatus, UiMessageKey> = {
  ready: 'ui_status_label_ready',
  running: 'ui_status_label_running',
  starting: 'ui_status_label_starting',
  stopped: 'ui_status_label_stopped',
  not_installed: 'ui_status_label_not_installed',
  error: 'ui_status_label_error',
  updating: 'ui_status_label_updating',
};

/** Translate an engine status code instead of showing the raw snake_case value. */
export function engineStatusLabel(status: string, translate: (key: UiMessageKey) => string): string {
  const key = ENGINE_STATUS_KEYS[status as EngineStatus];
  return key ? translate(key) : status.replace(/_/g, ' ');
}
