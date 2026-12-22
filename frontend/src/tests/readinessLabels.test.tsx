// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FirstImageGuide } from '../components/canvas/FirstImageGuide';
import { CreationSetup } from '../components/canvas/CreationSetup';
import { CreationDock } from '../components/canvas/CreationDock';
import { useCanvasStore } from '../stores/useCanvasStore';
import { useEngineStore, defaultBuiltinInstances } from '../stores/useEngineStore';
import { useCreationSetupStore } from '../stores/useCreationSetupStore';
import { useCreativeStore } from '../stores/useCreativeStore';

const noop = () => undefined;

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => [] }));
  useCanvasStore.setState({ nodes: [] });
  useEngineStore.setState({ instances: defaultBuiltinInstances, hasLoaded: false });
  useCreationSetupStore.setState({ models: [], providers: [], loading: false, error: null });
  useCreativeStore.setState(useCreativeStore.getInitialState());
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.documentElement.style.removeProperty('--creation-dock-height');
});

it('keeps a checking state instead of offering Start engine before engine status loads', () => {
  useEngineStore.setState({ instances: [{ ...defaultBuiltinInstances[1], status: 'stopped' }], hasLoaded: false });
  render(<FirstImageGuide onCloudSetup={noop} onLocalSetup={noop} onOpenModels={noop} />);
  expect(screen.getAllByText('Checking').length).toBeGreaterThan(0);
  expect(screen.queryByText('Start engine')).toBeNull();
});

it('shows Install engine once a not-installed engine is resolved', () => {
  useEngineStore.setState({ instances: [{ ...defaultBuiltinInstances[1], status: 'not_installed' }], hasLoaded: true });
  render(<FirstImageGuide onCloudSetup={noop} onLocalSetup={noop} onOpenModels={noop} />);
  expect(screen.getByText('Install engine')).toBeTruthy();
});

it('translates the not_installed status code in the creation target picker', () => {
  useEngineStore.setState({ instances: [{ ...defaultBuiltinInstances[1], status: 'not_installed' }], hasLoaded: true });
  render(<CreationSetup onCloudSetup={noop} onLocalSetup={noop} />);
  expect(screen.queryByText(/not_installed/)).toBeNull();
  expect(screen.getByRole('option', { name: /Not installed/ })).toBeTruthy();
});

it('publishes the measured dock height for the first-image guide', () => {
  let callback: (() => void) | undefined;
  class ResizeObserverStub {
    observe() { callback = () => undefined; }
    disconnect() { /* noop */ }
    constructor(cb: () => void) { callback = cb; }
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  const { unmount } = render(<CreationDock />);
  expect(document.documentElement.style.getPropertyValue('--creation-dock-height')).toMatch(/px$/);
  unmount();
  expect(document.documentElement.style.getPropertyValue('--creation-dock-height')).toBe('');
  expect(typeof callback).toBe('function');
});
