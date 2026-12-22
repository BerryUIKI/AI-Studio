import { fetchWithSession } from '../api/session';
import { listDownloadTasks } from '../api/modelDownloads';
import { create } from 'zustand';
import { useModelHubStore } from './useModelHubStore';

let fetching = false;
let visibilityListener: (() => void) | null = null;

export type DownloadTaskStatus = 'pending' | 'downloading' | 'paused' | 'completed' | 'failed' | 'cancelled';

export interface DownloadTask {
  task_id: string;
  model_id: string;
  model_name: string;
  target_engine: string;
  target_path: string;
  status: DownloadTaskStatus;
  total_bytes: number;
  downloaded_bytes: number;
  progress_pct: number;
  speed_bps: number;
  eta_seconds?: number | null;
  error_message?: string | null;
}

interface DownloadState {
  tasks: DownloadTask[];
  isDrawerOpen: boolean;
  isPolling: boolean;
  pollTimer: number | null;
  revision: number;

  setDrawerOpen: (open: boolean) => void;
  toggleDrawer: () => void;
  fetchTasks: () => Promise<void>;
  startDownload: (modelId: string, targetEngine?: string, mirrorPreset?: string) => Promise<DownloadTask | null>;
  pauseTask: (taskId: string) => Promise<boolean>;
  resumeTask: (taskId: string) => Promise<boolean>;
  cancelTask: (taskId: string) => Promise<boolean>;
  startPolling: () => void;
  stopPolling: () => void;

  // Computed metrics
  getActiveCount: () => number;
  getTotalSpeedBps: () => number;
}

export const useDownloadStore = create<DownloadState>((set, get) => ({
  tasks: [],
  isDrawerOpen: false,
  isPolling: false,
  pollTimer: null,
  revision: 0,

  setDrawerOpen: (open) => set({ isDrawerOpen: open }),
  toggleDrawer: () => set((state) => ({ isDrawerOpen: !state.isDrawerOpen })),

  fetchTasks: async () => {
    if (fetching) return;
    fetching = true;
    try {
      {
        const revision = get().revision;
        const tasks = await listDownloadTasks();
        if (revision !== get().revision) return;
        const newlyCompleted = tasks.some((task) => task.status === 'completed'
          && get().tasks.find((previous) => previous.task_id === task.task_id)?.status !== 'completed');
        set({ tasks });
        if (newlyCompleted) void useModelHubStore.getState().fetchCatalog();

        // Auto manage polling based on active tasks
        const hasActive = tasks.some((t) => t.status === 'downloading' || t.status === 'pending');
        if (!hasActive && get().isPolling) {
          get().stopPolling();
        }
      }
    } catch {
      // Ignore network errors in polling
    } finally {
      fetching = false;
    }
  },

  startDownload: async (modelId: string, targetEngine = 'comfyui', mirrorPreset?: string) => {
    try {
      const res = await fetchWithSession('/api/v1/models/hub/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model_id: modelId,
          target_engine: targetEngine,
          mirror_preset: mirrorPreset,
        }),
      });

      if (!res.ok) {
        throw new Error(`Failed to start download: ${res.statusText}`);
      }

      const task: DownloadTask = await res.json();
      set((state) => {
        const filtered = state.tasks.filter((t) => t.task_id !== task.task_id);
        return { tasks: [task, ...filtered] };
      });

      // Start polling
      get().startPolling();
      return task;
    } catch (err) {
      console.error('Download error:', err);
      return null;
    }
  },

  pauseTask: async (taskId: string) => {
    try {
      const res = await fetchWithSession(`/api/v1/models/hub/tasks/${taskId}/pause`, { method: 'POST' });
      if (res.ok) {
        set((state) => ({
          tasks: state.tasks.map((t) => (t.task_id === taskId ? { ...t, status: 'paused', speed_bps: 0 } : t)),
        }));
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  },

  resumeTask: async (taskId: string) => {
    try {
      const res = await fetchWithSession(`/api/v1/models/hub/tasks/${taskId}/resume`, { method: 'POST' });
      if (res.ok) {
        set((state) => ({
          tasks: state.tasks.map((t) => (t.task_id === taskId ? { ...t, status: 'downloading' } : t)),
        }));
        get().startPolling();
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  },

  cancelTask: async (taskId: string) => {
    try {
      const res = await fetchWithSession(`/api/v1/models/hub/tasks/${taskId}`, { method: 'DELETE' });
      if (res.ok) {
        set((state) => ({
          tasks: state.tasks.filter((t) => t.task_id !== taskId),
          revision: state.revision + 1,
        }));
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  },

  startPolling: () => {
    if (get().isPolling) return;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void get().fetchTasks();
    }, 2000) as unknown as number;
    if (typeof document !== 'undefined' && visibilityListener === null) {
      visibilityListener = () => {
        if (!document.hidden && get().isPolling) void get().fetchTasks();
      };
      document.addEventListener('visibilitychange', visibilityListener);
    }
    set({ isPolling: true, pollTimer: timer });
  },

  stopPolling: () => {
    const { pollTimer } = get();
    if (pollTimer !== null) {
      clearInterval(pollTimer);
    }
    if (typeof document !== 'undefined' && visibilityListener !== null) {
      document.removeEventListener('visibilitychange', visibilityListener);
      visibilityListener = null;
    }
    set({ isPolling: false, pollTimer: null });
  },

  getActiveCount: () => {
    return get().tasks.filter((t) => t.status === 'downloading' || t.status === 'pending').length;
  },

  getTotalSpeedBps: () => {
    return get().tasks
      .filter((t) => t.status === 'downloading')
      .reduce((acc, t) => acc + (t.speed_bps || 0), 0);
  },
}));
