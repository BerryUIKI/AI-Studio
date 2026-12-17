import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useCreativeStore } from '../stores/useCreativeStore';
import { useCanvasStore } from '../stores/useCanvasStore';
import { useProjectStore } from '../stores/useProjectStore';
import type { Project, ProjectCanvasData } from '../types/project';

const project: Project = { revision: 1,
  id: 'race', name: 'Undo save race', version: 1,
  created_at: '2026-10-13T00:00:00Z', updated_at: '2026-10-13T00:00:00Z',
  canvas: { version: 1, nodes: [{ id: 'image', type: 'imageCard',
    position: { x: 100, y: 100 }, data: { imageUrl: '/api/v1/assets/fixture/content', width: 1024, height: 768 } }],
  edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
};
let unsubscribe: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  useProjectStore.setState({ ...useProjectStore.getInitialState(), currentProject: project, projects: [project] });
  useCanvasStore.getState().loadCanvas(project.canvas);
  unsubscribe = useCanvasStore.getState().subscribeCanvasChange(() => useProjectStore.getState().markDirty());
});
afterEach(async () => {
  unsubscribe();
  useProjectStore.setState(useProjectStore.getInitialState());
  await useProjectStore.getState().flushPendingSave();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('saves an undo made while the deletion snapshot is still in flight', async () => {
  let finishFirst!: (response: Response) => void;
  const first = new Promise<Response>((resolve) => { finishFirst = resolve; });
  const payloads: { canvas: ProjectCanvasData; version: number; name: string }[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    if (url === '/api/v1/auth/session') {
      return Promise.resolve(new Response(JSON.stringify({ session_token: 'test-token' }), { status: 200 }));
    }
    const payload = JSON.parse(String(init.body)) as (typeof payloads)[number];
    payloads.push(payload);
    if (payloads.length === 1) return first;
    return Promise.resolve(new Response(JSON.stringify({ ...project, ...payload }), { status: 200 }));
  }));
  useCanvasStore.getState().removeNode('image');
  const saving = useProjectStore.getState().saveProject();
  await vi.advanceTimersByTimeAsync(0);
  expect(payloads[0].canvas.nodes).toHaveLength(0);
  useCanvasStore.getState().undo();
  expect(useCanvasStore.getState().nodes).toHaveLength(1);
  finishFirst(new Response(JSON.stringify({ ...project, ...payloads[0] }), { status: 200 }));
  await saving;
  expect(useProjectStore.getState().isDirty).toBe(true);
  await vi.advanceTimersByTimeAsync(1600);
  expect(payloads).toHaveLength(2);
  expect(payloads[1].canvas.nodes[0].id).toBe('image');
  expect(useProjectStore.getState().currentProject?.canvas.nodes[0].id).toBe('image');
  expect(useProjectStore.getState().autosaveStatus).toBe('saved');
});

it('waits for both the active save and the restored snapshot before switching projects', async () => {
  const other: Project = { ...project, id: 'other', name: 'Other project' };
  let finishFirst!: (response: Response) => void;
  const first = new Promise<Response>((resolve) => { finishFirst = resolve; });
  const requests: string[] = [];
  const payloads: { canvas: ProjectCanvasData; version: number; name: string }[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    requests.push(`${init?.method || 'GET'} ${url}`);
    if (init?.method === 'PUT') {
      const payload = JSON.parse(String(init.body)) as (typeof payloads)[number];
      payloads.push(payload);
      if (payloads.length === 1) return first;
      return Promise.resolve(new Response(JSON.stringify({ ...project, ...payload }), { status: 200 }));
    }
    return Promise.resolve(new Response(JSON.stringify(url === '/api/v1/projects' ? [other] : other), { status: 200 }));
  }));
  useCanvasStore.getState().removeNode('image');
  const saving = useProjectStore.getState().saveProject();
  useCanvasStore.getState().undo();
  const opening = useProjectStore.getState().openProject('other');
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toEqual(['PUT /api/v1/projects/race']);
  finishFirst(new Response(JSON.stringify({ ...project, ...payloads[0] }), { status: 200 }));
  await Promise.all([saving, opening]);
  expect(payloads).toHaveLength(2);
  expect(payloads[1].canvas.nodes[0].id).toBe('image');
  expect(requests.slice(0, 3)).toEqual(['PUT /api/v1/projects/race', 'PUT /api/v1/projects/race', 'GET /api/v1/projects/other']);
  expect(useProjectStore.getState().currentProject?.id).toBe('other');
});

it.each(['open', 'create'])('retains the current canvas when its save fails before %s', async (operation) => {
  const requests: string[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    requests.push(`${init?.method || 'GET'} ${url}`);
    return Promise.resolve(init?.method === 'PUT'
      ? new Response('Save failed', { status: 500 })
      : new Response(JSON.stringify({ ...project, id: 'other' }), { status: 200 }));
  }));
  useProjectStore.getState().markDirty();
  const result = operation === 'open' ? await useProjectStore.getState().openProject('other')
    : await useProjectStore.getState().createProject('Other');
  expect(result).toBe(operation === 'open' ? false : null);
  expect(requests).toEqual(['PUT /api/v1/projects/race']);
  expect(useProjectStore.getState().currentProject?.id).toBe('race');
  expect(useCanvasStore.getState().nodes[0].id).toBe('image');
});

it('retains a conflicting canvas and recovers the latest local edits as a new project', async () => {
  const methods: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/api/v1/auth/session') return Response.json({ session_token: 'test' });
    methods.push(init.method!);
    const body = JSON.parse(String(init.body));
    if (init.method === 'PUT') {
      expect(body.expected_revision).toBe(project.revision);
      return new Response(null, { status: 409 });
    }
    expect(url).toBe('/api/v1/projects');
    expect(body.expected_revision).toBeUndefined();
    return Response.json({ ...project, ...body, id: 'copy' });
  }));
  const store = useProjectStore.getState;
  store().markDirty();
  expect(await store().flushPendingSave()).toBe(false);
  expect(store()).toMatchObject({ isDirty: true, saveConflict: true });
  useCanvasStore.getState().setViewport({ x: 20, y: 0, zoom: 1 });
  expect(await store().openProject('other')).toBe(false);
  expect(await store().saveProject(undefined, true)).toBe(true);
  expect(store().currentProject?.canvas.viewport.x).toBe(20);
  expect(store()).toMatchObject({ currentProject: { id: 'copy' }, saveConflict: false, isDirty: false });
  expect(methods).toEqual(['PUT', 'POST']);
});

it.each([true, false])('drains pending writes before deletion and detaches even if fallback fails (open=%s)', async (ok) => {
  const store = useProjectStore.getState;
  useProjectStore.setState({ projects: [project, { ...project, id: 'b' }] });
  const writes: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/auth/session') return Response.json({ session_token: 'test' });
    if (init?.method) writes.push(init.method);
    if (init?.method === 'PUT') return Response.json({ ...project, revision: 2 });
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    if (url.endsWith('/b')) return ok ? Response.json({ ...project, id: 'b' }) : new Response(null, { status: 500 });
    return Response.json([]);
  }));
  store().markDirty();
  const saving = store().saveProject();
  store().markDirty();
  expect(await store().deleteProject(project.id)).toBe(ok);
  await saving;
  await vi.advanceTimersByTimeAsync(3000);
  expect(writes).toEqual(['PUT', 'PUT', 'DELETE']);
  expect(store().currentProject?.id).toBe(ok ? 'b' : undefined);
  if (!ok) {
    expect(store().saveError).toMatch(/Open another/);
    expect(useCanvasStore.getState().nodes).toEqual([]);
  }
});

it('creates a replacement after deleting the only dirty project', async () => {
  const requests: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/api/v1/auth/session') return Response.json({ session_token: 'test' });
    requests.push(init.method!);
    return Response.json(init.method === 'POST' ? { ...project, id: 'replacement' } : project);
  }));
  useProjectStore.getState().markDirty();
  expect(await useProjectStore.getState().deleteProject(project.id)).toBe(true);
  expect(requests).toEqual(['PUT', 'DELETE', 'POST']);
  expect(useProjectStore.getState().currentProject?.id).toBe('replacement');
});

it('restores project drafts without carrying editing sources into another submission', async () => {
  const projects = useProjectStore.getState;
  const creative = useCreativeStore.getState;
  const records = new Map([['race', project], ['b', { ...project, id: 'b' }]]);
  let submission: Record<string, unknown> | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/v1/auth/session') return Response.json({ session_token: 'test' });
    if (url.endsWith('/submit')) {
      submission = JSON.parse(String(init?.body));
      return new Response(null, { status: 400 });
    }
    if (url.endsWith('/projects')) return Response.json([...records.values()]);
    const id = url.split('/').pop()!;
    if (init?.method === 'PUT') records.set(id, { ...records.get(id), ...JSON.parse(String(init.body)), revision: 2 });
    return Response.json(records.get(id));
  }));
  creative().setPrompt('Draft A');
  creative().setNegativePrompt('Exclude A');
  creative().openInpaint({ assetId: 'a-image', imageUrl: 'a.png', width: 10, height: 10 });
  expect(projects().isDirty).toBe(true);
  expect(await projects().openProject('b')).toBe(true);
  expect(creative()).toMatchObject({ referenceImage: null, inpaintModalOpen: false });
  expect(creative().prompt).toBe(useCreativeStore.getInitialState().prompt);
  creative().setPrompt('Draft B');
  await creative().executeCreativeAction();
  expect(submission).toMatchObject({ project_id: 'b', action: 'txt2img', prompt: 'Draft B' });
  expect(submission).not.toHaveProperty('input_image_id');
  creative().openImg2Video({ assetId: 'b-image', imageUrl: 'b.png', width: 10, height: 10 });
  expect(await projects().openProject('race')).toBe(true);
  expect(creative()).toMatchObject({ prompt: 'Draft A', negativePrompt: 'Exclude A', referenceImage: null, videoModalOpen: false });
  expect(projects().isDirty).toBe(false);
});
