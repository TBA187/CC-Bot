CREATE TABLE IF NOT EXISTS cc_invite_tracking (
    guild_id VARCHAR(32) NOT NULL,
    state_json JSON NOT NULL,
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    PRIMARY KEY (guild_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS cc_invite_joins (
    guild_id VARCHAR(32) NOT NULL,
    join_id VARCHAR(64) NOT NULL,
    member_id VARCHAR(32) NOT NULL,
    inviter_id VARCHAR(32) NULL,
    invite_code VARCHAR(255) NULL,
    attribution VARCHAR(32) NOT NULL,
    joined_at DATETIME(6) NOT NULL,
    left_at DATETIME(6) NULL,
    risk_score SMALLINT UNSIGNED NOT NULL DEFAULT 0,
    record_json JSON NOT NULL,
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    PRIMARY KEY (guild_id, join_id),
    KEY idx_invite_joins_member (guild_id, member_id, joined_at),
    KEY idx_invite_joins_inviter (guild_id, inviter_id, joined_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
