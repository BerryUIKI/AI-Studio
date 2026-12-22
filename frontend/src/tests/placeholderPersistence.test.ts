// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useCanvasStore } from '../stores/useCanvasStore';
import { useCreativeStore } from '../stores/useCreativeStore';
import { useProjectStore } from '../stores/useProjectStore';
import type { Project } from '../types/project';

const base: Project = { revision: 1, id: 'p', name: 'Project', version: 1,
  created_at: '2026-12-17T00:00:00Z', updated_at: '2026-12-17T00:00:00Z',
  canvas: { version: 1, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 }, generationHistory: [] } };

const card = (id: string, extra: Record<string, unknown> = {}) => ({
  id, type: 'imageCard', position: { x: 0, y: 0 },
  data: { imageUrl: '/api/v1/assets/a/content', width: 32, height: 32, ...extra },
});

beforeEach(() => {
  useCanvasStore.setState({ nodes: [], edges: [], past: [], future: [], generationHistory: [] });
  useCreativeStore.setState({ ...useCreativeStore.getInitialState(), isGenerating: false });
  useProjectStore.setState({ ...useProjectStore.getInitialState(), currentProject: base, projects: [base] });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('does not save a generating placeholder card', async () => {
  useCanvasStore.setState({
    nodes: [card('done') as never, card('pending', { isGenerating: true }) as never],
    edges: [{ id: 'edge-to-pending', source: 'done', target: 'pending' }] as never,
  });
  let payload: { canvas: { nodes: { id: string }[]; edges: unknown[] } } | undefined;
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    payload = JSON.parse(String(init?.body));
    return new Response(JSON.stringify(base), { status: 200 });
  }));
  expect(await useProjectStore.getState().saveProject()).toBe(true);
  expect(payload?.canvas.nodes.map((node) => node.id)).toEqual(['done']);
  expect(payload?.canvas.edges).toEqual([]);
});

it('never reopens a saved placeholder as an abandoned spinner', () => {
  useCanvasStore.getState().loadCanvas({
    nodes: [card('done') as never, card('abandoned', { isGenerating: true }) as never],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
    generationHistory: [],
  });
  expect(useCanvasStore.getState().nodes.map((node) => node.id)).toEqual(['done']);
});

it('undo does not restore a transient placeholder, and a saved reopening has no spinner', () => {
  useCanvasStore.setState({ nodes: [card('pending', { isGenerating: true }) as never] });
  useCanvasStore.getState().pushSnapshot();
  useCanvasStore.setState({ nodes: [card('done') as never] });
  useCanvasStore.getState().undo();
  expect(useCanvasStore.getState().nodes).toHaveLength(0);
});
