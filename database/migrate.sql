-- Non-destructive migration script for existing examination_guide databases.
-- Preserves all existing rows and adds optional columns needed for exam time,
-- attendance method/device tracking, and ESP32 R307 fingerprint mapping.

USE examination_guide;

SET @db = DATABASE();

-- 1. students.fingerprint_id
SET @col_exists = (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'students' AND COLUMN_NAME = 'fingerprint_id'
);
SET @sql = IF(
  @col_exists = 0,
  'ALTER TABLE students ADD COLUMN fingerprint_id INT NULL UNIQUE AFTER qr_token',
  'SELECT "students.fingerprint_id already exists" AS info'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 2. exams.exam_time
SET @col_exists = (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'exams' AND COLUMN_NAME = 'exam_time'
);
SET @sql = IF(
  @col_exists = 0,
  'ALTER TABLE exams ADD COLUMN exam_time VARCHAR(20) NOT NULL DEFAULT "10:00 AM" AFTER exam_date',
  'SELECT "exams.exam_time already exists" AS info'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 3. attendance.method
SET @col_exists = (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'attendance' AND COLUMN_NAME = 'method'
);
SET @sql = IF(
  @col_exists = 0,
  'ALTER TABLE attendance ADD COLUMN method VARCHAR(20) NOT NULL DEFAULT "MANUAL" AFTER status',
  'SELECT "attendance.method already exists" AS info'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 4. attendance.device_id
SET @col_exists = (
  SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'attendance' AND COLUMN_NAME = 'device_id'
);
SET @sql = IF(
  @col_exists = 0,
  'ALTER TABLE attendance ADD COLUMN device_id VARCHAR(64) NULL AFTER method',
  'SELECT "attendance.device_id already exists" AS info'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
