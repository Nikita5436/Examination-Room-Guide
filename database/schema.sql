CREATE DATABASE IF NOT EXISTS examination_guide;
USE examination_guide;

CREATE TABLE IF NOT EXISTS students (
  id INT NOT NULL AUTO_INCREMENT,
  roll_no VARCHAR(50) NOT NULL,
  name VARCHAR(100) NOT NULL,
  class_name VARCHAR(50) NOT NULL,
  qr_token VARCHAR(100) DEFAULT NULL,
  fingerprint_id INT DEFAULT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY roll_no (roll_no),
  UNIQUE KEY qr_token (qr_token),
  UNIQUE KEY fingerprint_id (fingerprint_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS rooms (
  id INT NOT NULL AUTO_INCREMENT,
  room_name VARCHAR(50) NOT NULL,
  capacity INT NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS exams (
  id INT NOT NULL AUTO_INCREMENT,
  exam_name VARCHAR(100) NOT NULL,
  exam_date DATE NOT NULL,
  exam_time VARCHAR(20) NOT NULL DEFAULT '10:00 AM',
  status VARCHAR(20) DEFAULT 'upcoming',
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS seats (
  id INT NOT NULL AUTO_INCREMENT,
  room_id INT DEFAULT NULL,
  seat_number VARCHAR(20) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY room_id (room_id, seat_number),
  CONSTRAINT seats_ibfk_1 FOREIGN KEY (room_id) REFERENCES rooms (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS allocations (
  id INT NOT NULL AUTO_INCREMENT,
  exam_id INT DEFAULT NULL,
  student_id INT DEFAULT NULL,
  room_id INT DEFAULT NULL,
  seat_id INT DEFAULT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY exam_id (exam_id, student_id),
  UNIQUE KEY exam_id_2 (exam_id, seat_id),
  KEY student_id (student_id),
  KEY room_id (room_id),
  KEY seat_id (seat_id),
  CONSTRAINT allocations_ibfk_1 FOREIGN KEY (exam_id) REFERENCES exams (id),
  CONSTRAINT allocations_ibfk_2 FOREIGN KEY (student_id) REFERENCES students (id),
  CONSTRAINT allocations_ibfk_3 FOREIGN KEY (room_id) REFERENCES rooms (id),
  CONSTRAINT allocations_ibfk_4 FOREIGN KEY (seat_id) REFERENCES seats (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS attendance (
  id INT NOT NULL AUTO_INCREMENT,
  exam_id INT DEFAULT NULL,
  student_id INT DEFAULT NULL,
  check_in_time TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  status VARCHAR(20) DEFAULT 'present',
  method VARCHAR(20) NOT NULL DEFAULT 'MANUAL',
  device_id VARCHAR(64) DEFAULT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY exam_id (exam_id, student_id),
  KEY student_id (student_id),
  CONSTRAINT attendance_ibfk_1 FOREIGN KEY (exam_id) REFERENCES exams (id),
  CONSTRAINT attendance_ibfk_2 FOREIGN KEY (student_id) REFERENCES students (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
