// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectManagerModal } from '../components/project/ProjectManagerModal';
import { useProjectStore } from '../stores/useProjectStore';
import type { Project } from '../types/project';

const project: Project = { revision: 1,
  id: 'project', name: 'Acceptance canvas', version: 1,
  created_at: '2026-10-13T00:00:00Z', updated_at: '2026-10-13T00:00:00Z',
  canvas: { version: 1, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
};

beforeEach(() => {
  useProjectStore.setState({ ...useProjectStore.getInitialState(), projects: [project], currentProject: project });
});
afterEach(() => { cleanup(); useProjectStore.setState(useProjectStore.getInitialState()); vi.unstubAllGlobals(); });

describe('project rename and delete failure feedback', () => {
  it('keeps the entered rename and shows the HTTP error after a 500', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('failed', { status: 500 })));
    render(<ProjectManagerModal isOpen />);
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Project name...' }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Keep this name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Rename failed (HTTP 500)'));
    expect((screen.getByRole('textbox', { name: 'Project name...' }) as HTMLInputElement).value).toBe('Keep this name');
  });

  it('keeps the entered rename and shows the error when offline', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    render(<ProjectManagerModal isOpen />);
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Project name...' }), { target: { value: 'Offline name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Failed to fetch'));
    expect((screen.getByRole('textbox', { name: 'Project name...' }) as HTMLInputElement).value).toBe('Offline name');
  });

  it('keeps the delete confirmation and shows the error after a failed delete', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('failed', { status: 500 })));
    render(<ProjectManagerModal isOpen />);
    fireEvent.click(screen.getByTitle('Delete project'));
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Delete failed (HTTP 500)'));
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy();
    expect(useProjectStore.getState().projects).toHaveLength(1);
  });
});
