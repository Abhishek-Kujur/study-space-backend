-- =============================================================
-- Library Management System — MySQL Schema
-- =============================================================
-- Run via: npm run db:init (from /backend)
-- =============================================================

SET FOREIGN_KEY_CHECKS = 0;

-- -------------------------------------------------------------
-- TABLE: users
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `users` (
  `id`            INT UNSIGNED      NOT NULL AUTO_INCREMENT,
  `name`          VARCHAR(100)      NOT NULL,
  `email`         VARCHAR(255)      NOT NULL,
  `password_hash` VARCHAR(255)      NOT NULL,
  `role`          ENUM('admin', 'manager', 'student') NOT NULL DEFAULT 'student',
  `status`        ENUM('active', 'inactive', 'blacklisted') NOT NULL DEFAULT 'inactive',
  `created_at`    TIMESTAMP         NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    TIMESTAMP         NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_users_email` (`email`),
  KEY `idx_users_role`   (`role`),
  KEY `idx_users_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- -------------------------------------------------------------
-- TABLE: seats
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `seats` (
  `id`               INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  `seat_identifier`  VARCHAR(10)   NOT NULL,
  `is_operational`   BOOLEAN       NOT NULL DEFAULT TRUE,
  `created_at`       TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`       TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_seats_identifier` (`seat_identifier`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Seed: 20 cubicles C1–C20
INSERT IGNORE INTO `seats` (`seat_identifier`, `is_operational`) VALUES
  ('C1',  TRUE), ('C2',  TRUE), ('C3',  TRUE), ('C4',  TRUE), ('C5',  TRUE),
  ('C6',  TRUE), ('C7',  TRUE), ('C8',  TRUE), ('C9',  TRUE), ('C10', TRUE),
  ('C11', TRUE), ('C12', TRUE), ('C13', TRUE), ('C14', TRUE), ('C15', TRUE),
  ('C16', TRUE), ('C17', TRUE), ('C18', TRUE), ('C19', TRUE), ('C20', TRUE);


-- -------------------------------------------------------------
-- TABLE: pricing_plans
-- Constraint: 'daily' duration only allows 'full' shift_type.
-- This is enforced at the application layer (not a DB CHECK
-- because ENUM cross-column CHECK support varies across MySQL
-- versions; we validate on insert in the API).
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `pricing_plans` (
  `id`            INT UNSIGNED       NOT NULL AUTO_INCREMENT,
  `name`          VARCHAR(100)       NOT NULL,
  `duration_type` ENUM('daily', 'weekly', 'monthly') NOT NULL,
  `shift_type`    ENUM('full', 'first_half', 'second_half') NOT NULL,
  `price`         DECIMAL(10, 2)     NOT NULL,
  `start_time`    VARCHAR(20)        NULL,
  `end_time`      VARCHAR(20)        NULL,
  `is_active`     BOOLEAN            NOT NULL DEFAULT TRUE,
  `created_at`    TIMESTAMP          NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`    TIMESTAMP          NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_plan_duration_shift` (`duration_type`, `shift_type`),
  KEY `idx_pricing_plans_active` (`is_active`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Seed: pricing plans (baseline hours: Full 08:00 AM–08:00 PM, 1st Half 08:00 AM–02:00 PM, 2nd Half 02:00 PM–08:00 PM)
INSERT IGNORE INTO `pricing_plans` (`name`, `duration_type`, `shift_type`, `price`, `start_time`, `end_time`) VALUES
  ('Daily Full Day',          'daily',   'full',        180.00,  '08:00 AM', '08:00 PM'),
  ('Weekly Full Day',         'weekly',  'full',        1050.00, '08:00 AM', '08:00 PM'),
  ('Weekly First Half',       'weekly',  'first_half',  550.00,  '08:00 AM', '02:00 PM'),
  ('Weekly Second Half',      'weekly',  'second_half', 550.00,  '02:00 PM', '08:00 PM'),
  ('Monthly Full Day',        'monthly', 'full',        3500.00, '08:00 AM', '08:00 PM'),
  ('Monthly First Half',      'monthly', 'first_half',  1800.00, '08:00 AM', '02:00 PM'),
  ('Monthly Second Half',     'monthly', 'second_half', 1800.00, '02:00 PM', '08:00 PM');


-- -------------------------------------------------------------
-- TABLE: subscriptions
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `subscriptions` (
  `id`              INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  `user_id`         INT UNSIGNED  NOT NULL,
  `seat_id`         INT UNSIGNED  NOT NULL,
  `pricing_plan_id` INT UNSIGNED  NOT NULL,
  `start_date`      DATE          NOT NULL,
  `end_date`        DATE          NOT NULL,
  `shift`           ENUM('full', 'first_half', 'second_half') NOT NULL,
  `payment_status`  ENUM('pending', 'completed') NOT NULL DEFAULT 'pending',
  `created_at`      TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at`      TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  PRIMARY KEY (`id`),
  KEY `idx_sub_user_id`         (`user_id`),
  KEY `idx_sub_user_dates`      (`user_id`, `start_date`, `end_date`),
  KEY `idx_sub_seat_id`         (`seat_id`),
  KEY `idx_sub_pricing_plan_id` (`pricing_plan_id`),
  KEY `idx_sub_dates`           (`start_date`, `end_date`),
  KEY `idx_sub_payment_status`  (`payment_status`),

  CONSTRAINT `fk_sub_user`
    FOREIGN KEY (`user_id`)         REFERENCES `users`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,

  CONSTRAINT `fk_sub_seat`
    FOREIGN KEY (`seat_id`)         REFERENCES `seats`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,

  CONSTRAINT `fk_sub_pricing_plan`
    FOREIGN KEY (`pricing_plan_id`) REFERENCES `pricing_plans`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- -------------------------------------------------------------
-- TABLE: seat_allocations
-- Core collision-detection table.
-- One row per (seat × date × shift) slot consumed.
-- A 'full' day booking writes ONE row with shift='full'.
-- A 'first_half'/'second_half' booking each write ONE row.
-- The UNIQUE key on (seat_id, allocation_date, shift) means:
--   • Two half-day bookings on the same seat+date+shift → rejected.
--   • A full-day and a half-day on the same seat+date → rejected
--     only if the application ALSO checks for the complementary
--     shift rows before inserting (see overlap logic below).
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `seat_allocations` (
  `id`              INT UNSIGNED  NOT NULL AUTO_INCREMENT,
  `seat_id`         INT UNSIGNED  NOT NULL,
  `subscription_id` INT UNSIGNED  NOT NULL,
  `allocation_date` DATE          NOT NULL,
  `shift`           ENUM('full', 'first_half', 'second_half') NOT NULL,
  `created_at`      TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,

  PRIMARY KEY (`id`),
  -- The collision-prevention constraint:
  UNIQUE KEY `uq_seat_date_shift` (`seat_id`, `allocation_date`, `shift`),
  KEY `idx_alloc_seat_date_shift`   (`seat_id`, `allocation_date`, `shift`),
  KEY `idx_alloc_sub_date`          (`subscription_id`, `allocation_date`),
  KEY `idx_alloc_subscription_id`   (`subscription_id`),
  KEY `idx_alloc_date`              (`allocation_date`),

  CONSTRAINT `fk_alloc_seat`
    FOREIGN KEY (`seat_id`)         REFERENCES `seats`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,

  CONSTRAINT `fk_alloc_subscription`
    FOREIGN KEY (`subscription_id`) REFERENCES `subscriptions`(`id`)
    ON DELETE CASCADE  ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


SET FOREIGN_KEY_CHECKS = 1;

-- =============================================================
-- Schema complete.
-- =============================================================
