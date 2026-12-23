-- =============================================================
-- Migration 004: Phase 2C — Multi-Tenancy, Attendance & Reminders
-- Fixes: P4 (libraries + library_id), UX4 (attendance, reminders)
-- =============================================================

CREATE TABLE IF NOT EXISTS `libraries` (
  `id`         INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `name`       VARCHAR(150) NOT NULL,
  `slug`       VARCHAR(100) NOT NULL,
  `city`       VARCHAR(100) NULL,
  `is_active`  BOOLEAN      NOT NULL DEFAULT TRUE,
  `created_at` TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_libraries_slug` (`slug`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO `libraries` (`id`, `name`, `slug`, `city`, `is_active`)
VALUES (1, 'StudySpace Main Library', 'default', 'Main Campus', TRUE);

CREATE TABLE IF NOT EXISTS `attendance_logs` (
  `id`              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `library_id`      INT UNSIGNED    NOT NULL DEFAULT 1,
  `user_id`         INT UNSIGNED    NOT NULL,
  `subscription_id` INT UNSIGNED    NULL,
  `seat_id`         INT UNSIGNED    NULL,
  `check_in_at`     DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `check_out_at`    DATETIME        NULL,
  `recorded_by`     INT UNSIGNED    NOT NULL,
  `method`          ENUM('student_self', 'staff_desk', 'qr') NOT NULL DEFAULT 'staff_desk',
  PRIMARY KEY (`id`),
  KEY `idx_attendance_user_date` (`user_id`, `check_in_at`),
  KEY `idx_attendance_library_date` (`library_id`, `check_in_at`),
  CONSTRAINT `fk_att_library` FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_att_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_att_recorder` FOREIGN KEY (`recorded_by`) REFERENCES `users`(`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `renewal_reminders_sent` (
  `id`              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `subscription_id` INT UNSIGNED    NOT NULL,
  `days_before`     INT UNSIGNED    NOT NULL,
  `sent_at`         TIMESTAMP       NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_reminder_sub_days` (`subscription_id`, `days_before`),
  CONSTRAINT `fk_reminder_sub` FOREIGN KEY (`subscription_id`) REFERENCES `subscriptions`(`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
