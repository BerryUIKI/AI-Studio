// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useVisiblePolling } from '../hooks/useVisiblePolling';
import { useEngineStore, defaultBuiltinInstances } from '../stores/useEngineStore';
import { useNavigationStore } from '../stores/useNavigationStore';

function Poller({ task }: { task: () => void }) {
  useVisiblePolling(task, 1000);
  return <p>polling</p>;
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('pauses polling while the document is hidden and refreshes on return', async () => {
  const task = vi.fn();
  render(<Poller task={task} />);
  expect(task).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(task).toHaveBeenCalledTimes(2);

  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  document.dispatchEvent(new Event('visibilitychange'));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(task).toHaveBeenCalledTimes(2);

  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  document.dispatchEvent(new Event('visibilitychange'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(task).toHaveBeenCalledTimes(3);
});

it('never overlaps an in-flight poll', async () => {
  let release!: () => void;
  const task = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
  render(<Poller task={task} />);
  expect(task).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(task).toHaveBeenCalledTimes(1);
  await act(async () => { release(); await Promise.resolve(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(task).toHaveBeenCalledTimes(2);
});

it('subscribes to the navigation slice rather than the entire store', () => {
  useNavigationStore.setState({ activeView: 'canvas', viewHistory: ['canvas'] });
  let renders = 0;
  function Consumer() {
    renders += 1;
    useNavigationStore((state) => state.activeView);
    return null;
  }
  render(<Consumer />);
  expect(renders).toBe(1);
  act(() => { useNavigationStore.setState({ viewHistory: ['canvas', 'models'] }); });
  expect(renders).toBe(1);
});

it('exposes engine loading state without whole-store updates re-rendering unrelated slices', () => {
  useEngineStore.setState({ instances: defaultBuiltinInstances, isLoading: false });
  let renders = 0;
  function Consumer() {
    renders += 1;
    useEngineStore((state) => state.isLoading);
    return null;
  }
  render(<Consumer />);
  expect(renders).toBe(1);
  act(() => { useEngineStore.setState({ searchQuery: 'unrelated' }); });
  expect(renders).toBe(1);
});

it('download polling skips in-flight overlap and pauses while hidden', async () => {
  const { useDownloadStore } = await import('../stores/useDownloadStore');
  let release!: () => void;
  const activeTask = { task_id: 't1', model_id: 'm', model_name: 'M', target_engine: 'comfyui', target_path: '/m', status: 'downloading', total_bytes: 10, downloaded_bytes: 5, progress_pct: 50, speed_bps: 1 };
  const fetchMock = vi.fn(() => new Promise<{ ok: boolean; status: number; json: () => Promise<{ tasks: unknown[] }> }>((resolve) => { release = () => resolve({ ok: true, status: 200, json: async () => ({ tasks: [activeTask] }) }); }));
  vi.stubGlobal('fetch', fetchMock);
  useDownloadStore.setState({ tasks: [], isPolling: false, pollTimer: null, revision: 0 });
  useDownloadStore.getState().startPolling();
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await act(async () => { release(); await Promise.resolve(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await act(async () => { release(); await Promise.resolve(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });

  Object.defineProperty(document, 'hidden', { configurable: true, value: true });
  document.dispatchEvent(new Event('visibilitychange'));
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(fetchMock).toHaveBeenCalledTimes(2);

  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  document.dispatchEvent(new Event('visibilitychange'));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  await act(async () => { release(); await Promise.resolve(); });
  useDownloadStore.getState().stopPolling();
  vi.unstubAllGlobals();
});
