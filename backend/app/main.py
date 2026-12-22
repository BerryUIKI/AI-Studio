"""FastAPI application entrypoint for Berry AI Studio."""

import asyncio
import hashlib
from contextlib import asynccontextmanager
import json
import logging
import time
import uuid
import os
from pathlib import Path
from typing import Any, AsyncIterator, Dict, List, Optional

from fastapi import FastAPI, Form, HTTPException, Request, WebSocket, WebSocketDisconnect, UploadFile, File, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse
from pydantic import BaseModel

from app.core.cache import cache_store
from app.nodes.registry import registry
from app.runners.api_runner import NODE_RUNNERS, run_input_text_node
from app.runners.comfy_runner import comfy_client, run_comfy_txt2img_node
from app.runners.creative_runner import creative_runner
from app.core.creative_tasks import creative_tasks
from app.core.creation_services import CreationServices
from app.core.task_control import TaskControlService
from app.core.asset_service import AssetService
from app.api.custom_providers import router as custom_providers_router
from app.core.engine_service import EngineService
from app.core.workflow_service import WorkflowExecutionService, WorkflowPlanError
from app.api.creative import create_creative_router
from app.core.hub_inventory import reconcile_hub_inventory
from app.core.agent_service import AgentService
from app.schemas.agent import (
    AgentChatRequest,
    AgentChatResponse,
    AgentExecuteProposalRequest,
    AgentProposal,
)
from app.core.workflow_validator import WorkflowValidator
from app.core.workflow_repair import WorkflowRepairer
from app.core.workflow_catalog import WorkflowCatalog
from app.schemas.workflow_analysis import (
    WorkflowValidationReport,
    WorkflowRepairResult,
)
from app.core.session import session_manager, should_require_token, ALLOWED_ORIGINS
from app.core.task_registry import task_registry
from app.runtime.open_directory import open_directory
from app.runtime.uninstall import uninstall_managed
from app.core.workflow_runs import WorkflowEventSink, workflow_runs
from app.core.media_validator import (
    MEDIA_SECURITY_HEADERS,
)
from app.runtime.supervisor import supervisor
from app.runtime.webui_supervisor import webui_supervisor
from app.runtime.llama_server.llama_supervisor import (
    llama_server_supervisor,
    LlamaServerRuntimeStatus,
    LlamaModelInfo,
)
from app.runtime.engine_manager import engine_manager
from app.runtime.hardware import check_hardware_readiness, get_gpu_stats
from app.core.workers import BlockingSnapshot, mutate_process, run_blocking
from app.runtime.installer import installer, mirror_manager
from app.runtime.credentials import credentials_manager, redact_key
from app.storage.model_store import model_store
from app.schemas.creative import CreativeActionRequest, CreativeActionResult
from app.schemas.cloud import (
    CloudProviderId,
    CloudProviderInfo,
    LLMConfig,
    SetCredentialRequest,
    SetLLMConfigRequest,
    TestKeyRequest,
    TestKeyResult,
)
from app.schemas.engine import (
    EngineConfig,
    EngineConfigResponse,
    EngineConfigUpdateRequest,
    EngineConnection,
    EngineConnectRequest,
    EngineInstallManifest,
    EngineInstallRequest,
    EngineOwnership,
    EngineType,
    EngineUpdateManifest,
    LauncherConfig,
    ManagerStatusResponse,
    ShutdownRequest,
    ShutdownResponse,
    EngineInstanceInfo,
    EngineInstancesResponse,
    DetectedEngineInfo,
    EngineDetectResponse,
    EngineBindRequest,
    MirrorPresetInfo,
    MirrorConfigResponse,
    UpdateMirrorConfigRequest,
    EngineLogResponse,
    RuntimeStartResponse,
)
from app.schemas.hardware import HardwareReadiness, GpuStatsResponse
from app.schemas.model import ModelRecord, ModelRoot, ModelRootCreate
from app.schemas.model_hub import (
    HubCatalogResponse,
    HardwareEvaluationRequest,
    HardwareEvaluationResponse,
    StartDownloadRequest,
    DownloadTaskInfo,
    DownloadTasksResponse,
)
from app.storage.hub_catalog import HubCatalog
from app.runtime.hardware_evaluator import evaluate_hardware
from app.runtime.model_downloader import model_downloader
from app.schemas.node import NodeDefinition
from app.schemas.project import Project, ProjectCreate, ProjectUpdate, AssetRecord
from app.schemas.task import WorkflowRunRequest, WorkflowSubscription
from app.schemas.task import TaskRecord
from app.storage.task_store import task_store
from app.schemas.workflow import ExecutionPlan, WorkflowGraph
from app.storage.asset_store import asset_store
from app.storage.db import db_manager
from app.storage.project_store import ProjectConflictError, project_store

# Register ComfyUI node runners
NODE_RUNNERS["image.comfy.txt2img"] = run_comfy_txt2img_node

# Import builtin nodes to trigger auto-registration
import app.nodes.builtin  # noqa: F401

def setup_logging() -> None:
    """Configure centralized logging format and level."""
    log_level = os.environ.get("LOG_LEVEL", "INFO").upper()
    logging.basicConfig(
        level=getattr(logging, log_level, logging.INFO),
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
        force=True,
    )


def setup_no_proxy() -> None:
    """Ensure local loopback addresses bypass any HTTP/HTTPS proxies (such as Clash)."""
    current_no_proxy = os.environ.get("NO_PROXY", os.environ.get("no_proxy", ""))
    needed = ["localhost", "127.0.0.1", "::1", "0.0.0.0"]
    existing = [p.strip() for p in current_no_proxy.split(",") if p.strip()]
    for n in needed:
        if n not in existing:
            existing.append(n)
    merged = ",".join(existing)
    os.environ["NO_PROXY"] = merged
    os.environ["no_proxy"] = merged


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    setup_logging()
    setup_no_proxy()
    logger.info("Berry AI Studio API starting up...")
    # Native clients (Rust launcher, Tauri shell) cannot read the injected page,
    # so the token is also published inside the app-owned data directory.
    pinned = session_manager.publish_token()
    if pinned is not None:
        logger.info("Session token published for native clients: %s", pinned)
    else:
        logger.warning(
            "Native clients (berry.exe launcher, desktop shell) will not be able to "
            "authenticate lifecycle requests until the session token can be published."
        )
    await task_store.reconcile_interrupted()
    
    # Startup reconciliation: reconcile orphan cache entries whose assets are missing
    try:
        await cache_store.reconcile_orphan_references_async()
    except Exception as e:
        logger.warning(f"Failed to reconcile cache output references on startup: {e}")

    # Auto-start embedded llama-server if installed in isolated app engine directory
    try:
        if await run_blocking(llama_server_supervisor.is_installed) and not await run_blocking(llama_server_supervisor.is_running):
            models = await run_blocking(llama_server_supervisor.list_local_models)
            if models:
                logger.info(f"Detected installed embedded llama-server, auto-starting with {models[0].name}...")
                await mutate_process("llama", llama_server_supervisor.start, models[0].name)
    except Exception as e:
        logger.warning(f"Failed to auto-start embedded llama-server: {e}")

    inventory_warmup = asyncio.create_task(model_store.scan_all_roots_async())
    try:
        yield
    finally:
        logger.info("Berry AI Studio API shutting down...")
        try:
            outcomes = await asyncio.gather(workflow_runs.shutdown(), creative_tasks.shutdown(), return_exceptions=True)
            inventory_warmup.cancel()
            await asyncio.gather(inventory_warmup, return_exceptions=True)
            try:
                if await run_blocking(llama_server_supervisor.is_running):
                    logger.info("Stopping embedded llama-server process...")
                    await mutate_process("llama", llama_server_supervisor.stop)
            except Exception as e:
                logger.debug(f"Error stopping llama-server on shutdown: {e}")
            for outcome in outcomes:
                if isinstance(outcome, BaseException):
                    raise outcome
        finally:
            await db_manager.close()


setup_logging()
setup_no_proxy()
logger = logging.getLogger("berry_ai_studio")

app = FastAPI(
    title="Berry AI Studio Engine API",
    description="Lightweight, API-first creative engine with persistent projects and deterministic caching",
    version="0.1.2",
    lifespan=lifespan,
)

# Enable CORS for local web canvas and desktop clients
app.add_middleware(
    CORSMiddleware,
    allow_origins=list(ALLOWED_ORIGINS),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def security_boundary_middleware(request: Request, call_next):
    origin = request.headers.get("origin")

    # 1. Reject untrusted cross-origin requests
    if origin and not session_manager.is_origin_allowed(origin):
        logger.warning(f"Blocked request from untrusted origin: {origin} to {request.url.path}")
        return JSONResponse(
            status_code=403,
            content={"detail": "Cross-origin request forbidden from untrusted origin"},
        )

    # 2. Sensitive reads and mutations require the per-launch session token
    if should_require_token(request.url.path, request.method):
        token = session_manager.extract_token(request)
        if not token:
            return JSONResponse(
                status_code=401,
                content={"detail": "Session token required for this operation"},
            )
        if not session_manager.is_valid_token(token):
            return JSONResponse(
                status_code=401,
                content={"detail": "Invalid or expired session token"},
            )

    response = await call_next(request)
    return response


# Active run cancellation tracker: run_id -> asyncio.Event
active_cancellations: Dict[str, asyncio.Event] = {}


@app.get("/health")
async def health_check() -> dict[str, str]:
    """Health check endpoint for liveness probes."""
    return {"status": "ok", "service": "ai-workflow-backend"}


@app.get("/api/v1/auth/session")
async def get_session_token(request: Request) -> dict[str, str]:
    """Deliver the per-launch token to trusted dev origins or local processes.

    The packaged app receives the token through the injected index page instead;
    this endpoint exists for the vite dev-server flow where the page is served
    by a different origin that the backend already trusts.
    """
    origin = request.headers.get("origin")
    if origin and not session_manager.is_origin_allowed(origin):
        raise HTTPException(status_code=403, detail="Cross-origin request forbidden")
    return {"session_token": session_manager.get_token()}


@app.get("/api/v1/info")
async def system_info() -> dict[str, object]:
    installed = supervisor.is_installed()
    return {
        "name": "Berry AI Studio",
        "version": "0.1.2",
        "runners": {
            "api": {"status": "ready", "type": "cloud"},
            "comfyui": {"status": "optional", "installed": installed, "connected": False},
        },
        "cache": {"items_cached": cache_store.size()},
    }


app_start_time = time.time()
launcher_config = LauncherConfig(port=int(os.environ.get("BERRY_PORT", "8000")))
gpu_stats_snapshot = BlockingSnapshot(lambda: get_gpu_stats(), ttl=2.0)


# ---------------------------------------------------------------------------
# Launcher & Environment Manager Endpoints (L01-L12)
# ---------------------------------------------------------------------------

@app.get("/api/v1/manager/status", response_model=ManagerStatusResponse)
async def manager_status() -> ManagerStatusResponse:
    """Return unified environment and process status for Berry, engines, and models."""
    frontend_dir = Path(__file__).resolve().parent.parent.parent / "frontend" / "dist"
    frontend_packaged = (frontend_dir / "index.html").is_file()

    managed_comfy = engine_manager.get_engine("managed_comfyui")
    managed_web = engine_manager.get_engine("managed_webui")
    external_list = [e for e in engine_manager.list_engines() if e.ownership == EngineOwnership.EXTERNAL]

    configured_clouds = sum(1 for p in credentials_manager.list_providers() if p.is_configured)
    models_count = model_store.inventory_count()

    active_tasks_count = task_registry.active_tasks_count()

    return ManagerStatusResponse(
        app_name="Berry AI Studio",
        version="0.1.2",
        pid=os.getpid(),
        uptime_seconds=round(time.time() - app_start_time, 2),
        port=launcher_config.port,
        frontend_packaged=frontend_packaged,
        managed_comfyui=managed_comfy,
        managed_webui=managed_web,
        external_engines=external_list,
        cloud_providers_configured=configured_clouds,
        models_indexed=models_count,
        active_tasks=active_tasks_count,
        launcher_config=launcher_config,
    )


@app.get("/api/v1/system/info", response_model=HardwareReadiness)
async def get_system_hardware_info() -> HardwareReadiness:
    """Return hardware readiness diagnostics, GPU vendor info, and storage metrics (M8, M11)."""
    return await check_hardware_readiness()


@app.get("/api/v1/manager/config", response_model=LauncherConfig)
async def get_launcher_config() -> LauncherConfig:
    """Get current launcher configuration."""
    return launcher_config


@app.post("/api/v1/manager/config", response_model=LauncherConfig)
async def set_launcher_config(config: LauncherConfig) -> LauncherConfig:
    """Update launcher configuration."""
    global launcher_config
    launcher_config = config
    return launcher_config


@app.post("/api/v1/manager/shutdown", response_model=ShutdownResponse)
async def manager_shutdown(request: ShutdownRequest) -> ShutdownResponse:
    """
    Explicit controlled shutdown of Berry AI Studio (L07).
    Guards active generation tasks and predictably terminates managed engines if configured.
    Never terminates external user engines.
    """
    active_count = task_registry.active_tasks_count()
    if active_count > 0 and not request.force:
        raise HTTPException(
            status_code=409,
            detail=f"Cannot shutdown: {active_count} active generation task(s) running. Provide force=true to abort tasks.",
        )

    # Abort active tasks if forced
    if active_count > 0:
        for task in task_registry.list_active_tasks():
            task_registry.cancel_task(task["id"])
        for run_id, cancel_evt in list(active_cancellations.items()):
            cancel_evt.set()
        for task_id in list(creative_runner.active_tasks.keys()):
            await creative_runner.cancel_task(task_id)

    # Determine whether to stop managed engines
    stop_managed = request.stop_managed_engines
    if stop_managed is None:
        stop_managed = launcher_config.stop_managed_engines_on_exit

    stopped_engines = []
    if stop_managed:
        if await run_blocking(supervisor.is_running):
            await _engine_service().stop(EngineType.COMFYUI)
            stopped_engines.append("managed_comfyui")
        if await run_blocking(webui_supervisor.is_running):
            await _engine_service().stop(EngineType.WEBUI)
            stopped_engines.append("managed_webui")

    # Schedule self-termination
    def _delayed_exit():
        logger.info("Berry AI Studio server exiting upon manager request.")
        os._exit(0)

    try:
        loop = asyncio.get_running_loop()
        loop.call_later(0.5, _delayed_exit)
    except Exception:
        pass

    return ShutdownResponse(
        status="shutting_down",
        message="Berry AI Studio shutdown initiated.",
        active_tasks_cancelled=active_count,
        managed_engines_stopped=stopped_engines,
    )


@app.get("/api/v1/tasks/active")
async def list_active_tasks() -> Dict[str, Any]:
    """List all currently executing generation and workflow tasks (R14)."""
    tasks = task_registry.list_active_tasks()
    return {"active_tasks_count": len(tasks), "tasks": tasks}


def _task_control() -> TaskControlService:
    return TaskControlService(creative_tasks, creative_runner, workflow_runs, task_registry, task_store, active_cancellations)


@app.post("/api/v1/tasks/{task_id}/cancel")
async def cancel_task_endpoint(task_id: str) -> Dict[str, Any]:
    try:
        return await _task_control().cancel(task_id)
    except LookupError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error


@app.get("/api/v1/tasks/history", response_model=List[TaskRecord])
async def generation_task_history(project_id: Optional[str] = None) -> List[TaskRecord]:
    """Return durable outcomes, effective parameters, provenance and recovery guidance."""
    return await task_store.list_tasks(project_id=project_id)


@app.post("/api/v1/workflow/cancel/{run_id}")
async def cancel_workflow_run(run_id: str) -> Dict[str, Any]:
    accepted = await _task_control().cancel_workflow(run_id)
    return {"run_id": run_id, "success": accepted, "status": "cancel-requested" if accepted else "not_found"}


# ---------------------------------------------------------------------------
# Engine & Supervisor Endpoints
# ---------------------------------------------------------------------------

@app.get("/api/v1/comfy/status")
async def comfy_status() -> dict[str, Any]:
    """Check connectivity and hardware stats of the local ComfyUI instance."""
    return await comfy_client.check_status()


@app.get("/api/v1/comfy/models")
async def comfy_models() -> dict[str, List[str]]:
    """Retrieve available checkpoints and LoRA models from ComfyUI."""
    return await comfy_client.get_models()


def _engine_service() -> EngineService:
    return EngineService(engine_manager, {EngineType.COMFYUI: supervisor, EngineType.WEBUI: webui_supervisor})


@app.get("/api/v1/runtime/status")
async def runtime_status() -> dict[str, Any]:
    """Check the status of the sandboxed ComfyUI runtime and process supervisor."""
    return await _engine_service().status(EngineType.COMFYUI)


@app.post("/api/v1/runtime/start", response_model=RuntimeStartResponse)
async def runtime_start() -> dict[str, Any]:
    """Launch the isolated ComfyUI subprocess via supervisor."""
    return await _engine_service().start(EngineType.COMFYUI)


@app.post("/api/v1/runtime/stop")
async def runtime_stop() -> dict[str, Any]:
    """Stop the isolated ComfyUI subprocess via supervisor."""
    return await _engine_service().stop(EngineType.COMFYUI)


@app.get("/api/v1/runtime/webui/status")
async def runtime_webui_status() -> dict[str, Any]:
    """Check the status of the sandboxed WebUI runtime and supervisor."""
    return await _engine_service().status(EngineType.WEBUI)


@app.post("/api/v1/runtime/webui/start", response_model=RuntimeStartResponse)
async def runtime_webui_start() -> dict[str, Any]:
    """Launch the isolated WebUI subprocess via supervisor."""
    return await _engine_service().start(EngineType.WEBUI)


@app.post("/api/v1/runtime/webui/stop")
async def runtime_webui_stop() -> dict[str, Any]:
    """Stop the isolated WebUI subprocess via supervisor."""
    return await _engine_service().stop(EngineType.WEBUI)


@app.get("/api/v1/runtime/{engine_type}/manifest", response_model=EngineInstallManifest)
async def get_engine_manifest(engine_type: EngineType) -> EngineInstallManifest:
    """Retrieve the installation manifest for an isolated engine."""
    return installer.read_manifest(engine_type)


@app.post("/api/v1/runtime/{engine_type}/install", response_model=EngineInstallManifest)
async def trigger_engine_install(engine_type: EngineType, request: Optional[EngineInstallRequest] = None) -> EngineInstallManifest:
    """Start or check isolated installation of an engine without host pollution."""
    if task_registry.maintenance_active:
        raise HTTPException(status_code=409, detail="Engine maintenance is in progress.")
    # Spawn in background task to avoid blocking HTTP call
    asyncio.create_task(installer.install_engine(engine_type, mirror_preset=request.mirror_preset if request else None))
    return installer.read_manifest(engine_type)


@app.post("/api/v1/runtime/{engine_type}/uninstall")
async def uninstall_engine(engine_type: EngineType) -> dict[str, Any]:
    target = supervisor if engine_type == EngineType.COMFYUI else webui_supervisor
    try:
        return await uninstall_managed(engine_type, target, installer)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error))
    except OSError as error:
        raise HTTPException(status_code=500, detail=f"Could not uninstall the managed engine: {error}")


@app.get("/api/v1/runtime/{engine_type}/update/manifest", response_model=EngineUpdateManifest)
async def get_engine_update_manifest(engine_type: EngineType) -> EngineUpdateManifest:
    """Retrieve the update manifest and rollback state for a managed engine."""
    return installer.read_update_manifest(engine_type)


@app.post("/api/v1/runtime/{engine_type}/update", response_model=EngineUpdateManifest)
async def trigger_engine_update(engine_type: EngineType) -> EngineUpdateManifest:
    """
    Safely update a managed engine with active job checking, exclusive lease, and rollback protection (L08, L12).
    """
    def _is_busy() -> bool:
        return (
            len(active_cancellations) > 0
            or len(creative_runner.active_tasks) > 0
            or task_registry.has_active_tasks()
        )

    return await installer.update_engine(engine_type, has_active_tasks_fn=_is_busy)


@app.get("/api/v1/updates/check")
async def check_all_updates() -> dict[str, Any]:
    """Check update availability for Berry AI Studio and managed engines separately (L08)."""
    comfy_manifest = installer.read_update_manifest(EngineType.COMFYUI)
    webui_manifest = installer.read_update_manifest(EngineType.WEBUI)

    return {
        "app": {
            "name": "Berry AI Studio",
            "current_version": "0.1.2",
            "latest_version": "0.1.2",
            "update_available": False,
            "release_notes_url": "https://github.com/BerryUIKI/AI-Studio/releases",
        },
        "engines": {
            "comfyui": {
                "installed": supervisor.is_installed(),
                "update_manifest": comfy_manifest,
            },
            "webui": {
                "installed": webui_supervisor.is_installed(),
                "update_manifest": webui_manifest,
            },
        },
    }


@app.post("/api/v1/updates/app")
async def trigger_app_update() -> dict[str, Any]:
    """
    Check and report or trigger Berry application updates (L08).
    Decoupled from inference engine updates.
    """
    repo_root = Path(__file__).resolve().parent.parent.parent
    is_git_repo = (repo_root / ".git").is_dir()

    if is_git_repo:
        try:
            proc = await asyncio.create_subprocess_exec(
                "git", "pull", "--ff-only",
                cwd=str(repo_root),
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, stderr = await proc.communicate()
            if proc.returncode == 0:
                return {
                    "mode": "git",
                    "status": "updated",
                    "message": "Application code updated successfully. Please restart Berry AI Studio.",
                    "details": stdout.decode().strip(),
                }
            else:
                return {
                    "mode": "git",
                    "status": "failed",
                    "message": f"Git update failed: {stderr.decode().strip()}",
                }
        except Exception as e:
            return {"mode": "git", "status": "error", "message": str(e)}
    else:
        return {
            "mode": "packaged",
            "status": "guidance",
            "message": "In packaged Windows release mode, download the latest package to update.",
            "download_url": "https://github.com/BerryUIKI/AI-Studio/releases",
            "notes": "User projects, credentials, and models in %LOCALAPPDATA% are strictly preserved during updates.",
        }




# ---------------------------------------------------------------------------
# Hardware & Engine Management Endpoints (M2)
# ---------------------------------------------------------------------------

@app.get("/api/v1/hardware/readiness", response_model=HardwareReadiness)
async def get_hardware_readiness() -> HardwareReadiness:
    """Diagnose GPU VRAM, drivers, and filesystem storage readiness for local inference."""
    return await check_hardware_readiness()


@app.get("/api/v1/hardware/gpu-stats", response_model=GpuStatsResponse)
async def get_hardware_gpu_stats() -> GpuStatsResponse:
    """Retrieve real-time GPU utilization, VRAM usage, and active compute processes (LH-M4)."""
    return await gpu_stats_snapshot.get()


@app.get("/api/v1/engines", response_model=List[EngineConnection])
async def list_engines() -> List[EngineConnection]:
    """List all available managed and external engine connections."""
    return engine_manager.list_engines()


@app.get("/api/v1/engines/instances", response_model=EngineInstancesResponse)
async def list_engine_instances() -> EngineInstancesResponse:
    """Return a unified catalog of all workspaces and engine instances for the Launcher Hub."""
    instances = await _engine_service().instances()
    return EngineInstancesResponse(instances=instances)


@app.get("/api/v1/engines/detect", response_model=EngineDetectResponse)
async def detect_local_engines(paths: Optional[str] = None) -> EngineDetectResponse:
    """Scan candidate directories for existing ComfyUI or SD WebUI installations."""
    detected = await _engine_service().detect(paths)
    return EngineDetectResponse(detected=detected)


@app.post("/api/v1/engines/bind", response_model=EngineConnection, status_code=201)
async def bind_external_engine(request: EngineBindRequest) -> EngineConnection:
    """Bind an external engine directory into the catalog without process mutation."""
    try:
        return await run_blocking(engine_manager.bind_external_engine,
            engine_type_str=request.engine_type,
            name=request.name,
            path_str=request.path,
            port=request.port,
            extra_args=request.extra_args,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.delete("/api/v1/engines/unbind/{instance_id}")
async def unbind_external_engine(instance_id: str) -> dict[str, Any]:
    """Unbind an external engine from the catalog. Non-destructive: preserves all files."""
    success = await run_blocking(engine_manager.unbind_external_engine, instance_id)
    if not success:
        raise HTTPException(status_code=404, detail=f"Engine instance '{instance_id}' not found")
    return {"success": True, "message": f"Engine instance '{instance_id}' unbound successfully"}


@app.get("/api/v1/engines/{instance_id}/config", response_model=EngineConfig)
async def get_engine_config(instance_id: str) -> EngineConfig:
    """Retrieve persistent configuration (port, extra CLI arguments) for an engine instance."""
    try:
        return engine_manager.get_engine_config(instance_id)
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/v1/engines/{instance_id}/open-directory")
async def open_engine_directory(instance_id: str) -> dict[str, str]:
    try:
        directory = await run_blocking(engine_manager.get_install_directory, instance_id)
        await run_blocking(open_directory, directory)
    except (KeyError, FileNotFoundError) as error:
        raise HTTPException(status_code=404, detail=str(error))
    except Exception as error:
        raise HTTPException(status_code=500, detail=f"Could not open the installation directory: {error}")
    return {"status": "opened", "path": str(directory)}


@app.post("/api/v1/engines/{instance_id}/config", response_model=EngineConfigResponse)
@app.put("/api/v1/engines/{instance_id}/config", response_model=EngineConfigResponse)
async def update_engine_config(instance_id: str, request: EngineConfigUpdateRequest) -> EngineConfigResponse:
    """
    Persist engine configuration (port, launch arguments).
    Applies immediately to connection routing, updates supervisor launch settings,
    and indicates whether a running engine requires a restart.
    """
    try:
        cfg, requires_restart = await _engine_service().save_config(instance_id, request)
        msg = "Configuration saved successfully."
        if requires_restart:
            msg = "Configuration saved. Engine restart is required for changes to take effect."
        return EngineConfigResponse(
            success=True,
            instance_id=cfg.instance_id,
            port=cfg.port,
            extra_args=cfg.extra_args,
            requires_restart=requires_restart,
            message=msg,
        )
    except KeyError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        logger.error(f"Failed to save engine configuration: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to persist engine configuration: {e}")


@app.get("/api/v1/runtime/{instance_id}/logs", response_model=EngineLogResponse)
async def get_engine_logs(instance_id: str, lines: int = 100) -> EngineLogResponse:
    """Fetch recent diagnostic logs for an engine instance."""
    logs = await run_blocking(engine_manager.get_logs, instance_id, min(max(lines, 0), 1000))
    return EngineLogResponse(instance_id=instance_id, total_lines=len(logs), logs=logs)


@app.get("/api/v1/installer/mirrors", response_model=MirrorConfigResponse)
async def get_installer_mirrors() -> MirrorConfigResponse:
    """Get active network download mirror configuration and available presets."""
    cfg = mirror_manager.get_config()
    return MirrorConfigResponse.model_validate(cfg)


@app.put("/api/v1/installer/mirrors", response_model=MirrorConfigResponse)
async def update_installer_mirrors(request: UpdateMirrorConfigRequest) -> MirrorConfigResponse:
    """Update active mirror preset or custom mirror URLs."""
    cfg = await run_blocking(mirror_manager.update_config,
        active_preset=request.active_preset,
        custom_git_mirror=request.custom_git_mirror,
        custom_pypi_mirror=request.custom_pypi_mirror,
        custom_hf_mirror=request.custom_hf_mirror,
    )
    return MirrorConfigResponse.model_validate(cfg)




@app.post("/api/v1/engines/connect", response_model=EngineConnection)
async def connect_external_engine(request: EngineConnectRequest) -> EngineConnection:
    """Connect to a running user engine without process ownership."""
    return await engine_manager.connect_external_engine(
        engine_type=request.engine_type,
        endpoint_url=request.endpoint_url,
        name=request.name,
    )


@app.post("/api/v1/engines/{engine_id}/test", response_model=EngineConnection)
async def test_engine(engine_id: str) -> EngineConnection:
    """Test connectivity and readiness of a registered engine."""
    conn = await engine_manager.test_connection_by_id(engine_id)
    if not conn:
        raise HTTPException(status_code=404, detail=f"Engine '{engine_id}' not found")
    return conn


# ---------------------------------------------------------------------------
# Model Catalog & Roots Endpoints (M2)
# ---------------------------------------------------------------------------

@app.get("/api/v1/models", response_model=List[ModelRecord])
async def list_models() -> List[ModelRecord]:
    """List all models currently discovered across registered roots."""
    return await model_store.scan_all_roots_async()


@app.post("/api/v1/models/scan", response_model=List[ModelRecord])
async def trigger_model_scan() -> List[ModelRecord]:
    """Force re-scan of all model root directories."""
    return await model_store.scan_all_roots_async()


@app.get("/api/v1/models/roots", response_model=List[ModelRoot])
async def list_model_roots() -> List[ModelRoot]:
    """List all configured model root directories."""
    return await run_blocking(model_store.list_roots)


class AddModelRootRequest(BaseModel):
    path: str
    label: str
    engine_type: Optional[str] = None


@app.post("/api/v1/models/roots", response_model=ModelRoot)
async def add_model_root(req: AddModelRootRequest) -> ModelRoot:
    """Register a new user-specified directory for model discovery."""
    normalized_path = os.path.normcase(str(Path(req.path).resolve()))
    root_id = f"root_{hashlib.sha256(normalized_path.encode()).hexdigest()[:16]}"
    return await run_blocking(model_store.add_root, root_id, req.path, req.label, req.engine_type)


@app.post("/api/v1/models/rescan", response_model=List[ModelRecord])
async def trigger_model_rescan() -> List[ModelRecord]:
    """Force re-scan of all model root directories."""
    return await model_store.scan_all_roots_async(force=True)


@app.delete("/api/v1/models/roots/{root_id}")
async def remove_model_root(root_id: str) -> dict[str, Any]:
    """Remove a configured model root directory without deleting files (L10)."""
    removed = await run_blocking(model_store.remove_root, root_id)
    if not removed:
        raise HTTPException(status_code=404, detail=f"Model root '{root_id}' not found")
    return {"status": "removed", "root_id": root_id}


# ---------------------------------------------------------------------------
# Model Hub & Hardware Evaluation Endpoints (MH-M2)
# ---------------------------------------------------------------------------

@app.get("/api/v1/models/hub/catalog", response_model=HubCatalogResponse)
async def list_model_hub_catalog(
    category: Optional[str] = None,
    architecture: Optional[str] = None,
    query: Optional[str] = None,
) -> HubCatalogResponse:
    """Retrieve curated model hub catalog with optional filtering (MH-M2)."""
    models = HubCatalog.list_models(category=category, architecture=architecture, query=query)
    models = reconcile_hub_inventory(models, await model_store.scan_all_roots_async())
    return HubCatalogResponse(total=len(models), models=models)


@app.post("/api/v1/models/hub/evaluate", response_model=HardwareEvaluationResponse)
async def evaluate_models_hardware(req: HardwareEvaluationRequest) -> HardwareEvaluationResponse:
    """Evaluate 4-tier hardware compatibility for requested or all catalog models (MH-M2)."""
    if req.model_ids:
        models = [HubCatalog.get_model(mid) for mid in req.model_ids]
        filtered_models = [m for m in models if m is not None]
    else:
        filtered_models = HubCatalog.list_models()
    return await run_blocking(evaluate_hardware, filtered_models)


@app.post("/api/v1/models/hub/download", response_model=DownloadTaskInfo, status_code=202)
async def start_model_download(req: StartDownloadRequest) -> DownloadTaskInfo:
    """Initiate resumable background download with mirror acceleration (MH-M4)."""
    try:
        return model_downloader.start_download(
            model_id=req.model_id,
            target_engine=req.target_engine,
            mirror_preset=req.mirror_preset,
        )
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))


@app.get("/api/v1/models/hub/tasks", response_model=DownloadTasksResponse)
async def list_download_tasks() -> DownloadTasksResponse:
    """List active and completed model download tasks with transfer speed and ETA (MH-M4)."""
    tasks = model_downloader.list_tasks()
    return DownloadTasksResponse(tasks=tasks)


@app.post("/api/v1/models/hub/tasks/{task_id}/pause")
async def pause_download_task(task_id: str) -> dict[str, Any]:
    """Pause an active downloading task (MH-M4)."""
    success = model_downloader.pause_task(task_id)
    if not success:
        raise HTTPException(status_code=404, detail=f"Task '{task_id}' not found or cannot be paused")
    return {"status": "paused", "task_id": task_id}


@app.post("/api/v1/models/hub/tasks/{task_id}/resume")
async def resume_download_task(task_id: str) -> dict[str, Any]:
    """Resume a paused download task (MH-M4)."""
    success = model_downloader.resume_task(task_id)
    if not success:
        raise HTTPException(status_code=404, detail=f"Task '{task_id}' not found or cannot be resumed")
    return {"status": "resumed", "task_id": task_id}


@app.delete("/api/v1/models/hub/tasks/{task_id}")
async def cancel_download_task(task_id: str) -> dict[str, Any]:
    """Remove download history and incomplete bytes, preserving installed models."""
    try:
        success = await model_downloader.cancel_task(task_id)
    except OSError:
        raise HTTPException(status_code=409, detail="Could not remove partial download; check file permissions and retry.") from None
    if not success:
        raise HTTPException(status_code=404, detail=f"Task '{task_id}' not found")
    return {"status": "cancelled", "task_id": task_id}


# ---------------------------------------------------------------------------
# Creative Primary Canvas Endpoints (M3)
# ---------------------------------------------------------------------------

app.include_router(create_creative_router(lambda: CreationServices(task_store, creative_tasks, creative_runner)))


@app.post("/api/v1/creative/upload", response_model=AssetRecord)
async def upload_creative_asset(file: UploadFile = File(...), project_id: Optional[str] = Form(default=None)) -> AssetRecord:
    return await AssetService(asset_store).upload(await file.read(), file.filename, project_id=project_id)


class AssetUploadBase64Request(BaseModel):
    filename: str
    content_base64: str
    media_type: str = "image"
    project_id: Optional[str] = None


@app.post("/api/v1/creative/upload-base64", response_model=AssetRecord)
async def upload_creative_asset_base64(req: AssetUploadBase64Request) -> AssetRecord:
    try:
        return await AssetService(asset_store).upload_base64(req.content_base64, req.filename, project_id=req.project_id)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


agent_service = AgentService(
    model_catalog=model_store,
    credential_manager=credentials_manager,
    creative_runner=creative_runner,
)


@app.get("/api/v1/agent/conversation")
async def latest_agent_conversation(project_id: str | None = None) -> dict[str, object] | None:
    return await agent_service.history_store.latest(project_id)


@app.post("/api/v1/agent/chat", response_model=AgentChatResponse)
async def agent_chat_endpoint(req: AgentChatRequest) -> AgentChatResponse:
    """Conversational Agent chat endpoint: processes natural language intent and formulates a transparent action plan (M9)."""
    try:
        return await agent_service.process_chat(req)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


@app.post("/api/v1/agent/execute", response_model=List[CreativeActionResult])
async def agent_execute_proposal_endpoint(req: AgentExecuteProposalRequest) -> List[CreativeActionResult]:
    """Execute an approved Agent proposal under strict human-in-the-loop confirmation (M9)."""
    try:
        return await agent_service.execute_proposal(req.proposal, project_id=req.project_id)
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


workflow_validator = WorkflowValidator(model_catalog=model_store)
workflow_repairer = WorkflowRepairer(model_catalog=model_store)


@app.get("/api/v1/workflow/bounded")
async def list_bounded_workflows() -> List[Dict[str, Any]]:
    """Return the registry of bounded supported ComfyUI workflows (M10)."""
    return WorkflowCatalog.list_workflows()


@app.post("/api/v1/workflow/validate", response_model=WorkflowValidationReport)
async def validate_comfy_workflow(workflow: Dict[str, Any]) -> WorkflowValidationReport:
    """Validate a ComfyUI prompt workflow DAG, verifying port types, required slots, and model dependencies (M10)."""
    return workflow_validator.validate(workflow)


@app.post("/api/v1/workflow/repair", response_model=WorkflowRepairResult)
async def repair_comfy_workflow(workflow: Dict[str, Any]) -> WorkflowRepairResult:
    """Repair broken links, missing slots, and missing checkpoints in a ComfyUI workflow DAG (M10)."""
    return workflow_repairer.repair(workflow)






# ---------------------------------------------------------------------------
# Cloud Providers & BYOK Credentials Endpoints (M4)
# ---------------------------------------------------------------------------

@app.get("/api/v1/cloud/providers", response_model=List[CloudProviderInfo])
async def list_cloud_providers() -> List[CloudProviderInfo]:
    """List available BYOK cloud providers with redacted secrets and capabilities."""
    return await run_blocking(credentials_manager.list_providers)


@app.post("/api/v1/cloud/credentials", response_model=CloudProviderInfo)
async def set_cloud_credential(req: SetCredentialRequest) -> CloudProviderInfo:
    """Store or update a BYOK cloud API key locally without exposure."""
    providers = await run_blocking(credentials_manager.list_providers)
    if not any(provider.id == req.provider_id for provider in providers):
        raise HTTPException(status_code=404, detail="Provider not found")
    try:
        await run_blocking(credentials_manager.set_key, req.provider_id, req.api_key)
    except Exception as e:
        logger.error(f"Failed to persist credential: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to persist credentials: {e}")
    providers = credentials_manager.list_providers()
    target = next((p for p in providers if p.id == req.provider_id), None)
    if not target:
        raise HTTPException(status_code=404, detail="Provider not found")
    return target


@app.post("/api/v1/cloud/credentials/test", response_model=TestKeyResult)
async def test_cloud_credential(req: TestKeyRequest) -> TestKeyResult:
    """Validate a BYOK API key against the external provider endpoint."""
    return await credentials_manager.test_key(req.provider_id, req.api_key)


@app.delete("/api/v1/cloud/credentials/{provider_id}")
async def delete_cloud_credential(provider_id: str) -> dict[str, bool]:
    """Delete a stored BYOK API key."""
    try:
        validated = SetCredentialRequest(provider_id=provider_id, api_key="")
        await run_blocking(credentials_manager.delete_key, validated.provider_id)
    except Exception as e:
        logger.error(f"Failed to delete credential: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to update stored credentials: {e}")
    return {"success": True}


app.include_router(custom_providers_router)


# ---------------------------------------------------------------------------
# LLM Provider & Agent Base Endpoints (Local llama.cpp / OpenAI / SiliconFlow)
# ---------------------------------------------------------------------------

@app.get("/api/v1/agent/llm/config", response_model=LLMConfig)
async def get_agent_llm_config() -> LLMConfig:
    """Get active LLM provider configuration for the Agent base (llama-server / SiliconFlow / OpenAI)."""
    cfg = credentials_manager.get_llm_config()
    redacted_api_key = redact_key(cfg.api_key) if cfg.api_key else ""
    return LLMConfig(
        provider=cfg.provider,
        model=cfg.model,
        base_url=cfg.base_url,
        api_key=redacted_api_key,
        temperature=cfg.temperature,
        enabled=cfg.enabled,
    )


@app.post("/api/v1/agent/llm/config", response_model=LLMConfig)
async def set_agent_llm_config(req: SetLLMConfigRequest) -> LLMConfig:
    """Save or update LLM provider configuration."""
    existing = credentials_manager.get_llm_config()
    effective_api_key = req.api_key
    if not effective_api_key or "..." in effective_api_key or effective_api_key == "****":
        effective_api_key = existing.api_key

    cfg = LLMConfig(
        provider=req.provider,
        model=req.model,
        base_url=req.base_url,
        api_key=effective_api_key,
        temperature=req.temperature,
        enabled=req.enabled,
    )
    try:
        credentials_manager.set_llm_config(cfg)
    except Exception as e:
        logger.error(f"Failed to persist LLM config: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to persist LLM configuration: {e}")

    return LLMConfig(
        provider=cfg.provider,
        model=cfg.model,
        base_url=cfg.base_url,
        api_key=redact_key(cfg.api_key) if cfg.api_key else "",
        temperature=cfg.temperature,
        enabled=cfg.enabled,
    )


@app.post("/api/v1/agent/llm/test", response_model=TestKeyResult)
async def test_agent_llm_endpoint(config: Optional[LLMConfig] = None) -> TestKeyResult:
    """Test connectivity to configured LLM endpoint (llama-server local / remote API)."""
    return await credentials_manager.test_llm_connection(config)


# ---------------------------------------------------------------------------
# Embedded llama-server (llama.cpp) Runtime & Model Endpoints
# ---------------------------------------------------------------------------

@app.get("/api/v1/llama-server/status", response_model=LlamaServerRuntimeStatus)
async def get_llama_server_runtime_status() -> LlamaServerRuntimeStatus:
    """Get active status of the embedded llama-server runtime."""
    return await llama_server_supervisor.get_status()


class LlamaServerStartRequest(BaseModel):
    model_name: Optional[str] = None
    vram_gpu_layers: int = 99


@app.post("/api/v1/llama-server/start")
async def start_llama_server_runtime(req: Optional[LlamaServerStartRequest] = None) -> Dict[str, Any]:
    """Start embedded llama-server process with selected GGUF model."""
    try:
        model_name = req.model_name if req else None
        gpu_layers = req.vram_gpu_layers if req else 99
        result = await mutate_process("llama", llama_server_supervisor.start, model_name, vram_gpu_layers=gpu_layers)
        if not isinstance(result, dict):
            raise HTTPException(status_code=500, detail="Invalid response from llama-server supervisor")
        return result
    except Exception as e:
        logger.error(f"Failed to start llama-server: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to start llama-server: {str(e)}")


@app.post("/api/v1/llama-server/stop")
async def stop_llama_server_runtime() -> Dict[str, Any]:
    """Stop embedded llama-server process."""
    try:
        result = await mutate_process("llama", llama_server_supervisor.stop)
        if not isinstance(result, dict):
            raise HTTPException(status_code=500, detail="Invalid response from llama-server supervisor")
        return result
    except Exception as e:
        logger.error(f"Failed to stop llama-server: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to stop llama-server: {str(e)}")


@app.post("/api/v1/llama-server/install")
async def install_llama_server_runtime() -> Dict[str, Any]:
    """Provision or download pre-compiled standalone llama-server binary."""
    return await llama_server_supervisor.install()


@app.get("/api/v1/llama-server/models", response_model=List[LlamaModelInfo])
async def list_llama_server_models() -> List[LlamaModelInfo]:
    """List local .gguf models available in engine/models/llm and shared canvas models."""
    return llama_server_supervisor.list_local_models()


@app.get("/api/v1/nodes", response_model=List[NodeDefinition])
async def list_nodes() -> List[NodeDefinition]:
    """Retrieve all registered node specifications."""
    return registry.list_all()


# ---------------------------------------------------------------------------
# Project & Asset REST Endpoints (M1 Persistence)
# ---------------------------------------------------------------------------

@app.get("/api/v1/projects", response_model=List[Project])
async def list_projects() -> List[Project]:
    return await project_store.list_projects()


@app.post("/api/v1/projects", response_model=Project)
async def create_project(data: ProjectCreate) -> Project:
    return await project_store.create_project(data)


@app.get("/api/v1/projects/{project_id}", response_model=Project)
async def get_project(project_id: str) -> Project:
    proj = await project_store.get_project(project_id)
    if not proj:
        raise HTTPException(status_code=404, detail="Project not found")
    return proj


@app.put("/api/v1/projects/{project_id}", response_model=Project)
async def update_project(project_id: str, data: ProjectUpdate) -> Project:
    try:
        proj = await project_store.update_project(project_id, data)
    except ProjectConflictError as exc:
        raise HTTPException(status_code=409, detail="Project changed in another editor") from exc
    if not proj:
        raise HTTPException(status_code=404, detail="Project not found")
    return proj


@app.delete("/api/v1/projects/{project_id}")
async def delete_project(project_id: str) -> dict[str, bool]:
    success = await project_store.delete_project(project_id)
    if not success:
        raise HTTPException(status_code=404, detail="Project not found")
    return {"success": True}


@app.get("/api/v1/assets", response_model=List[AssetRecord])
async def list_assets(project_id: Optional[str] = None) -> List[AssetRecord]:
    return await asset_store.list_assets(project_id=project_id)


@app.get("/api/v1/assets/{asset_id}", response_model=AssetRecord)
async def get_asset(asset_id: str) -> AssetRecord:
    try:
        return await AssetService(asset_store).get(asset_id)
    except LookupError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error


@app.get("/api/v1/assets/{asset_id}/content")
async def get_asset_content(asset_id: str) -> FileResponse:
    try:
        content = await AssetService(asset_store).content(asset_id)
    except LookupError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    return FileResponse(content.path, media_type=content.mime_type, filename=content.filename,
                        content_disposition_type=content.disposition, headers=MEDIA_SECURITY_HEADERS)




# ---------------------------------------------------------------------------
# Workflow Planning & Execution
# ---------------------------------------------------------------------------

def _workflow_service() -> WorkflowExecutionService:
    return WorkflowExecutionService(NODE_RUNNERS, cache_store, task_registry, active_cancellations, run_input_text_node)


@app.post("/api/v1/workflow/plan", response_model=ExecutionPlan)
async def generate_plan(graph: WorkflowGraph, target_node: str | None = None) -> ExecutionPlan:
    try:
        return await _workflow_service().plan(graph, target_node)
    except WorkflowPlanError as error:
        raise HTTPException(status_code=error.status_code, detail=str(error)) from error


@app.post("/api/v1/workflow/submit")
async def submit_workflow(request: WorkflowRunRequest) -> dict[str, str]:
    """Admit an immutable run once; subscribers never resubmit inference."""
    try:
        run_id = await workflow_runs.submit(request, _execute_workflow_request)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error))
    return {"run_id": run_id, "status": "accepted"}


@app.websocket("/ws/workflow/run")
async def websocket_run_workflow(websocket: WebSocket) -> None:
    origin = websocket.headers.get("origin")
    if origin and not session_manager.is_origin_allowed(origin):
        logger.warning(f"Rejecting WebSocket handshake from unauthorized origin: {origin}")
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return

    token = websocket.query_params.get("token") or websocket.headers.get("x-session-token")
    if not token or not session_manager.is_valid_token(token):
        logger.warning("Rejecting WebSocket handshake without a valid session token")
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return

    await websocket.accept()
    run_id = None
    try:
        parsed = json.loads(await websocket.receive_text())
        after_sequence = 0
        if parsed.get("type") == "SUBSCRIBE":
            subscription = WorkflowSubscription.model_validate(parsed)
            run_id = subscription.run_id
            after_sequence = subscription.after_sequence
        else:
            request = WorkflowRunRequest.model_validate(parsed if "graph" in parsed else {"graph": parsed})
            run_id = await workflow_runs.submit(request, _execute_workflow_request)
        async for event in workflow_runs.subscribe(run_id, after_sequence):
            await websocket.send_json(event)
    except WebSocketDisconnect:
        logger.info("Workflow subscriber disconnected; execution continues independently")
    except (ValueError, LookupError) as error:
        await websocket.send_json({"type": "ERROR", "message": str(error), "run_id": run_id})
    finally:
        try:
            await websocket.close()
        except RuntimeError:
            pass


async def _execute_workflow_request(request: WorkflowRunRequest, websocket: WorkflowEventSink) -> None:
    await _workflow_service().execute(request, websocket)


# ---------------------------------------------------------------------------
# Static Frontend Single-App Serving (Production/Release Mode)
# ---------------------------------------------------------------------------

frontend_dist = Path(__file__).resolve().parent.parent.parent / "frontend" / "dist"


def render_session_bootstrapped_index(dist_dir: Path) -> HTMLResponse:
    """Serve index.html with the per-launch token injected for same-origin pages.

    Only callers that received this page from the backend itself can read the
    token; an attacker who can read it could already run script on the page,
    so this grants no new capability while keeping the token out of JSON APIs.
    """
    html = (dist_dir / "index.html").read_text(encoding="utf-8")
    injection = (
        "<script>window.__BERRY_SESSION__="
        f"\"{session_manager.get_token()}\";</script>"
    )
    if "</head>" in html:
        html = html.replace("</head>", f"{injection}</head>", 1)
    else:
        html = injection + html
    return HTMLResponse(content=html)


if frontend_dist.is_dir() and (frontend_dist / "index.html").is_file():
    from fastapi.staticfiles import StaticFiles

    @app.get("/", response_class=HTMLResponse, include_in_schema=False)
    async def session_bootstrapped_index() -> HTMLResponse:
        return render_session_bootstrapped_index(frontend_dist)

    app.mount("/", StaticFiles(directory=str(frontend_dist), html=True), name="frontend")
else:
    @app.get("/", response_class=HTMLResponse)
    async def missing_frontend_page():
        """Visible packaging error when frontend dist is missing (L02)."""
        return HTMLResponse(
            content="""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Berry AI Studio - Packaging Error</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 32px; max-width: 600px; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.5); }
    h1 { color: #f43f5e; margin-top: 0; font-size: 22px; display: flex; align-items: center; gap: 8px; }
    p { color: #cbd5e1; line-height: 1.6; }
    code { background: #0f172a; color: #38bdf8; padding: 3px 6px; border-radius: 4px; font-family: monospace; }
    .badge { display: inline-block; background: #ef4444; color: white; padding: 4px 10px; border-radius: 9999px; font-size: 12px; font-weight: 600; margin-bottom: 12px; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">L02 Diagnostic</span>
    <h1>⚠️ Packaging Error: Frontend Build Missing</h1>
    <p>Berry AI Studio backend is running and healthy, but the frontend distribution assets (<code>frontend/dist/index.html</code>) are missing.</p>
    <p><strong>For Developers:</strong> Run the frontend build command before launching:</p>
    <p><code>cd frontend &amp;&amp; pnpm build</code></p>
    <p><strong>Status:</strong> Backend core, REST APIs, and background engine supervisors remain accessible at <code>/health</code> and <code>/api/v1/manager/status</code>.</p>
  </div>
</body>
</html>""",
            status_code=200,
        )

