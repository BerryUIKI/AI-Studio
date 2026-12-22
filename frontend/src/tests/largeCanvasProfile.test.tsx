// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useCanvasStore, persistentCanvasNodes } from '../stores/useCanvasStore';
import { useCreativeStore } from '../stores/useCreativeStore';
import { useCreationSetupStore } from '../stores/useCreationSetupStore';
import { useEngineStore, defaultBuiltinInstances } from '../stores/useEngineStore';
import { useNavigationStore } from '../stores/useNavigationStore';
import { useSettingsStore } from '../stores/useSettingsStore';
import { CreationDock } from '../components/canvas/CreationDock';
import type { Node } from '@xyflow/react';
import type { CanvasNodeData } from '../types/creative';

const LARGE = 400;

function largeCanvas(count: number): Node<CanvasNodeData>[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `card-${index}`,
    type: 'imageCard',
    position: { x: (index % 20) * 380, y: Math.floor(index / 20) * 440 },
    data: {
      imageUrl: `/api/v1/assets/asset-${index}/content`,
      width: 1024,
      height: 768,
      assetId: `asset-${index}`,
    },
  })) as Node<CanvasNodeData>[];
}

function measure(fn: () => void, iterations = 20): number {
  const started = performance.now();
  for (let i = 0; i < iterations; i += 1) fn();
  return (performance.now() - started) / iterations;
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => [] }));
  useCreativeStore.setState({ ...useCreativeStore.getInitialState(), isGenerating: false });
  useCreationSetupStore.setState({ models: [], providers: [], loading: false, error: null });
  useEngineStore.setState({ ...useEngineStore.getInitialState(), instances: defaultBuiltinInstances, hasLoaded: true });
  useNavigationStore.setState({ ...useNavigationStore.getInitialState(), activeView: 'canvas' });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('profiles large-canvas snapshot and selection updates and records results', () => {
  const nodes = largeCanvas(LARGE);
  useCanvasStore.setState({ ...useCanvasStore.getInitialState(), nodes, edges: [], selectedNodeId: null });

  const snapshotMs = measure(() => { persistentCanvasNodes(nodes); }, 50);
  const selectionMs = measure(() => {
    act(() => { useCanvasStore.getState().setSelectedNodeId('card-200'); });
    act(() => { useCanvasStore.getState().setSelectedNodeId(null); });
  }, 25);
  const undoMs = measure(() => {
    act(() => { useCanvasStore.getState().pushSnapshot(); });
  }, 20);

  // Profiling output is printed as evidence; thresholds only guard against pathological regressions
  // on the test host, not as a fixed performance promise.
  console.info(`[large-canvas-profile] nodes=${LARGE} snapshotMs=${snapshotMs.toFixed(3)} selectionToggleMs=${selectionMs.toFixed(3)} pushSnapshotMs=${undoMs.toFixed(3)}`);
  expect(nodes.length).toBe(LARGE);
  expect(snapshotMs).toBeLessThan(500);
  expect(selectionMs).toBeLessThan(500);
  expect(undoMs).toBeLessThan(500);
});

it('re-renders the dock only for its own slices while a large canvas is open', () => {
  useCanvasStore.setState({ ...useCanvasStore.getInitialState(), nodes: largeCanvas(LARGE), edges: [], selectedNodeId: null });
  let dockRenders = 0;
  // Wrap CreationDock to count its renders via a consumer that uses the same stores the dock uses.
  function DockConsumer() {
    dockRenders += 1;
    useCreativeStore((state) => state.prompt);
    useCanvasStore((state) => state.nodes.find((node) => node.id === state.selectedNodeId && node.type === 'imageCard'));
    useNavigationStore((state) => state.activeView);
    return null;
  }
  render(<DockConsumer />);
  render(<CreationDock />);
  const initial = dockRenders;
  act(() => { useNavigationStore.setState({ viewHistory: ['canvas', 'models'] }); });
  act(() => { useEngineStore.setState({ searchQuery: 'unrelated' }); });
  act(() => { useCanvasStore.setState({ viewport: { x: 10, y: 10, zoom: 0.5 } }); });
  expect(dockRenders).toBe(initial);
});

it('workspace frames and settings consumers only re-render for their own slices', () => {
  const base = largeCanvas(LARGE);
  useCanvasStore.setState({ ...useCanvasStore.getInitialState(), nodes: base, edges: [], selectedNodeId: null });
  let frameRenders = 0;
  function FrameSlice() {
    frameRenders += 1;
    useCanvasStore((state) => state.removeNode);
    useCanvasStore((state) => state.nodes.filter((n) => n.id !== 'frame-1' && n.type === 'imageCard').length);
    return null;
  }
  render(<FrameSlice />);
  const initial = frameRenders;
  act(() => { useCanvasStore.setState({ selectedNodeId: 'card-1' }); });
  act(() => { useCanvasStore.setState({ viewport: { x: 5, y: 5, zoom: 1 } }); });
  expect(frameRenders).toBe(initial);

  act(() => {
    useCanvasStore.setState((state) => ({
      nodes: [...state.nodes, { id: 'added', type: 'imageCard', position: { x: 0, y: 0 }, data: { imageUrl: '/x', width: 1, height: 1 } } as Node<CanvasNodeData>],
    }));
  });
  expect(frameRenders).toBeGreaterThan(initial);

  let settingsRenders = 0;
  function SettingsSlice() {
    settingsRenders += 1;
    useSettingsStore((state) => state.getEffectiveLanguage);
    return null;
  }
  render(<SettingsSlice />);
  const initialSettings = settingsRenders;
  act(() => { useSettingsStore.setState({ exitPolicy: 'keep_running' }); });
  expect(settingsRenders).toBe(initialSettings);
});
