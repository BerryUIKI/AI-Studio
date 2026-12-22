// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useCanvasStore } from '../stores/useCanvasStore';
import { useCreativeStore } from '../stores/useCreativeStore';
import { useProjectStore } from '../stores/useProjectStore';
import type { Project } from '../types/project';

const project = (id: string, name: string): Project => ({ revision: 1, id, name, version: 1,
  created_at: '2026-12-17T00:00:00Z', updated_at: '2026-12-17T00:00:00Z',
  canvas: { version: 1, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } });

beforeEach(() => {
  useCanvasStore.setState({ nodes: [], edges: [], past: [], future: [], generationHistory: [] });
  useCreativeStore.setState({ ...useCreativeStore.getInitialState() });
  useProjectStore.setState({ ...useProjectStore.getInitialState(),
    currentProject: project('project-a', 'A'), projects: [project('project-a', 'A'), project('project-b', 'B')] });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('keeps a delayed image import in the originating project after switching away', async () => {
  let finishUpload!: (response: Response) => void;
  const upload = new Promise<Response>((resolve) => { finishUpload = resolve; });
  const bodies: FormData[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/creative/upload') {
      bodies.push(init?.body as FormData);
      return upload;
    }
    return new Response('{}', { status: 404 });
  }));
  let finishDecode!: (value: { width: number; height: number; close: () => void }) => void;
  const decode = new Promise<{ width: number; height: number; close: () => void }>((resolve) => { finishDecode = resolve; });
  vi.stubGlobal('createImageBitmap', vi.fn(() => decode));

  const importing = useCreativeStore.getState().uploadCanvasImage(new File(['bytes'], 'photo.png', { type: 'image/png' }));
  await vi.waitFor(() => expect(bodies).toHaveLength(1));
  expect(bodies[0].get('project_id')).toBe('project-a');
  finishUpload(new Response(JSON.stringify({ id: 'asset-a', filename: 'photo.png' }), { status: 200 }));
  await vi.waitFor(() => expect(vi.mocked(createImageBitmap)).toHaveBeenCalled());

  // Switching projects while decoding is still in flight must not place the card in B.
  useProjectStore.setState({ currentProject: project('project-b', 'B') });
  useCanvasStore.setState({ nodes: [] });
  finishDecode({ width: 800, height: 600, close: vi.fn() });
  await importing;

  expect(useCanvasStore.getState().nodes).toHaveLength(0);
  expect(useCreativeStore.getState().generationNotice).toContain('original project');
});
