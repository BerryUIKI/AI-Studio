import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useCanvasStore } from '../stores/useCanvasStore';
import { useCreativeStore } from '../stores/useCreativeStore';

const submitted = (outputs: Record<string, unknown>) => vi.fn(async (_url: string, init?: RequestInit) => {
  if (init?.method === 'POST') return { ok: true, json: async () => ({ task_id: 'task' }) };
  return { ok: true, json: async () => ({ task_id: 'task', id: 'task', status: 'succeeded', metadata: {}, outputs }) };
});

const resultWith = (provenance?: Record<string, unknown>) => ({
  success: true, task_id: 'task', asset_id: 'result', image_url: '/api/v1/assets/result/content',
  width: 64, height: 64, ...(provenance ? { provenance } : {}),
});

beforeEach(() => {
  useCanvasStore.setState({ nodes: [], edges: [], past: [], future: [], generationHistory: [] });
  useCreativeStore.setState({ ...useCreativeStore.getInitialState(), prompt: 'edited draft', referenceImage: null });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('records a retry after the draft prompt changed using the submitted prompt and action', async () => {
  vi.stubGlobal('fetch', submitted(resultWith({
    action: 'txt2video', prompt: 'original prompt', model: 'm', connection_id: 'c', engine_id: 'e', dimensions: '64x64', created_at: 'now',
  })));
  await useCreativeStore.getState().executeCreativeAction({ action: 'txt2video', prompt: 'original prompt' });
  const [entry] = useCanvasStore.getState().generationHistory;
  expect(entry.action).toBe('txt2video');
  expect(entry.prompt).toBe('original prompt');
});

it('records upscale and image-to-video actions instead of inferring img2img', async () => {
  vi.stubGlobal('fetch', submitted(resultWith()));
  await useCreativeStore.getState().executeCreativeAction({ action: 'upscale', prompt: 'upscale prompt', upscale_factor: 4 });
  expect(useCanvasStore.getState().generationHistory[0]).toMatchObject({ action: 'upscale', prompt: 'upscale prompt' });
  await useCreativeStore.getState().executeCreativeAction({ action: 'img2video', prompt: 'animate prompt' });
  expect(useCanvasStore.getState().generationHistory[0]).toMatchObject({ action: 'img2video', prompt: 'animate prompt' });
});
