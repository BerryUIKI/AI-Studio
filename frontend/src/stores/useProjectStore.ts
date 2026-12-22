import { create } from 'zustand';
import { useCreativeStore } from './useCreativeStore';
import { Project, ProjectCanvasData } from '../types/project';
import { persistentCanvasNodes, useCanvasStore } from './useCanvasStore';
import { fetchWithSession } from '../api/session';

const STORAGE_ACTIVE_PROJECT_KEY = 'berry_last_active_project_id';
const AUTOSAVE_DEBOUNCE_MS = 1500;

let deletingId: string | null = null;
let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
let hasPendingChangesWhileSaving = false;
let saveCompletion: Promise<void> | null = null;
let initInFlight: Promise<Project | null> | null = null;
let canvasSubscribed = false;

function restoreWorkspace(canvas: Partial<ProjectCanvasData>) {
  const defaults = useCreativeStore.getInitialState();
  useCreativeStore.setState({
    prompt: canvas.draft?.prompt ?? defaults.prompt,
    negativePrompt: canvas.draft?.negativePrompt ?? defaults.negativePrompt,
    referenceImage: null,
    inpaintModalOpen: false,
    upscaleModalOpen: false,
    videoModalOpen: false,
    generationNotice: null,
    error: null,
  });
  useCanvasStore.getState().loadCanvas(canvas);
}

export interface ProjectState {
  currentProject: Project | null;
  projects: Project[];
  isLoading: boolean;
  isSaving: boolean;
  isDirty: boolean;
  lastSavedAt: string | null;
  saveConflict: boolean;
  saveError: string | null;
  projectsUnavailable: boolean;
  autosaveStatus: 'saved' | 'saving' | 'dirty' | 'error';
  isManagerModalOpen: boolean;

  setIsManagerModalOpen: (open: boolean) => void;
  initProject: () => Promise<Project | null>;
  fetchProjects: () => Promise<Project[]>;
  createProject: (name?: string) => Promise<Project | null>;
  openProject: (projectId: string) => Promise<boolean>;
  saveProject: (projectId?: string, asCopy?: boolean) => Promise<boolean>;
  renameProject: (projectId: string, newName: string) => Promise<boolean>;
  deleteProject: (projectId: string) => Promise<boolean>;
  markDirty: () => void;
  triggerAutosave: () => void;
  flushPendingSave: () => Promise<boolean>;
}

export const useProjectStore = create<ProjectState>((set, get) => ({
  currentProject: null,
  projects: [],
  isLoading: false,
  isSaving: false,
  isDirty: false,
  lastSavedAt: null,
  saveConflict: false,
  saveError: null,
  projectsUnavailable: false,
  autosaveStatus: 'saved',
  isManagerModalOpen: false,

  setIsManagerModalOpen: (open) => set({ isManagerModalOpen: open }),

  fetchProjects: async () => {
    try {
      const resp = await fetch('/api/v1/projects');
      if (!resp.ok) {
        set({ projectsUnavailable: true });
        return [];
      }
      const list: Project[] = await resp.json();
      set({ projects: list, projectsUnavailable: false });
      return list;
    } catch (err) {
      console.error('Failed to list projects:', err);
      set({ projectsUnavailable: true });
      return [];
    }
  },

  initProject: () => {
    // Concurrent callers (React StrictMode double effects, remounts) share one
    // initialization so a clean data directory creates a single default project.
    if (initInFlight) return initInFlight;
    initInFlight = (async () => {
      set({ isLoading: true });
      try {
        // Subscribe useCanvasStore changes to automatically mark project dirty
        if (!canvasSubscribed) {
          canvasSubscribed = true;
          useCanvasStore.getState().subscribeCanvasChange(() => {
            get().markDirty();
          });
        }

        const lastId = typeof localStorage !== 'undefined'
          ? localStorage.getItem(STORAGE_ACTIVE_PROJECT_KEY)
          : null;

        let projectToLoad: Project | null = null;

        if (lastId) {
          try {
            const resp = await fetch(`/api/v1/projects/${lastId}`);
            if (resp.ok) {
              projectToLoad = await resp.json();
            }
          } catch {
            // Fall through to list or create
          }
        }

        if (!projectToLoad) {
          const list = await get().fetchProjects();
          // A failed lookup must not be mistaken for an empty library and
          // create a blank project while the real projects are unavailable.
          if (get().projectsUnavailable) {
            set({ saveError: 'Could not load projects. Retry before creating a new one.' });
            return null;
          }
          if (list.length > 0) {
            projectToLoad = list[0];
          }
        }

        if (!projectToLoad) {
          // Create initial project
          projectToLoad = await get().createProject('Untitled Project');
        }

        if (projectToLoad) {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(STORAGE_ACTIVE_PROJECT_KEY, projectToLoad.id);
          }
          set({
            currentProject: projectToLoad,
            isDirty: false,
            autosaveStatus: 'saved',
            lastSavedAt: projectToLoad.updated_at,
            isLoading: false,
          });

          // Restore canvas layout, viewport, asset references, and generation history
          restoreWorkspace(projectToLoad.canvas);
          await get().fetchProjects();
          return projectToLoad;
        }
      } catch (err) {
        console.error('Failed to init project:', err);
      } finally {
        set({ isLoading: false });
        initInFlight = null;
      }
      return null;
    })();
    return initInFlight;
  },

  createProject: async (name = 'Untitled Project') => {
    // If current project has unsaved changes, flush them before switching
    if ((get().isDirty || get().isSaving) && get().currentProject) {
      if (!await get().flushPendingSave()) return null;
    }

    if (autosaveTimer) {
      clearTimeout(autosaveTimer);
      autosaveTimer = null;
    }

    try {
      const resp = await fetchWithSession('/api/v1/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          version: 1,
          canvas: {
            version: 1,
            nodes: [],
            edges: [],
            viewport: { x: 0, y: 0, zoom: 1 },
            generationHistory: [],
          },
        }),
      });

      if (!resp.ok) throw new Error(`Create project failed: HTTP ${resp.status}`);
      const newProj: Project = await resp.json();

      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_ACTIVE_PROJECT_KEY, newProj.id);
      }

      set((state) => ({
        currentProject: newProj,
        projects: [newProj, ...state.projects.filter((p) => p.id !== newProj.id)],
        isDirty: false,
        autosaveStatus: 'saved',
        saveError: null,
        lastSavedAt: newProj.updated_at,
      }));

      // Reset canvas for the new project
      restoreWorkspace(newProj.canvas);
      return newProj;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Create project failed';
      set({ saveError: msg });
      return null;
    }
  },

  openProject: async (projectId: string) => {
    // Flush current project save if dirty
    if ((get().isDirty || get().isSaving) && get().currentProject) {
      if (!await get().flushPendingSave()) return false;
    }

    if (autosaveTimer) {
      clearTimeout(autosaveTimer);
      autosaveTimer = null;
    }

    set({ isLoading: true });
    try {
      const resp = await fetch(`/api/v1/projects/${projectId}`);
      if (!resp.ok) throw new Error(`Open project failed: HTTP ${resp.status}`);
      const proj: Project = await resp.json();

      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_ACTIVE_PROJECT_KEY, proj.id);
      }

      set({
        currentProject: proj,
        isDirty: false,
        autosaveStatus: 'saved',
        saveError: null,
        lastSavedAt: proj.updated_at,
        isManagerModalOpen: false,
      });

      // Restore complete canvas state
      restoreWorkspace(proj.canvas);
      await get().fetchProjects();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Open project failed';
      set({ saveError: msg });
      return false;
    } finally {
      set({ isLoading: false });
    }
  },

  saveProject: async (projectId?: string, asCopy = false) => {
    if (get().saveConflict && !asCopy) return false;
    const targetId = projectId || get().currentProject?.id;
    if (!targetId || targetId === deletingId) return false;

    // Prevent autosave from overwriting if active project has already switched
    if (get().currentProject?.id !== targetId) {
      return false;
    }

    const currentProj = get().currentProject;
    if (!currentProj) return false;

    // If a save is already in-flight for this project, queue follow-up save
    if (get().isSaving) {
      hasPendingChangesWhileSaving = true;
      return true;
    }

    set({ isSaving: true, autosaveStatus: 'saving', saveError: null });
    hasPendingChangesWhileSaving = false;
    let finishSave!: () => void;
    const completion = new Promise<void>((resolve) => { finishSave = resolve; });
    saveCompletion = completion;

    try {
      const canvasState = useCanvasStore.getState();
      const { prompt, negativePrompt } = useCreativeStore.getState();
      const version = currentProj.version;
      const nodes = persistentCanvasNodes(canvasState.nodes);
      const nodeIds = new Set(nodes.map((node) => node.id));
      const canvasPayload = {
        version,
        draft: { prompt, negativePrompt },
        nodes,
        edges: canvasState.edges.filter((edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target)),
        viewport: canvasState.viewport,
        generationHistory: canvasState.generationHistory,
      };

      const resp = await fetchWithSession(asCopy ? '/api/v1/projects' : `/api/v1/projects/${targetId}`, {
        method: asCopy ? 'POST' : 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: asCopy ? `${currentProj.name} (copy)` : currentProj.name,
          expected_revision: asCopy ? undefined : currentProj.revision,
          version,
          canvas: canvasPayload,
        }),
      });

      if (resp.status === 409) {
        set({ saveConflict: true, isDirty: true });
        throw new Error('Another editor changed this project. Save a copy in Projects to keep your edits.');
      }
      if (!resp.ok) throw new Error(`Save failed with HTTP ${resp.status}`);
      const updated: Project = await resp.json();

      // Only update local state if target project is still current
      if (get().currentProject?.id === targetId) {
        if (asCopy) {
          useCreativeStore.getState().closeModals();
          useCreativeStore.getState().setReferenceImage(null);
        }
        if (asCopy && typeof localStorage !== 'undefined') {
          localStorage.setItem(STORAGE_ACTIVE_PROJECT_KEY, updated.id);
        }
        set((state) => ({
          saveConflict: false,
          currentProject: {
            ...updated,
            // Keep current local nodes/edges if modifications were made while saving
            canvas: hasPendingChangesWhileSaving ? currentProj.canvas : updated.canvas,
          },
          projects: asCopy ? [updated, ...state.projects]
            : state.projects.map((p) => (p.id === updated.id ? updated : p)),
          isDirty: hasPendingChangesWhileSaving,
          autosaveStatus: hasPendingChangesWhileSaving ? 'dirty' : 'saved',
          lastSavedAt: updated.updated_at,
          isSaving: false,
        }));
      }

      // If changes occurred during save, trigger follow-up autosave
      if (hasPendingChangesWhileSaving) {
        hasPendingChangesWhileSaving = false;
        get().triggerAutosave();
      }

      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Save failed';
      set({
        isSaving: false,
        autosaveStatus: 'error',
        saveError: msg,
      });
      return false;
    } finally {
      if (saveCompletion === completion) saveCompletion = null;
      finishSave();
    }
  },

  renameProject: async (projectId: string, newName: string) => {
    if (get().currentProject?.id === projectId && !await get().flushPendingSave()) return false;
    const project = get().currentProject?.id === projectId
      ? get().currentProject : get().projects.find((item) => item.id === projectId);
    if (!project) return false;
    try {
      const resp = await fetchWithSession(`/api/v1/projects/${projectId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newName, expected_revision: project.revision }),
      });
      if (resp.status === 409) {
        set({ saveError: 'Project changed elsewhere. Refresh the project list before renaming.' });
        await get().fetchProjects();
        return false;
      }
      if (!resp.ok) throw new Error(`Rename failed (HTTP ${resp.status})`);
      const updated: Project = await resp.json();

      set((state) => ({
        currentProject: state.currentProject?.id === projectId
          ? { ...state.currentProject, name: updated.name, revision: updated.revision }
          : state.currentProject,
        projects: state.projects.map((p) => (p.id === projectId ? { ...p, name: updated.name, revision: updated.revision } : p)),
        saveError: null,
      }));
      return true;
    } catch (error) {
      set({ saveError: error instanceof Error ? error.message : 'Rename failed' });
      return false;
    }
  },

  deleteProject: async (projectId: string) => {
    if (deletingId) return false;
    if (get().currentProject?.id === projectId && !await get().flushPendingSave()) return false;
    if (deletingId) return false;
    deletingId = projectId;
    try {
      const resp = await fetchWithSession(`/api/v1/projects/${projectId}`, { method: 'DELETE' });
      if (!resp.ok) throw new Error(`Delete failed (HTTP ${resp.status})`);

      const projects = get().projects.filter((p) => p.id !== projectId);
      if (get().currentProject?.id !== projectId) {
        set({ projects });
        return true;
      }

      // Detach before opening a replacement so no flush can target the deleted row.
      if (autosaveTimer) clearTimeout(autosaveTimer);
      autosaveTimer = null;
      set({ projects, currentProject: null, isDirty: false, lastSavedAt: null,
        saveError: null, autosaveStatus: 'saved' });
      restoreWorkspace({});
      if (typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_ACTIVE_PROJECT_KEY);

      const opened = projects.length
        ? await get().openProject(projects[0].id)
        : await get().createProject('Untitled Project');
      if (!opened) {
        set({ autosaveStatus: 'error', saveError: 'Project deleted. Open another project or create a new one to resume.' });
      }
      return Boolean(opened);
    } catch (error) {
      set({ saveError: error instanceof Error ? error.message : 'Delete failed' });
      return false;
    } finally {
      deletingId = null;
    }
  },

  markDirty: () => {
    if (get().saveConflict) return;
    // An older save response must not acknowledge edits made after its snapshot.
    if (get().isSaving) hasPendingChangesWhileSaving = true;
    // If not dirty, mark dirty and schedule debounced autosave
    set({ isDirty: true, autosaveStatus: 'dirty' });
    get().triggerAutosave();
  },

  triggerAutosave: () => {
    if (autosaveTimer) {
      clearTimeout(autosaveTimer);
      autosaveTimer = null;
    }

    const targetId = get().currentProject?.id;
    if (!targetId) return;

    autosaveTimer = setTimeout(() => {
      autosaveTimer = null;
      // Guard against saving after project switched
      if (get().currentProject?.id === targetId && get().isDirty) {
        get().saveProject(targetId);
      }
    }, AUTOSAVE_DEBOUNCE_MS);
  },

  flushPendingSave: async () => {
    if (autosaveTimer) {
      clearTimeout(autosaveTimer);
      autosaveTimer = null;
    }
    const currentId = get().currentProject?.id;
    if (!currentId) return true;
    while (get().currentProject?.id === currentId && (get().isSaving || get().isDirty)) {
      if (saveCompletion) {
        await saveCompletion;
        if (get().saveError) return false;
      } else if (get().isSaving || !await get().saveProject(currentId)) {
        return false;
      }
    }
    return get().currentProject?.id === currentId;
  },
}));
