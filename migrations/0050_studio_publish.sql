ALTER TABLE studio_videos ADD COLUMN video_key TEXT;
ALTER TABLE studio_videos ADD COLUMN video_size INTEGER;
ALTER TABLE studio_videos ADD COLUMN video_type TEXT;
ALTER TABLE studio_videos ADD COLUMN upload_key TEXT;
ALTER TABLE studio_videos ADD COLUMN upload_id TEXT;
ALTER TABLE studio_videos ADD COLUMN thumb_key TEXT;

CREATE TABLE IF NOT EXISTS studio_channels (
    workspace_id TEXT NOT NULL,
    platform TEXT NOT NULL,
    channel_id TEXT,
    channel_title TEXT,
    refresh_token TEXT,
    connected_by TEXT,
    connected_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, platform)
);

CREATE TABLE IF NOT EXISTS studio_oauth_states (
    state TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_publications (
    id TEXT PRIMARY KEY,
    video_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    platform TEXT NOT NULL CHECK (platform IN ('youtube', 'instagram')),
    scheduled_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'scheduled',
    title TEXT,
    description TEXT,
    external_id TEXT,
    external_url TEXT,
    container_id TEXT,
    error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_pub_status ON studio_publications(status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_studio_pub_video ON studio_publications(video_id);
