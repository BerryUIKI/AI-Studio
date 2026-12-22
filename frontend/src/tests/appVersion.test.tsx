// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Titlebar, type TitlebarProps } from '../components/titlebar/Titlebar';
import { APP_VERSION } from '../utils/appVersion';
import { useEngineStore, defaultBuiltinInstances } from '../stores/useEngineStore';
import packageJson from '../../package.json';
import tauriConfig from '../../src-tauri/tauri.conf.json';

vi.mock('../components/titlebar/GpuStatusIndicator', () => ({ GpuStatusIndicator: () => null }));
afterEach(() => { cleanup(); useEngineStore.setState({ instances: defaultBuiltinInstances }); });

const packageVersion = packageJson.version;
const tauriVersion = tauriConfig.version;

const noop = () => undefined;
const props: TitlebarProps = {
  backendOnline: true, comfyStatus: null, runtimeStatus: null,
  toggleRuntime: noop, onImportImage: noop, onOpenCloud: noop, onOpenManager: noop,
  showAgentPanel: false, onToggleAgent: noop, showNodePalette: false, onToggleNodePalette: noop,
  onRunWorkflow: noop, isExecuting: false, hasNodes: false, onClearCanvas: noop,
};

it('derives the displayed version from build metadata that matches package and Tauri config', () => {
  expect(APP_VERSION).toBe(packageVersion);
  expect(tauriVersion).toBe(packageVersion);
  render(<Titlebar {...props} />);
  expect(screen.getAllByText(`v${packageVersion}`).length).toBeGreaterThan(0);
});

it('shows the packaged version instead of a hardcoded release label', () => {
  render(<Titlebar {...props} />);
  expect(screen.queryByText('v0.1.0')).toBeNull();
});
