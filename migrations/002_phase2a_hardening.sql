-- =============================================================
-- Migration 002: Phase 2A Hardening
-- Fixes: D1, D3, D4, S3, S7, S8
-- =============================================================

-- D4: DB-level shift-overlap enforcement via normalized sub-slots.
-- A 'full' booking inserts BOTH 'first_half' and 'second_half' rows.
-- UNIQUE (seat_id, allocation_date, sub_slot) makes overlap impossible.
CREATE TABLE IF NOT EXISTS `seat_slot_allocations` (
  `id`              INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `seat_id`         INT UNSIGNED NOT NULL,
  `subscription_id` INT UNSIGNED NOT NULL,
  `allocation_date` DATE         NOT NULL,
  `sub_slot`        ENUM('first_half', 'second_half') NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_seat_date_subslot` (`seat_id`, `allocation_date`, `sub_slot`),
  KEY `idx_ssa_subscription` (`subscription_id`, `allocation_date`),
  CONSTRAINT `fk_ssa_seat` FOREIGN KEY (`seat_id`) REFERENCES `seats`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_ssa_subscription` FOREIGN KEY (`subscription_id`) REFERENCES `subscriptions`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Backfill existing allocations into seat_slot_allocations (idempotent)
INSERT IGNORE INTO `seat_slot_allocations` (`seat_id`, `subscription_id`, `allocation_date`, `sub_slot`)
SELECT `seat_id`, `subscription_id`, `allocation_date`, 'first_half'
FROM `seat_allocations`
WHERE `shift` IN ('full', 'first_half');

INSERT IGNORE INTO `seat_slot_allocations` (`seat_id`, `subscription_id`, `allocation_date`, `sub_slot`)
SELECT `seat_id`, `subscription_id`, `allocation_date`, 'second_half'
FROM `seat_allocations`
WHERE `shift` IN ('full', 'second_half');

-- NOTE: Conditional column/constraint additions (updated_at, processed_by,
-- source_closure_id, token_version, password_changed_at, token_hash, CHECKs)
-- are applied idempotently by src/scripts/migrate.ts so existing databases
-- and fresh MySQL 8 databases both succeed cleanly.
