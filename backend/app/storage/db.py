"""SQLite database connection and schema management."""

import asyncio
import os
import sys
from pathlib import Path
from typing import Optional
import aiosqlite


def get_default_data_dir() -> Path:
    """Return root application data directory for database and managed assets."""
    custom_dir = os.environ.get("BERRY_DATA_DIR") or os.environ.get("AI_WORKFLOW_DATA_DIR")
    if custom_dir:
        return Path(custom_dir).resolve()

    if sys.platform == "win32":
        local_app_data = os.environ.get("LOCALAPPDATA", str(Path.home() / "AppData" / "Local"))
        return Path(local_app_data) / "BerryAIStudio"

    return Path.home() / ".berry-ai"


class DatabaseManager:
    """Manages SQLite connection lifecycle and schema migrations."""

    def __init__(self, db_path: Optional[str | Path] = None) -> None:
        self.db_path = db_path
        self._conn: Optional[aiosqlite.Connection] = None
        self._initialization_lock = asyncio.Lock()

    def get_effective_db_path(self) -> Path | str:
        if self.db_path:
            return self.db_path
        data_dir = get_default_data_dir()
        data_dir.mkdir(parents=True, exist_ok=True)
        return data_dir / "berry.db"

    async def get_connection(self) -> aiosqlite.Connection:
        if self._conn is not None:
            return self._conn
        async with self._initialization_lock:
            if self._conn is not None:
                return self._conn
            path = self.get_effective_db_path()
            if isinstance(path, Path):
                path.parent.mkdir(parents=True, exist_ok=True)
                path_str = str(path)
            else:
                path_str = str(path)
            connection = await aiosqlite.connect(path_str)
            connection.row_factory = aiosqlite.Row
            try:
                await self._init_schema(connection)
            except BaseException:
                await connection.close()
                raise
            self._conn = connection
            return connection

    async def close(self) -> None:
        if self._conn is not None:
            await self._conn.close()
            self._conn = None

    async def _init_schema(self, conn: aiosqlite.Connection) -> None:
        """Create versioned tables if not existing."""
        await conn.execute("PRAGMA journal_mode=WAL;")
        await conn.execute("PRAGMA foreign_keys=ON;")

        await conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                version INTEGER DEFAULT 1,
                canvas_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS assets (
                id TEXT PRIMARY KEY,
                project_id TEXT,
                filename TEXT NOT NULL,
                file_path TEXT NOT NULL,
                media_type TEXT NOT NULL,
                content_hash TEXT NOT NULL,
                byte_size INTEGER DEFAULT 0,
                width INTEGER,
                height INTEGER,
                created_at TEXT NOT NULL,
                FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
            );

            CREATE INDEX IF NOT EXISTS idx_assets_hash ON assets(content_hash);
            CREATE INDEX IF NOT EXISTS idx_assets_project ON assets(project_id);

            CREATE TABLE IF NOT EXISTS runs (
                id TEXT PRIMARY KEY,
                project_id TEXT,
                target_node_id TEXT,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL,
                finished_at TEXT
            );

            CREATE TABLE IF NOT EXISTS tasks (
                id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL,
                node_id TEXT NOT NULL,
                node_type TEXT NOT NULL,
                status TEXT NOT NULL,
                params_json TEXT,
                inputs_json TEXT,
                outputs_json TEXT,
                error_msg TEXT,
                created_at TEXT NOT NULL,
                finished_at TEXT,
                FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks(run_id);

            CREATE TABLE IF NOT EXISTS task_events (
                task_id TEXT NOT NULL,
                sequence INTEGER NOT NULL,
                event_json TEXT NOT NULL,
                PRIMARY KEY (task_id, sequence),
                FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS workflow_events (
                run_id TEXT NOT NULL,
                sequence INTEGER NOT NULL,
                event_json TEXT NOT NULL,
                PRIMARY KEY (run_id, sequence),
                FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS cache_entries (
                node_hash TEXT PRIMARY KEY,
                output_json TEXT NOT NULL,
                asset_ids_json TEXT,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS agent_conversations (
                id TEXT PRIMARY KEY,
                project_id TEXT,
                messages_json TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_agent_conversations_project
                ON agent_conversations(project_id, updated_at);
            """
        )
        # Migrate existing schema if needed
        for table, column in (("runs", "request_json"), ("tasks", "metadata_json"), ("assets", "media_json")):
            async with conn.execute(f"PRAGMA table_info({table});") as cursor:
                columns = [row["name"] for row in await cursor.fetchall()]
            if column not in columns:
                await conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} TEXT;")
        async with conn.execute("PRAGMA table_info(projects);") as cursor:
            cols = [row["name"] for row in await cursor.fetchall()]
            if "revision" not in cols:
                await conn.execute("ALTER TABLE projects ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;")
            if "version" not in cols:
                await conn.execute("ALTER TABLE projects ADD COLUMN version INTEGER DEFAULT 1;")

        await conn.execute("PRAGMA user_version = 5;")
        await conn.commit()


# Global database manager instance
db_manager = DatabaseManager()
