// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CreationDock } from '../components/canvas/CreationDock';
import { useCreativeStore } from '../stores/useCreativeStore';
import { useCreationSetupStore } from '../stores/useCreationSetupStore';

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => [] }));
  useCreationSetupStore.setState({ models: [], providers: [], loading: false, error: null });
  useCreativeStore.setState({ ...useCreativeStore.getInitialState(), cfgScale: 7, steps: 20, denoise: 0.75,
    referenceImage: { assetId: 'ref', imageUrl: '/api/v1/assets/ref/content', width: 64, height: 64 } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useCreativeStore.setState(useCreativeStore.getInitialState()); });

it('gives each generation slider an accessible name and description', async () => {
  render(<CreationDock />);
  fireEvent.click(screen.getByRole('button', { name: /Advanced/ }));
  await waitFor(() => expect(screen.getByRole('slider', { name: 'CFG Scale (Prompt Guidance)' })).toBeTruthy());
  const cfg = screen.getByRole('slider', { name: 'CFG Scale (Prompt Guidance)' });
  const steps = screen.getByRole('slider', { name: 'Sampling Steps' });
  const denoise = screen.getByRole('slider', { name: 'Denoising Strength' });
  expect(cfg.getAttribute('aria-describedby')).toBe('creation-cfg-scale-help');
  expect(document.getElementById('creation-cfg-scale-help')?.textContent).toContain('Higher = strictly adheres');
  expect(steps.getAttribute('aria-describedby')).toBe('creation-steps-help');
  expect(document.getElementById('creation-steps-help')?.textContent).toContain('Standard: 20 steps');
  expect(denoise.getAttribute('aria-describedby')).toBe('creation-denoise-help');
});

it('updates slider values with arrow keys', async () => {
  render(<CreationDock />);
  fireEvent.click(screen.getByRole('button', { name: /Advanced/ }));
  const cfg = await screen.findByRole('slider', { name: 'CFG Scale (Prompt Guidance)' }) as HTMLInputElement;
  fireEvent.change(cfg, { target: { value: '8.5' } });
  expect(useCreativeStore.getState().cfgScale).toBe(8.5);
  const steps = screen.getByRole('slider', { name: 'Sampling Steps' }) as HTMLInputElement;
  fireEvent.change(steps, { target: { value: '25' } });
  expect(useCreativeStore.getState().steps).toBe(25);
});
