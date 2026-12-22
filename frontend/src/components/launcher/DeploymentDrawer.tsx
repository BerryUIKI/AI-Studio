import { fetchWithSession } from '../../api/session';
import { useUiText } from '../../i18n/useUiText';
import { ProgressBar } from '../ui/ProgressBar';
import React, { useState, useEffect, useRef } from 'react';
import { X, Terminal, CheckCircle2, AlertCircle } from 'lucide-react';
import { useEngineStore } from '../../stores/useEngineStore';
import { useVisiblePolling } from '../../hooks/useVisiblePolling';

interface DeploymentDrawerProps {
  isOpen: boolean;
  engineType: 'comfyui' | 'webui';
  mirrorPreset?: string;
  onClose: () => void;
}

export const DeploymentDrawer: React.FC<DeploymentDrawerProps> = ({
  isOpen,
  engineType,
  mirrorPreset,
  onClose,
}) => {
  const ui = useUiText();
  const [phase, setPhase] = useState<string>('checking');
  const [logs, setLogs] = useState<string[]>([]);
  const [isCompleted, setIsCompleted] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  const fetchInstances = useEngineStore((state) => state.fetchInstances);
  const finishedRef = useRef(false);

  useEffect(() => {
    if (!isOpen) return;
    finishedRef.current = false;

    // Reset state
    setPhase('checking');
    setLogs([]);
    setIsCompleted(false);
    setError(null);

    // Trigger installation
    fetchWithSession(`/api/v1/runtime/${engineType}/install`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: mirrorPreset ? JSON.stringify({ mirror_preset: mirrorPreset }) : undefined,
    }).then((response) => { if (!response.ok) throw new Error(ui("ui_installation_request_failed_value", { value1: response.status })); })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : ui("ui_could_not_start_installation")));
  }, [isOpen, engineType, mirrorPreset]);

  useVisiblePolling(async () => {
    if (!isOpen || finishedRef.current) return;
    try {
      const res = await fetch(`/api/v1/runtime/${engineType}/manifest`);
      if (res.ok) {
        const manifest = await res.json();
        setPhase(manifest.phase);

        if (manifest.last_log_line) {
          setLogs((prev) => {
            if (prev[prev.length - 1] !== manifest.last_log_line) {
              return [...prev.slice(-199), manifest.last_log_line];
            }
            return prev;
          });
        }

        // Observed phase changes do not imply a measured percentage.
        switch (manifest.phase) {
          case 'completed':
            finishedRef.current = true;
            setIsCompleted(true);
            fetchInstances();
            break;
          case 'failed':
          case 'interrupted':
            finishedRef.current = true;
            setError(manifest.error_message || ui("ui_installation_encountered_an_error"));
            break;
        }
      }
    } catch {
      // Continue polling
    }
  }, 1500);

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [logs]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-y-0 right-0 z-50 flex w-full max-w-lg flex-col bg-slate-900 border-l border-slate-800 shadow-2xl text-slate-100 select-none animate-in slide-in-from-right duration-200">
      {/* Header */}
      <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800 bg-slate-950/60">
        <div className="flex items-center space-x-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-500/20 text-indigo-400 border border-indigo-500/30">
            <Terminal className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-slate-100">
              {ui("ui_deploying")}{engineType === 'comfyui' ? ui("ui_comfyui") : ui("ui_sd_webui")}
            </h2>
            <p className="text-[11px] text-slate-400">{ui("ui_sandboxed_isolated_runtime")}</p>
          </div>
        </div>
        <button
          onClick={onClose}
          className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200 transition-colors"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Progress & Current Step */}
      <div className="px-5 py-4 bg-slate-950/40 border-b border-slate-800/80">
        <div className="flex items-center justify-between text-xs mb-2">
          <span className="font-semibold text-slate-300 capitalize">
            {ui("ui_phase")}{phase.replace('_', ' ')}
          </span>
          <span className="font-mono text-indigo-400 font-bold">{isCompleted ? ui("ui_complete") : ui("ui_waiting_for_observed_progress")}</span>
        </div>

        {/* Progress Bar */}
        <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
          <ProgressBar label={ui("ui_engine_installation")} value={isCompleted ? 100 : undefined}
            className={error ? 'text-red-500' : isCompleted ? 'text-emerald-500' : 'text-indigo-500'} />
        </div>

        {error && (
          <div className="mt-3 p-2.5 rounded-lg bg-red-500/10 border border-red-500/20 text-xs text-red-400 flex items-center space-x-2">
            <AlertCircle className="w-4 h-4 flex-shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {isCompleted && (
          <div className="mt-3 p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-xs text-emerald-400 flex items-center space-x-2">
            <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
            <span>{ui("ui_engine_successfully_deployed_and_ready_to_run")}</span>
          </div>
        )}
      </div>

      {/* Terminal Output */}
      <div className="flex-1 p-4 bg-slate-950 overflow-y-auto font-mono text-xs leading-relaxed text-slate-400 space-y-1">
        {logs.map((log, idx) => (
          <div key={idx} className="break-all whitespace-pre-wrap">
            <span className="text-slate-600 mr-2">{'>'}</span>
            <span className={log.includes('ERROR') ? 'text-red-400' : log.includes('INFO') ? 'text-indigo-300' : 'text-slate-300'}>
              {log}
            </span>
          </div>
        ))}
        <div ref={logEndRef} />
      </div>

      {/* Footer Controls */}
      <div className="p-4 border-t border-slate-800 bg-slate-950/60 flex items-center justify-between">
        <span className="text-[11px] text-slate-500 font-mono">{ui("ui_zero_host_pollution_guaranteed")}</span>
        <button
          onClick={onClose}
          className="px-4 py-1.5 text-xs font-semibold text-white bg-slate-800 hover:bg-slate-700 rounded-lg transition-colors border border-slate-700"
        >
          {isCompleted || error ? ui("ui_close") : ui("ui_minimize_to_background")}
        </button>
      </div>
    </div>
  );
};
