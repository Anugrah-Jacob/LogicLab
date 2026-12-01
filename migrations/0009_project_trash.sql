ALTER TABLE projects ADD COLUMN deleted_at INTEGER;

CREATE INDEX IF NOT EXISTS projects_uid_deleted ON projects (uid, deleted_at);
