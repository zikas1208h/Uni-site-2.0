/**
 * University Portal System - Registration Period Model
 * Copyright (c) 2026 Mazen Hossam. All Rights Reserved.
 *
 * Defines an enrollment window: while an active period covers the current
 * date, students in the allowed years may register for courses. Only one
 * period is active at a time (enforced in routes/registration.js toggle).
 */
const mongoose = require('mongoose');

const registrationPeriodSchema = new mongoose.Schema({
  // Human-readable label, e.g. "Spring 2026 Registration"
  name:         { type: String, required: true, trim: true },

  // Which term this window is for
  semester:     { type: String, required: true, enum: ['Fall', 'Spring', 'Summer'] },
  academicYear: { type: String, required: true, trim: true }, // e.g. "2025-2026"

  // Window bounds — students can enroll only while now ∈ [startDate, endDate]
  startDate:    { type: Date, required: true },
  endDate:      { type: Date, required: true },

  // Academic years permitted to register during this window (1–4)
  allowedYears: { type: [Number], default: [1, 2, 3, 4] },

  // Optional note shown to admins
  notes:        { type: String, default: '' },

  // Only one period should be active at a time (see PATCH /:id/toggle)
  isActive:     { type: Boolean, default: false },
}, { timestamps: true });

// Fast lookup for the active-window query in GET /active
registrationPeriodSchema.index({ isActive: 1, startDate: 1, endDate: 1 });

module.exports = mongoose.model('RegistrationPeriod', registrationPeriodSchema);
