// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SettingsView } from '../components/settings/SettingsView';
import { ProviderRegistry } from '../components/cloud/ProviderRegistry';
import { customProviders } from '../api/customProviders';

vi.mock('../api/customProviders', async (original) => {
  const actual = await original<typeof import('../api/customProviders')>();
  return { ...actual, customProviders: { list: vi.fn(), save: vi.fn(), remove: vi.fn() } };
});

beforeEach(() => {
  vi.mocked(customProviders.list).mockResolvedValue([]);
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/v1/agent/llm/config')) {
      return new Response(JSON.stringify({ provider: 'llama_server', model: 'qwen2.5', base_url: 'http://127.0.0.1:8080/v1', enabled: true }), { status: 200 });
    }
    if (url.includes('/api/v1/cloud/providers')) {
      return new Response(JSON.stringify([{ id: 'fal', name: 'fal.ai', description: 'Image host', is_configured: false,
        supported_models: [], capabilities: ['txt2img'], upload_disclosure: '', website_url: 'https://fal.ai' }]), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('opens Image models when the first-image guide requests cloud setup', async () => {
  render(<ProviderRegistry initialKind="image" />);
  expect(await screen.findByText('fal.ai')).toBeTruthy();
  expect(screen.queryByText('OpenAI')).toBeNull();
});

it('returns to the canvas from cloud setup with a back action', async () => {
  const back = vi.fn();
  render(<SettingsView initialSection="cloud" initialProviderKind="image" onReturnToCanvas={back} />);
  expect(await screen.findByText('fal.ai')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Back to canvas' }));
  expect(back).toHaveBeenCalledOnce();
});
